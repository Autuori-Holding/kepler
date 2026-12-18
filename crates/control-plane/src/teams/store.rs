const TEAM_COLUMNS: &str =
    "id, organization_id, project_id, current_version, created_at, updated_at";
const VERSION_COLUMNS: &str = "id, team_id, version, note, created_at";
const MEMBER_COLUMNS: &str =
    "id, team_version_id, agent_id, role, vertical, budget_limit_cents, created_at";

use chrono::Utc;
use sqlx::{PgPool, Row, Transaction};
use uuid::Uuid;

use crate::agents::{AgentStore, VERTICAL_AGENTS};

use super::models::{
    next_version, validate_roster, ProjectTeam, TeamMember, TeamMemberPayload, TeamVersion,
    TeamView,
};

/// A placeholder budget the owner can change from the Teams page; it blocks nothing on its own.
const DEFAULT_BUDGET_CENTS: i64 = 5_000;

#[derive(Clone)]
pub struct TeamStore {
    pool: PgPool,
}

impl TeamStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Creates the owning team and its version 1, with an empty roster. One transaction, so a
    /// project never exists between the two rows.
    pub async fn create_for_project(
        &self,
        organization_id: Uuid,
        project_id: Uuid,
    ) -> anyhow::Result<ProjectTeam> {
        let now = Utc::now();
        let team = ProjectTeam {
            id: Uuid::new_v4(),
            organization_id,
            project_id,
            current_version: 1,
            created_at: now,
            updated_at: now,
        };
        let version = TeamVersion {
            id: Uuid::new_v4(),
            team_id: team.id,
            version: 1,
            note: "initial roster".to_string(),
            created_at: now,
        };

        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO project_teams (id, organization_id, project_id, current_version, created_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(team.id)
        .bind(team.organization_id)
        .bind(team.project_id)
        .bind(team.current_version)
        .bind(team.created_at)
        .bind(team.updated_at)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "INSERT INTO team_versions (id, team_id, version, note, created_at) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(version.id)
        .bind(version.team_id)
        .bind(version.version)
        .bind(&version.note)
        .bind(version.created_at)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(team)
    }

    /// Creates the owning team and its version 1, with an empty roster.
    /// All operations are in one transaction so a project never exists between two rows.
    /// The caller must commit the transaction after also seeding the roster.
    pub async fn create_project_team_structure(
        &self,
        organization_id: Uuid,
        project_id: Uuid,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    ) -> anyhow::Result<ProjectTeam> {
        let now = Utc::now();
        let team = ProjectTeam {
            id: Uuid::new_v4(),
            organization_id,
            project_id,
            current_version: 1,
            created_at: now,
            updated_at: now,
        };
        let version = TeamVersion {
            id: Uuid::new_v4(),
            team_id: team.id,
            version: 1,
            note: "initial roster".to_string(),
            created_at: now,
        };

        sqlx::query(
            "INSERT INTO project_teams (id, organization_id, project_id, current_version, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(team.id)
        .bind(team.organization_id)
        .bind(team.project_id)
        .bind(team.current_version)
        .bind(team.created_at)
        .bind(team.updated_at)
        .execute(&mut **tx)
        .await?;

        sqlx::query(
            "INSERT INTO team_versions (id, team_id, version, note, created_at)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(version.id)
        .bind(version.team_id)
        .bind(version.version)
        .bind(&version.note)
        .bind(version.created_at)
        .execute(&mut **tx)
        .await?;

        Ok(team)
    }

    pub async fn get_by_project(&self, project_id: Uuid) -> anyhow::Result<Option<ProjectTeam>> {
        let sql = format!(
            "SELECT {} FROM project_teams WHERE project_id = $1",
            TEAM_COLUMNS
        );
        let row = sqlx::query(&sql)
            .bind(project_id)
            .fetch_optional(&self.pool)
            .await?;

        row.map(map_team).transpose()
    }

    /// The version a new run pins.
    pub async fn current_version(&self, project_id: Uuid) -> anyhow::Result<Option<TeamVersion>> {
        let row = sqlx::query(
            "SELECT tv.id, tv.team_id, tv.version, tv.note, tv.created_at FROM team_versions tv \
             JOIN project_teams pt ON pt.id = tv.team_id \
             WHERE pt.project_id = $1 AND tv.version = pt.current_version",
        )
        .bind(project_id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(map_version).transpose()
    }

    /// Builds the initial roster from the Orchestrator + 12 vertical agents for an organization.
    /// All agents are resolved by slug; if any are missing they are seeded first.
    /// If a transaction is provided, all operations use that transaction instead of the pool.
    pub async fn vertical_roster(
        &self,
        agents: &AgentStore,
        organization_id: Uuid,
    ) -> anyhow::Result<Vec<TeamMemberPayload>> {
        let coordinator = agents.ensure_orchestrator(organization_id).await?;
        let verticals = agents.ensure_vertical_agents(organization_id).await?;

        let mut members = Vec::with_capacity(verticals.len() + 1);
        members.push(TeamMemberPayload {
            agent_id: coordinator.id,
            role: "coordinator".to_string(),
            vertical: None,
            budget_limit_cents: None,
        });

        let mut by_slug = std::collections::HashMap::with_capacity(verticals.len());
        for agent in verticals {
            if let Some(slug) = agent.slug.clone() {
                by_slug.insert(slug, agent.id);
            }
        }
        for (slug, _name, role) in VERTICAL_AGENTS {
            if let Some(agent_id) = by_slug.get(slug).copied() {
                members.push(TeamMemberPayload {
                    agent_id,
                    role: role.to_string(),
                    vertical: Some(slug.to_string()),
                    budget_limit_cents: Some(DEFAULT_BUDGET_CENTS),
                });
            }
        }
        Ok(members)
    }

    /// Gives a team its first roster to every project that still has none: one created before this
    /// seed existed, or whose insert raced it. One project that cannot be seeded is logged and does
    /// not stop the others.
    /// If a transaction is provided, all operations use that transaction instead of the pool.
    pub async fn seed_missing_rosters(&self, agents: &AgentStore) -> anyhow::Result<u64> {
        let projects = match sqlx::query(
            "SELECT p.id, p.organization_id FROM projects p \
             WHERE EXISTS (SELECT 1 FROM memberships m WHERE m.organization_id = p.organization_id)",
        )
        .fetch_all(&self.pool)
        .await
        {
            Ok(rows) => rows,
            Err(error) => {
                tracing::warn!(%error, "failed to list projects for the vertical roster backfill");
                return Ok(0);
            }
        };

        let mut seeded = 0;
        for row in projects {
            let project_id: Uuid = row.get(0);
            let organization_id: Uuid = row.get(1);
            let roster = match self.vertical_roster(agents, organization_id).await {
                Ok(roster) => roster,
                Err(error) => {
                    tracing::warn!(
                        %organization_id,
                        %error,
                        "failed to build one organization's vertical roster"
                    );
                    continue;
                }
            };
            match self
                .seed_if_empty(project_id, &roster, "seed: 12 engineering verticals", None)
                .await
            {
                Ok(true) => seeded += 1,
                Ok(false) => {}
                Err(error) => {
                    tracing::warn!(
                        %project_id,
                        %error,
                        "failed to seed one project's team roster"
                    );
                }
            }
        }
        Ok(seeded)
    }

    /// Seeds a team with the given roster if the team is currently empty.
    /// Returns Ok(true) if the roster was seeded,
    /// Ok(false) if the team already had members,
    /// or an error if the operation failed.
    pub async fn seed_if_empty(
        &self,
        project_id: Uuid,
        members: &[TeamMemberPayload],
        note: &str,
        mut tx: Option<&mut Transaction<'_, sqlx::Postgres>>,
    ) -> anyhow::Result<bool> {
        // A newly created project calls this before its project/team transaction commits. Read
        // through that transaction, not through the pool: the latter cannot see the uncommitted
        // project_teams/team_versions rows and would silently leave the initial roster empty.
        if let Some(transaction) = tx.as_mut() {
            let transaction: &mut Transaction<'_, sqlx::Postgres> = transaction;
            let version_id: Option<Uuid> = sqlx::query_scalar(
                "SELECT tv.id
                 FROM project_teams pt
                 JOIN team_versions tv
                   ON tv.team_id = pt.id AND tv.version = pt.current_version
                 WHERE pt.project_id = $1
                 FOR UPDATE OF pt",
            )
            .bind(project_id)
            .fetch_optional(&mut **transaction)
            .await?;

            let Some(version_id) = version_id else {
                return Ok(false);
            };
            let has_members: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM team_members WHERE team_version_id = $1)",
            )
            .bind(version_id)
            .fetch_one(&mut **transaction)
            .await?;
            if has_members {
                return Ok(false);
            }

            validate_roster(members).map_err(anyhow::Error::msg)?;

            // This is the first roster for a team created in the same uncommitted transaction.
            // Populate version 1 before it can be observed or pinned by a run.
            sqlx::query("UPDATE team_versions SET note = $1 WHERE id = $2")
                .bind(note)
                .bind(version_id)
                .execute(&mut **transaction)
                .await?;
            let now = Utc::now();
            for member in members {
                sqlx::query(
                    "INSERT INTO team_members
                     (id, team_version_id, agent_id, role, vertical, budget_limit_cents, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)",
                )
                .bind(Uuid::new_v4())
                .bind(version_id)
                .bind(member.agent_id)
                .bind(member.role.trim())
                .bind(
                    member
                        .vertical
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty()),
                )
                .bind(member.budget_limit_cents)
                .bind(now)
                .execute(&mut **transaction)
                .await?;
            }
            return Ok(true);
        }

        // A backfill on an already committed project must append a new immutable version. A run
        // may already reference the older empty version, so it must never be edited in place.
        // Lock the team before checking the roster: concurrent API instances can otherwise both
        // observe an empty version and append duplicate seed versions.
        let mut transaction = self.pool.begin().await?;
        let team: Option<(Uuid, i32)> = sqlx::query_as(
            "SELECT id, current_version FROM project_teams WHERE project_id = $1 FOR UPDATE",
        )
        .bind(project_id)
        .fetch_optional(&mut *transaction)
        .await?;

        let Some((team_id, current_version)) = team else {
            transaction.rollback().await?;
            return Ok(false);
        };
        let version_id: Option<Uuid> =
            sqlx::query_scalar("SELECT id FROM team_versions WHERE team_id = $1 AND version = $2")
                .bind(team_id)
                .bind(current_version)
                .fetch_optional(&mut *transaction)
                .await?;

        let Some(version_id) = version_id else {
            transaction.rollback().await?;
            return Ok(false);
        };
        let has_members: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM team_members WHERE team_version_id = $1)",
        )
        .bind(version_id)
        .fetch_one(&mut *transaction)
        .await?;
        if has_members {
            transaction.rollback().await?;
            return Ok(false);
        }

        validate_roster(members).map_err(anyhow::Error::msg)?;
        self.write_roster(
            project_id,
            members,
            note,
            Utc::now(),
            Some(&mut transaction),
        )
        .await?;
        transaction.commit().await?;
        Ok(true)
    }

    pub async fn list_versions(&self, team_id: Uuid) -> anyhow::Result<Vec<TeamVersion>> {
        let sql = format!(
            "SELECT {} FROM team_versions WHERE team_id = $1 ORDER BY version DESC",
            VERSION_COLUMNS
        );
        let rows = sqlx::query(&sql)
            .bind(team_id)
            .fetch_all(&self.pool)
            .await?;

        rows.into_iter().map(map_version).collect()
    }

    pub async fn get_version(&self, version_id: Uuid) -> anyhow::Result<Option<TeamVersion>> {
        let sql = format!(
            "SELECT {} FROM team_versions WHERE id = $1",
            VERSION_COLUMNS
        );
        let row = sqlx::query(&sql)
            .bind(version_id)
            .fetch_optional(&self.pool)
            .await?;

        row.map(map_version).transpose()
    }

    /// The roster of one version, in insertion order. A run reads this and never the current one.
    pub async fn members(&self, version_id: Uuid) -> anyhow::Result<Vec<TeamMember>> {
        let sql = format!(
            "SELECT {} FROM team_members WHERE team_version_id = $1 ORDER BY created_at ASC, id ASC",
            MEMBER_COLUMNS
        );
        let rows = sqlx::query(&sql)
            .bind(version_id)
            .fetch_all(&self.pool)
            .await?;

        rows.into_iter().map(map_member).collect()
    }

    /// The whole team as the API returns it.
    pub async fn view(&self, project_id: Uuid) -> anyhow::Result<Option<TeamView>> {
        let Some(team) = self.get_by_project(project_id).await? else {
            return Ok(None);
        };
        let version = self
            .get_version_by_number(team.id, team.current_version)
            .await?;
        let members = match &version {
            Some(version) => self.members(version.id).await?,
            None => Vec::new(),
        };
        let agents = AgentStore::new(self.pool.clone())
            .list(team.organization_id, Some(project_id))
            .await?;
        let mut seen = std::collections::HashSet::new();
        let available_agents = agents
            .into_iter()
            .filter(|agent| agent.enabled && seen.insert(agent.id))
            .collect();
        Ok(Some(TeamView {
            team,
            current_version: version,
            members,
            available_agents,
        }))
    }

    pub async fn get_version_by_number(
        &self,
        team_id: Uuid,
        version: i32,
    ) -> anyhow::Result<Option<TeamVersion>> {
        let sql = format!(
            "SELECT {} FROM team_versions WHERE team_id = $1 AND version = $2",
            VERSION_COLUMNS
        );
        let row = sqlx::query(&sql)
            .bind(team_id)
            .bind(version)
            .fetch_optional(&self.pool)
            .await?;

        row.map(map_version).transpose()
    }

    /// Writes a new immutable version with the given roster and points the team at it. The previous
    /// version, and every run that pinned it, keep the roster they had.
    pub async fn replace_roster(
        &self,
        project_id: Uuid,
        members: &[TeamMemberPayload],
        note: &str,
        tx: Option<&mut Transaction<'_, sqlx::Postgres>>,
    ) -> anyhow::Result<TeamView> {
        let now = Utc::now();

        // With a transaction from the caller the writes are written in it and the caller commits;
        // without one the store opens its own and commits it. The caller never finds its
        // transaction committed underneath.
        let mut owned = match tx {
            Some(_) => None,
            None => Some(self.pool.begin().await?),
        };
        let tx = owned.as_mut().or(tx);

        self.write_roster(project_id, members, note, now, tx)
            .await?;

        if let Some(owned) = owned.take() {
            owned.commit().await?;
        }

        self.view(project_id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("team disappeared after the roster change"))
    }

    /// Writes the new version, its members and the team pointer. It never commits: the
    /// transaction it gets, its own or the caller's, is closed by its owner.
    async fn write_roster(
        &self,
        project_id: Uuid,
        members: &[TeamMemberPayload],
        note: &str,
        now: chrono::DateTime<Utc>,
        tx: Option<&mut Transaction<'_, sqlx::Postgres>>,
    ) -> anyhow::Result<()> {
        let tx = match tx {
            Some(tx) => tx,
            None => unreachable!("the caller above always passes a transaction"),
        };

        let row = sqlx::query(
            "SELECT id, organization_id, project_id, current_version, created_at, updated_at \
             FROM project_teams WHERE project_id = $1 FOR UPDATE",
        )
        .bind(project_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| anyhow::anyhow!("project has no team"))?;
        let team = map_team(row)?;

        let version = next_version(team.current_version);
        let version_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO team_versions (id, team_id, version, note, created_at) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(version_id)
        .bind(team.id)
        .bind(version)
        .bind(note)
        .bind(now)
        .execute(&mut **tx)
        .await?;

        for member in members {
            sqlx::query(
                "INSERT INTO team_members (id, team_version_id, agent_id, role, vertical, budget_limit_cents, created_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7)",
            )
            .bind(Uuid::new_v4())
            .bind(version_id)
            .bind(member.agent_id)
            .bind(member.role.trim())
            .bind(
                member
                    .vertical
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty()),
            )
            .bind(member.budget_limit_cents)
            .bind(now)
            .execute(&mut **tx)
            .await?;
        }

        sqlx::query("UPDATE project_teams SET current_version = $1, updated_at = $2 WHERE id = $3")
            .bind(version)
            .bind(now)
            .bind(team.id)
            .execute(&mut **tx)
            .await?;

        Ok(())
    }

    /// List all projects for an organization, with their team info.
    pub async fn list_projects(&self, organization_id: Uuid) -> anyhow::Result<Vec<ProjectTeam>> {
        let sql = format!(
            "SELECT {} FROM project_teams WHERE organization_id = $1",
            TEAM_COLUMNS
        );
        let rows = sqlx::query(&sql)
            .bind(organization_id)
            .fetch_all(&self.pool)
            .await?;
        rows.into_iter().map(map_team).collect()
    }

    pub async fn resolve_member(
        &self,
        version_id: Uuid,
        agent_id: Uuid,
    ) -> anyhow::Result<Option<TeamMember>> {
        let sql = format!(
            "SELECT {} FROM team_members WHERE team_version_id = $1 AND agent_id = $2 ORDER BY created_at ASC LIMIT 1",
            MEMBER_COLUMNS
        );
        let row = sqlx::query(&sql)
            .bind(version_id)
            .bind(agent_id)
            .fetch_optional(&self.pool)
            .await?;

        row.map(map_member).transpose()
    }

    pub async fn resolve_role(
        &self,
        version_id: Uuid,
        role: &str,
    ) -> anyhow::Result<Option<TeamMember>> {
        let sql = format!(
            "SELECT {} FROM team_members WHERE team_version_id = $1 AND role = $2 ORDER BY created_at ASC LIMIT 1",
            MEMBER_COLUMNS
        );
        let row = sqlx::query(&sql)
            .bind(version_id)
            .bind(role.trim())
            .fetch_optional(&self.pool)
            .await?;

        row.map(map_member).transpose()
    }
}

