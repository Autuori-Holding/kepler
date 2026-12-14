use axum::http::HeaderMap;
use sqlx::Row;
use uuid::Uuid;

use crate::{auth::AuthContext, error::ApiError, state::AppState};

use super::auth::require_auth;

pub async fn require_auth_context(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, ApiError> {
    require_auth(state, headers).await
}

/// A session whose role may change things: everyone but a viewer.
pub async fn require_writer(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, ApiError> {
    let context = require_auth(state, headers).await?;
    if !context.role.can_create_project() {
        return Err(ApiError::forbidden("Viewers have read-only access"));
    }
    Ok(context)
}

/// A task id taken from a request body must belong to the run that was authorized.
pub async fn ensure_task_in_run(
    state: &AppState,
    task_id: Uuid,
    run_id: Uuid,
) -> Result<(), ApiError> {
    let found: Option<Uuid> = sqlx::query_scalar("SELECT run_id FROM tasks WHERE id = $1")
        .bind(task_id)
        .fetch_optional(&state.db)
        .await
        .map_err(ApiError::internal)?;

    if found != Some(run_id) {
        return Err(ApiError::validation("Task not found in this run"));
    }
    Ok(())
}

pub async fn ensure_project_access(
    state: &AppState,
    headers: &HeaderMap,
    project_id: Uuid,
) -> Result<AuthContext, ApiError> {
    let context = require_auth(state, headers).await?;

    let organization_id: Option<Uuid> =
        sqlx::query_scalar("SELECT organization_id FROM projects WHERE id = $1")
            .bind(project_id)
            .fetch_optional(&state.db)
            .await
            .map_err(ApiError::internal)?;

    match organization_id {
        Some(organization_id) if organization_id == context.organization.id => Ok(context),
        Some(_) => Err(ApiError::forbidden(
            "Project belongs to another organization",
        )),
        None => Err(ApiError::validation("Project not found")),
    }
}

pub async fn ensure_run_access(
    state: &AppState,
    headers: &HeaderMap,
    run_id: Uuid,
) -> Result<AuthContext, ApiError> {
    let project_id: Option<Uuid> = sqlx::query_scalar("SELECT project_id FROM runs WHERE id = $1")
        .bind(run_id)
        .fetch_optional(&state.db)
        .await
        .map_err(ApiError::internal)?;

    let project_id = project_id.ok_or_else(|| ApiError::validation("Run not found"))?;

    ensure_project_access(state, headers, project_id).await
}

pub async fn ensure_task_access(
    state: &AppState,
    headers: &HeaderMap,
    task_id: Uuid,
) -> Result<AuthContext, ApiError> {
    let project_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT r.project_id FROM tasks t JOIN runs r ON r.id = t.run_id WHERE t.id = $1",
    )
    .bind(task_id)
    .fetch_optional(&state.db)
    .await
    .map_err(ApiError::internal)?;

    let project_id = project_id.ok_or_else(|| ApiError::validation("Task not found"))?;

    ensure_project_access(state, headers, project_id).await
}

pub async fn ensure_workflow_access(
    state: &AppState,
    headers: &HeaderMap,
    workflow_id: Uuid,
) -> Result<AuthContext, ApiError> {
    let project_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT r.project_id FROM workflow_executions w JOIN runs r ON r.id = w.run_id WHERE w.id = $1",
    )
    .bind(workflow_id)
    .fetch_optional(&state.db)
    .await
    .map_err(ApiError::internal)?;

    let project_id = project_id.ok_or_else(|| ApiError::validation("Workflow not found"))?;

    ensure_project_access(state, headers, project_id).await
}

pub async fn ensure_agent_access(
    state: &AppState,
    headers: &HeaderMap,
    agent_id: Uuid,
) -> Result<AuthContext, ApiError> {
    let context = require_auth(state, headers).await?;

    let agent =
        sqlx::query("SELECT organization_id, project_id FROM agent_registrations WHERE id = $1")
            .bind(agent_id)
            .fetch_optional(&state.db)
            .await
            .map_err(ApiError::internal)?;

    let Some(agent) = agent else {
        return Err(ApiError::validation("Agent not found"));
    };

    let organization_id: Uuid = agent
        .try_get("organization_id")
        .map_err(ApiError::internal)?;
    let project_id: Option<Uuid> = agent.try_get("project_id").map_err(ApiError::internal)?;

    if organization_id != context.organization.id {
        return Err(ApiError::forbidden("Agent belongs to another organization"));
    }

    if let Some(project_id) = project_id {
        return ensure_project_access(state, headers, project_id).await;
    }

    Ok(context)
}

pub async fn ensure_decision_access(
    state: &AppState,
    headers: &HeaderMap,
    decision_id: Uuid,
) -> Result<AuthContext, ApiError> {
    let project_id: Option<Uuid> =
        sqlx::query_scalar("SELECT project_id FROM decisions WHERE id = $1")
            .bind(decision_id)
            .fetch_optional(&state.db)
            .await
            .map_err(ApiError::internal)?;

    let project_id = project_id.ok_or_else(|| ApiError::validation("Decision not found"))?;

    ensure_project_access(state, headers, project_id).await
}

pub async fn ensure_lesson_access(
    state: &AppState,
    headers: &HeaderMap,
    lesson_id: Uuid,
) -> Result<AuthContext, ApiError> {
    let project_id: Option<Uuid> =
        sqlx::query_scalar("SELECT project_id FROM lessons WHERE id = $1")
            .bind(lesson_id)
            .fetch_optional(&state.db)
            .await
            .map_err(ApiError::internal)?;

    let project_id = project_id.ok_or_else(|| ApiError::validation("Lesson not found"))?;

    ensure_project_access(state, headers, project_id).await
}
