use kepler_agent_runtime::AgentRuntimeManager;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    agents::AgentStore,
    auth::AuthStore,
    automations::AutomationStore,
    brain::BrainStore,
    domain::{CreateProjectRequest, Project},
    knowledge::KnowledgeStore,
    research::ResearchStore,
    skills::SkillsStore,
    swarm::SwarmStore,
    teams::TeamStore,
    workflow::WorkflowStore,
};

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
            teams: TeamStore::new(pool.clone()),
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
