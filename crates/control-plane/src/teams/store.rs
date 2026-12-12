use chrono::Utc;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::models::{
    next_version, ProjectTeam, TeamMember, TeamMemberPayload, TeamVersion, TeamView,
};

const TEAM_COLUMNS: &str =
    "id, organization_id, project_id, current_version, created_at, updated_at";
const VERSION_COLUMNS: &str = "id, team_id, version, note, created_at";
const MEMBER_COLUMNS: &str =
    "id, team_version_id, agent_id, role, vertical, budget_limit_cents, created_at";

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

    pub async fn get_by_project(&self, project_id: Uuid) -> anyhow::Result<Option<ProjectTeam>> {
        let sql = format!("SELECT {TEAM_COLUMNS} FROM project_teams WHERE project_id = $1");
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

    pub async fn list_versions(&self, team_id: Uuid) -> anyhow::Result<Vec<TeamVersion>> {
        let sql = format!(
            "SELECT {VERSION_COLUMNS} FROM team_versions WHERE team_id = $1 ORDER BY version DESC"
        );
        let rows = sqlx::query(&sql)
            .bind(team_id)
            .fetch_all(&self.pool)
            .await?;

        rows.into_iter().map(map_version).collect()
    }

    pub async fn get_version(&self, version_id: Uuid) -> anyhow::Result<Option<TeamVersion>> {
        let sql = format!("SELECT {VERSION_COLUMNS} FROM team_versions WHERE id = $1");
        let row = sqlx::query(&sql)
            .bind(version_id)
            .fetch_optional(&self.pool)
            .await?;

        row.map(map_version).transpose()
    }

    /// The roster of one version, in insertion order. A run reads this and never the current one.
    pub async fn members(&self, version_id: Uuid) -> anyhow::Result<Vec<TeamMember>> {
        let sql = format!(
            "SELECT {MEMBER_COLUMNS} FROM team_members WHERE team_version_id = $1 ORDER BY created_at ASC, id ASC"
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
        Ok(Some(TeamView {
            team,
            current_version: version,
            members,
        }))
    }

    pub async fn get_version_by_number(
        &self,
        team_id: Uuid,
        version: i32,
    ) -> anyhow::Result<Option<TeamVersion>> {
        let sql = format!(
            "SELECT {VERSION_COLUMNS} FROM team_versions WHERE team_id = $1 AND version = $2"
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
    ) -> anyhow::Result<TeamView> {
        let now = Utc::now();
        let mut tx = self.pool.begin().await?;

        let row = sqlx::query(
            "SELECT id, organization_id, project_id, current_version, created_at, updated_at \
             FROM project_teams WHERE project_id = $1 FOR UPDATE",
        )
        .bind(project_id)
        .fetch_optional(&mut *tx)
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
        .execute(&mut *tx)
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
            .execute(&mut *tx)
            .await?;
        }

        sqlx::query("UPDATE project_teams SET current_version = $1, updated_at = $2 WHERE id = $3")
            .bind(version)
            .bind(now)
            .bind(team.id)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;

        self.view(project_id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("team disappeared after the roster change"))
    }

    /// Writes `members` as the roster only if the project's current version has none yet. A
    /// roster someone already edited by hand, even down to zero on purpose, is left alone: this
    /// seeds a fresh team, it never overwrites one.
    pub async fn seed_if_empty(
        &self,
        project_id: Uuid,
        members: &[TeamMemberPayload],
        note: &str,
    ) -> anyhow::Result<bool> {
        let Some(version) = self.current_version(project_id).await? else {
            return Ok(false);
        };
        if !self.members(version.id).await?.is_empty() {
            return Ok(false);
        }
        self.replace_roster(project_id, members, note).await?;
        Ok(true)
    }

    pub async fn resolve_member(
        &self,
        version_id: Uuid,
        agent_id: Uuid,
    ) -> anyhow::Result<Option<TeamMember>> {
        let sql = format!(
            "SELECT {MEMBER_COLUMNS} FROM team_members WHERE team_version_id = $1 AND agent_id = $2 ORDER BY created_at ASC LIMIT 1"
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
            "SELECT {MEMBER_COLUMNS} FROM team_members WHERE team_version_id = $1 AND role = $2 ORDER BY created_at ASC LIMIT 1"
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
