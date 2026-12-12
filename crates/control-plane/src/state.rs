use kepler_agent_runtime::AgentRuntimeManager;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::{
    agents::{AgentStore, VERTICAL_AGENTS},
    auth::AuthStore,
    automations::AutomationStore,
    brain::BrainStore,
    domain::{CreateProjectRequest, Project},
    knowledge::KnowledgeStore,
    research::ResearchStore,
    skills::SkillsStore,
    swarm::SwarmStore,
    teams::{TeamMemberPayload, TeamStore},
    workflow::WorkflowStore,
};

/// The project's roster from the 12 vertical agents plus the Orchestrator as its one coordinator:
/// what `teams::validate_roster` requires. Ensures the organization's agents first, so this is
/// safe to call before anything else has.
async fn vertical_roster(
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
    // A placeholder the owner can change from the Teams page; it blocks nothing on its own.
    const DEFAULT_BUDGET_CENTS: i64 = 5_000;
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
async fn seed_missing_rosters(db: &PgPool, agents: &AgentStore, teams: &TeamStore) -> u64 {
    let projects = match sqlx::query("SELECT id, organization_id FROM projects")
        .fetch_all(db)
        .await
    {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "failed to list projects for the vertical roster backfill");
            return 0;
        }
    };

    let mut seeded = 0;
    for row in projects {
        let project_id: Uuid = row.get(0);
        let organization_id: Uuid = row.get(1);
        let roster = match vertical_roster(agents, organization_id).await {
            Ok(roster) => roster,
            Err(error) => {
                tracing::warn!(%organization_id, %error, "failed to build one organization's vertical roster");
                continue;
            }
        };
        match teams
            .seed_if_empty(project_id, &roster, "seed: 12 engineering verticals")
            .await
        {
            Ok(true) => seeded += 1,
            Ok(false) => {}
            Err(error) => {
                tracing::warn!(%project_id, %error, "failed to seed one project's team roster");
            }
        }
    }
    seeded
}

#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub agents: AgentStore,
    pub runtime: AgentRuntimeManager,
    pub knowledge: KnowledgeStore,
    pub skills: SkillsStore,
    pub research: ResearchStore,
    pub automations: AutomationStore,
    pub swarm: SwarmStore,
    pub workflows: WorkflowStore,
    pub brain: BrainStore,
    pub auth: AuthStore,
    pub teams: TeamStore,
}

impl AppState {
    pub async fn new(database_url: &str) -> anyhow::Result<Self> {
        let pool = PgPool::connect(database_url).await?;
        sqlx::migrate!("../../migrations").run(&pool).await?;

        let agents = AgentStore::new(pool.clone());
        match agents.recover_orphaned_sessions().await {
            Ok(count) if count > 0 => {
                tracing::info!(count, "recovered orphaned agent sessions on startup");
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(%error, "failed to recover orphaned agent sessions");
            }
        }

        // The Orchestrator is the default agent of every organization. The row is seeded here, on
        // boot, so an organization created before the column existed gets it too; the API keeps the
        // same call on read for an organization created while the server is running.
        match agents.ensure_orchestrators().await {
            Ok(count) if count > 0 => {
                tracing::info!(count, "seeded the orchestrator for existing organizations");
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(%error, "failed to seed the orchestrator");
            }
        }

        // The 12 engineering verticals are agents every organization gets, same as the
        // Orchestrator above, so a project's team has a roster to draw from.
        match agents.ensure_vertical_agents_everywhere().await {
            Ok(count) if count > 0 => {
                tracing::info!(
                    count,
                    "seeded the 12 vertical agents for existing organizations"
                );
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(%error, "failed to seed the vertical agents");
            }
        }

        let teams = TeamStore::new(pool.clone());
        // A project created before either seed existed still has an empty roster: give it one
        // now, so its Agents and Teams pages are not permanently empty.
        let seeded_rosters = seed_missing_rosters(&pool, &agents, &teams).await;
        if seeded_rosters > 0 {
            tracing::info!(
                count = seeded_rosters,
                "seeded a team roster for existing projects"
            );
        }

        Ok(Self {
            db: pool.clone(),
            agents,
            runtime: AgentRuntimeManager::new(),
            knowledge: KnowledgeStore::new(pool.clone()),
            skills: SkillsStore::new(pool.clone()),
            research: ResearchStore::new(pool.clone()),
            automations: AutomationStore::new(pool.clone()),
            swarm: SwarmStore::new(pool.clone()),
            workflows: WorkflowStore::new(pool.clone()),
            brain: BrainStore::new(pool.clone()),
            teams,
            auth: AuthStore::new(pool),
        })
    }

    pub async fn create_project(
        &self,
        request: CreateProjectRequest,
        organization_id: Uuid,
    ) -> anyhow::Result<Project> {
        let now = chrono::Utc::now();
        let team_id = Uuid::new_v4();
        let version_id = Uuid::new_v4();
        let project = Project {
            id: Uuid::new_v4(),
            organization_id,
            name: request.name,
            created_at: now,
            team_id: Some(team_id),
            team_version: Some(1),
        };

        // The project, its team and version 1 are written together: no project exists without a
        // team, not even between two statements.
        let mut tx = self.db.begin().await?;

        sqlx::query(
            "INSERT INTO projects (id, organization_id, name, created_at) VALUES ($1, $2, $3, $4)",
        )
        .bind(project.id)
        .bind(project.organization_id)
        .bind(&project.name)
        .bind(project.created_at)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "INSERT INTO project_teams (id, organization_id, project_id, current_version, created_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $5)",
        )
        .bind(team_id)
        .bind(project.organization_id)
        .bind(project.id)
        .bind(1_i32)
        .bind(now)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "INSERT INTO team_versions (id, team_id, version, note, created_at) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(version_id)
        .bind(team_id)
        .bind(1_i32)
        .bind("initial roster")
        .bind(now)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;

        // The roster a brand-new project starts with: the Orchestrator as coordinator and the 12
        // verticals under it. The owner can still replace it from the Teams page afterwards.
        let roster = vertical_roster(&self.agents, organization_id).await?;
        if let Err(error) = self
            .teams
            .seed_if_empty(project.id, &roster, "seed: 12 engineering verticals")
            .await
        {
            tracing::warn!(project_id = %project.id, %error, "failed to seed the new project's team roster");
        }

        Ok(project)
    }

    pub async fn list_projects(&self, organization_id: Uuid) -> anyhow::Result<Vec<Project>> {
        let projects = sqlx::query_as::<_, Project>(
            "SELECT p.id, p.organization_id, p.name, p.created_at, t.id AS team_id, t.current_version AS team_version \
             FROM projects p LEFT JOIN project_teams t ON t.project_id = p.id \
             WHERE p.organization_id = $1 ORDER BY p.created_at DESC",
        )
        .bind(organization_id)
        .fetch_all(&self.db)
        .await?;

        Ok(projects)
    }
}
