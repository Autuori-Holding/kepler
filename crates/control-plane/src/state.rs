use kepler_agent_runtime::AgentRuntimeManager;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    agents::AgentStore,
    auth::AuthStore,
    automations::AutomationStore,
    brain::{BrainStore, ScopedBrainStore},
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
    pub scoped_brain: ScopedBrainStore,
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
        // Seed existing projects that don't have a roster yet
        let seeded_rosters = teams.seed_missing_rosters(&agents).await?;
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
            scoped_brain: ScopedBrainStore::new(pool.clone()),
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
        let project_id = Uuid::new_v4();
        let project = Project {
            id: project_id,
            organization_id,
            name: request.name.clone(),
            created_at: now,
            team_id: None,
            team_version: None,
        };

        // The project, its team and version 1 are written together: no project exists without a
        // team, not even between two statements.
        let mut tx = self.db.begin().await?;

        // The project row is written in the same transaction as its team and roster, so no
        // project exists without a team, not even between two statements.
        sqlx::query(
            "INSERT INTO projects (id, organization_id, name, created_at) VALUES ($1, $2, $3, $4)",
        )
        .bind(project.id)
        .bind(project.organization_id)
        .bind(&project.name)
        .bind(project.created_at)
        .execute(&mut *tx)
        .await?;

        // Create the project team structure (team + version, without roster members yet)
        let team = self
            .teams
            .create_project_team_structure(organization_id, project_id, &mut tx)
            .await?;

        // Now add the roster: Orchestrator + 12 vertical agents (within the same transaction)
        let roster = self
            .teams
            .vertical_roster(&self.agents, organization_id)
            .await?;

        // Seed the team if empty (adds orchestrator + verticals as members)
        if let Err(error) = self
            .teams
            .seed_if_empty(
                project.id,
                &roster,
                "seed: 12 engineering verticals",
                Some(&mut tx),
            )
            .await
        {
            tracing::warn!(
                project_id = %project.id,
                %error,
                "failed to seed the new project's team roster"
            );
        }

        tx.commit().await?;

        Ok(Project {
            id: project.id,
            organization_id,
            name: project.name,
            created_at: now,
            team_id: Some(team.id),
            team_version: Some(team.current_version),
        })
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
