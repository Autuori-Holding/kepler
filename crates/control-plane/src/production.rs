//! Hub phase D: one read-only production view per project.
//! It joins live Herdr agents, open incidents, recent failed runs, service checks and the last
//! release. A project with no fresh check answers unknown, never green.

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::Serialize;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    api::auth::{node_error, require_auth},
    auth::Role,
    error::ApiError,
    governance::can_access_project_id,
    herdr::sessions::effective_agent_state,
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new().route(
        "/api/v1/projects/{project_id}/production",
        get(production_view),
    )
}

#[derive(Debug, Serialize, ToSchema, sqlx::FromRow)]
pub struct ProductionCheck {
    pub id: Uuid,
    #[serde(rename = "serviceName")]
    pub service_name: String,
    pub state: String,
    pub source: String,
    #[serde(rename = "checkedAt")]
    pub checked_at: DateTime<Utc>,
}

#[derive(Debug, Serialize, ToSchema, sqlx::FromRow)]
pub struct ProjectRelease {
    #[serde(rename = "projectId")]
    pub project_id: Uuid,
    pub version: String,
    #[serde(rename = "commitSha", skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    #[serde(rename = "deployedAt")]
    pub deployed_at: DateTime<Utc>,
    pub source: String,
}

#[derive(Debug, Serialize, ToSchema, sqlx::FromRow)]
pub struct ProductionIncident {
    pub id: Uuid,
    pub title: String,
    pub severity: String,
    pub status: String,
    pub summary: String,
    #[serde(rename = "createdAt")]
    pub created_at: DateTime<Utc>,
    #[serde(rename = "updatedAt")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Serialize, ToSchema, sqlx::FromRow)]
pub struct ProductionFailedRun {
    pub id: Uuid,
    pub goal: String,
    pub status: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ProductionAgent {
    pub id: String,
    #[serde(rename = "paneId")]
    pub pane_id: String,
    pub name: String,
    #[serde(rename = "cliId")]
    pub cli_id: String,
    pub state: String,
    #[serde(rename = "lastHeartbeatAt", skip_serializing_if = "Option::is_none")]
    pub last_heartbeat_at: Option<DateTime<Utc>>,
    #[serde(rename = "lastActivityAt", skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<DateTime<Utc>>,
    #[serde(rename = "workingDirectory")]
    pub working_directory: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ProductionView {
    #[serde(rename = "projectId")]
    pub project_id: Uuid,
    #[serde(rename = "overallStatus")]
    pub overall_status: String,
    pub services: Vec<ProductionCheck>,
    #[serde(rename = "lastRelease", skip_serializing_if = "Option::is_none")]
    pub last_release: Option<ProjectRelease>,
    #[serde(rename = "openIncidents")]
    pub open_incidents: Vec<ProductionIncident>,
    #[serde(rename = "failedRuns")]
    pub failed_runs: Vec<ProductionFailedRun>,
    #[serde(rename = "activeAgents")]
    pub active_agents: Vec<ProductionAgent>,
    #[serde(rename = "generatedAt")]
    pub generated_at: DateTime<Utc>,
}

#[utoipa::path(
    get,
    path = "/api/v1/projects/{project_id}/production",
    tag = "tasks",
    params(("project_id" = Uuid, Path, description = "Project id")),
    responses(
        (status = 200, description = "Read-only production view", body = ProductionView),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Project not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn production_view(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Response {
    let context = match require_auth(&state, &headers).await {
        Ok(context) => context,
        Err(_) => return node_error(StatusCode::UNAUTHORIZED, "Authentication required"),
    };
    let project_id = match project_id.parse::<Uuid>() {
        Ok(id) => id,
        Err(_) => return node_error(StatusCode::BAD_REQUEST, "Invalid project id"),
    };
    let exists: Option<i32> =
        match sqlx::query_scalar("SELECT 1 FROM projects WHERE id = $1 AND organization_id = $2")
            .bind(project_id)
            .bind(context.organization.id)
            .fetch_optional(&state.db)
            .await
        {
            Ok(row) => row,
            Err(error) => return ApiError::internal(error).into_response(),
        };
    if exists.is_none() {
        return node_error(StatusCode::NOT_FOUND, "Project not found");
    }
    if context.role != Role::Viewer
        && !can_access_project_id(&state, &context, Some(project_id)).await
    {
        return node_error(
            StatusCode::FORBIDDEN,
            "Access denied: you are not assigned to this project",
        );
    }
    let org = context.organization.id;
    let services = match sqlx::query_as::<_, ProductionCheck>(
        "SELECT id, service_name, state, source, checked_at FROM production_checks \
         WHERE organization_id = $1 AND project_id = $2 ORDER BY service_name",
    )
    .bind(org)
    .bind(project_id)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let overall_status = if services.is_empty() {
        "unknown"
    } else if services.iter().any(|check| check.state == "down") {
        "down"
    } else if services.iter().any(|check| check.state == "unknown") {
        "unknown"
    } else {
        "up"
    }
    .to_string();
    let last_release = match sqlx::query_as::<_, ProjectRelease>(
        "SELECT project_id, version, commit_sha, deployed_at, source FROM project_releases \
         WHERE organization_id = $1 AND project_id = $2 ORDER BY deployed_at DESC LIMIT 1",
    )
    .bind(org)
    .bind(project_id)
    .fetch_optional(&state.db)
    .await
    {
        Ok(row) => row,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let open_incidents = match sqlx::query_as::<_, ProductionIncident>(
        "SELECT id, title, severity, status, summary, created_at, updated_at FROM incidents \
         WHERE organization_id = $1 AND project_id = $2 AND status IN ('open', 'investigating', 'mitigated') \
         ORDER BY created_at DESC LIMIT 50",
    )
    .bind(org)
    .bind(project_id)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let failed_runs = match sqlx::query_as::<_, ProductionFailedRun>(
        "SELECT id, goal, status, updated_at FROM runs \
         WHERE project_id = $1 AND lower(status) IN ('failed', 'failure', 'error', 'blocked') \
         ORDER BY updated_at DESC LIMIT 20",
    )
    .bind(project_id)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let agent_rows: Result<Vec<(String, String, String, String, String, Option<DateTime<Utc>>, Option<DateTime<Utc>>, String)>, _> =
        sqlx::query_as(
            "SELECT id, pane_id, title, cli_id, state, last_heartbeat_at, last_activity_at, working_directory \
             FROM herdr_sessions WHERE organization_id = $1 AND project_id = $2 AND stopped_at IS NULL \
             ORDER BY COALESCE(last_heartbeat_at, created_at) DESC LIMIT 100",
        )
        .bind(org)
        .bind(project_id)
        .fetch_all(&state.db)
        .await;
    let active_agents = match agent_rows {
        Ok(rows) => rows
            .into_iter()
            .filter_map(
                |(
                    id,
                    pane_id,
                    name,
                    cli_id,
                    db_state,
                    last_heartbeat_at,
                    last_activity_at,
                    working_directory,
                )| {
                    let state = effective_agent_state(&db_state, last_heartbeat_at).to_string();
                    (state != "offline").then_some(ProductionAgent {
                        id,
                        pane_id,
                        name,
                        cli_id,
                        state,
                        last_heartbeat_at,
                        last_activity_at,
                        working_directory,
                    })
                },
            )
            .collect(),
        Err(error) => return ApiError::internal(error).into_response(),
    };
    Json(ProductionView {
        project_id,
        overall_status,
        services,
        last_release,
        open_incidents,
        failed_runs,
        active_agents,
        generated_at: Utc::now(),
    })
    .into_response()
}