fn map_team(row: sqlx::postgres::PgRow) -> anyhow::Result<ProjectTeam> {
    Ok(ProjectTeam {
        id: row.try_get(0)?,
        organization_id: row.try_get(1)?,
        project_id: row.try_get(2)?,
        current_version: row.try_get(3)?,
        created_at: row.try_get(4)?,
        updated_at: row.try_get(5)?,
    })
}

fn map_version(row: sqlx::postgres::PgRow) -> anyhow::Result<TeamVersion> {
    Ok(TeamVersion {
        id: row.try_get(0)?,
        team_id: row.try_get(1)?,
        version: row.try_get(2)?,
        note: row.try_get(3)?,
        created_at: row.try_get(4)?,
    })
}

fn map_member(row: sqlx::postgres::PgRow) -> anyhow::Result<TeamMember> {
    Ok(TeamMember {
        id: row.try_get(0)?,
        team_version_id: row.try_get(1)?,
        agent_id: row.try_get(2)?,
        role: row.try_get(3)?,
        vertical: row.try_get(4)?,
        budget_limit_cents: row.try_get(5)?,
        created_at: row.try_get(6)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The version a run pins is read with the query that joins team and version. Its SQL carries
    /// Rust line continuations: a doubled backslash reaches PostgreSQL as a bare token, the query
    /// fails and every path that reads the team, including the project creation, fails with it.
    ///
    /// It runs only when `KEPLER_TEST_DATABASE_URL` points at a throwaway database, so the ordinary
    /// suite stays database-free. CI's Postgres job runs it with
    /// `KEPLER_TEST_DATABASE_URL=$DATABASE_URL cargo test -p kepler-control-plane --lib teams::store`.
    #[tokio::test]
    async fn the_pinned_version_is_read_back() {
        let Ok(url) = std::env::var("KEPLER_TEST_DATABASE_URL") else {
            eprintln!("KEPLER_TEST_DATABASE_URL is unset: skipping the pinned version case");
            return;
        };
        let pool = sqlx::PgPool::connect(&url).await.expect("test database");
        sqlx::migrate!("../../migrations")
            .run(&pool)
            .await
            .expect("migrations");
        let store = TeamStore::new(pool.clone());

        let organization_id = Uuid::new_v4();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(organization_id)
            .bind("teams-pinned-version-test")
            .execute(&pool)
            .await
            .expect("organization");
        let project_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO projects (id, organization_id, name, created_at) VALUES ($1, $2, $3, now())",
        )
        .bind(project_id)
        .bind(organization_id)
        .bind("pinned-version-project")
        .execute(&pool)
        .await
        .expect("project");
        let agent_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO agent_registrations (id, organization_id, name, runtime, command) \
             VALUES ($1, $2, 'Pinned Test Agent', 'opencode', '')",
        )
        .bind(agent_id)
        .bind(organization_id)
        .execute(&pool)
        .await
        .expect("agent");

        store
            .create_for_project(organization_id, project_id)
            .await
            .expect("the team and version 1");

        let roster = vec![TeamMemberPayload {
            agent_id,
            role: "coordinator".to_string(),
            vertical: None,
            budget_limit_cents: None,
        }];
        store
            .replace_roster(project_id, &roster, "test roster", None)
            .await
            .expect("the roster writes");

        let version = store
            .current_version(project_id)
            .await
            .expect("the pinned version is read")
            .expect("the project has a pinned version");
        assert_eq!(version.version, 2, "the roster moved the pointer forward");

        let view = store
            .view(project_id)
            .await
            .expect("the whole team is read")
            .expect("the project has a team");
        assert_eq!(view.members.len(), 1, "the roster is read back");
    }
    #[tokio::test]
    async fn concurrent_backfill_seeds_only_one_roster_version() {
        let Ok(url) = std::env::var("KEPLER_TEST_DATABASE_URL") else {
            eprintln!("KEPLER_TEST_DATABASE_URL is unset: skipping the concurrent backfill case");
            return;
        };
        let pool = sqlx::PgPool::connect(&url).await.expect("test database");
        sqlx::migrate!("../../migrations")
            .run(&pool)
            .await
            .expect("migrations");
        let store = TeamStore::new(pool.clone());

        let organization_id = Uuid::new_v4();
        let organization_name = format!("teams-concurrent-backfill-{organization_id}");
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(organization_id)
            .bind(organization_name)
            .execute(&pool)
            .await
            .expect("organization");

        let project_id = Uuid::new_v4();
        let project_name = format!("concurrent-backfill-{project_id}");
        sqlx::query(
            "INSERT INTO projects (id, organization_id, name, created_at) VALUES ($1, $2, $3, now())",
        )
        .bind(project_id)
        .bind(organization_id)
        .bind(project_name)
        .execute(&pool)
        .await
        .expect("project");

        let coordinator_id = Uuid::new_v4();
        let worker_id = Uuid::new_v4();
        for (agent_id, name) in [
            (coordinator_id, "Backfill Coordinator"),
            (worker_id, "Backfill Worker"),
        ] {
            sqlx::query(
                "INSERT INTO agent_registrations (id, organization_id, name, runtime, command) \
                 VALUES ($1, $2, $3, 'opencode', '')",
            )
            .bind(agent_id)
            .bind(organization_id)
            .bind(name)
            .execute(&pool)
            .await
            .expect("registered agent");
        }

        store
            .create_for_project(organization_id, project_id)
            .await
            .expect("the team and empty version 1");

        let roster = vec![
            TeamMemberPayload {
                agent_id: coordinator_id,
                role: "coordinator".to_string(),
                vertical: None,
                budget_limit_cents: None,
            },
            TeamMemberPayload {
                agent_id: worker_id,
                role: "worker".to_string(),
                vertical: Some("backend".to_string()),
                budget_limit_cents: Some(5_000),
            },
        ];

        let second_store = store.clone();
        let (first_result, second_result) = tokio::join!(
            store.seed_if_empty(project_id, &roster, "concurrent backfill test", None,),
            second_store.seed_if_empty(project_id, &roster, "concurrent backfill test", None,),
        );
        let seeded = [
            first_result.expect("first backfill"),
            second_result.expect("second backfill"),
        ];
        assert_eq!(
            seeded.iter().filter(|did_seed| **did_seed).count(),
            1,
            "exactly one concurrent backfill may append the roster",
        );

        let view = store
            .view(project_id)
            .await
            .expect("the team view")
            .expect("the project team");
        assert_eq!(view.team.current_version, 2);
        assert_eq!(view.members.len(), 2);
        let versions = store
            .list_versions(view.team.id)
            .await
            .expect("team version history");
        assert_eq!(
            versions.len(),
            2,
            "one seed version plus the empty original"
        );
        assert_eq!(versions[0].version, 2);
        assert_eq!(versions[1].version, 1);

        sqlx::query("DELETE FROM projects WHERE id = $1")
            .bind(project_id)
            .execute(&pool)
            .await
            .expect("clean up test project");
        sqlx::query("DELETE FROM organizations WHERE id = $1")
            .bind(organization_id)
            .execute(&pool)
            .await
            .expect("clean up test organization");
    }
}
