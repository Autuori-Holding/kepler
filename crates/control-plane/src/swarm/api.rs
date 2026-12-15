use std::convert::Infallible;

use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, patch, post},
    Json, Router,
};
use futures::{Stream, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_stream::wrappers::BroadcastStream;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use super::models::{EvidenceRecord, Memory, ProjectTree, Run, SwarmEvent, Task};
use crate::{api::guards, error::ApiError, state::AppState};

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreateRunPayload {
    pub project_id: Uuid,
    pub goal: String,
}

#[derive(Debug, Deserialize, IntoParams, ToSchema)]
pub struct ListRunsParams {
    pub project_id: Uuid,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreateTaskPayload {
    pub agent: String,
    pub title: String,
    #[serde(default)]
    pub depends_on: Vec<Uuid>,
    pub acceptance_criteria: String,
    #[serde(default)]
    pub priority: i32,
}

#[derive(Debug, Deserialize, IntoParams, ToSchema)]
pub struct ReadyTasksParams {
    pub limit: Option<u32>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct UpdateTaskPayload {
    pub status: String,
    pub result_summary: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreateEvidencePayload {
    pub run_id: Uuid,
    pub commit_sha: String,
    pub commands: Vec<String>,
    pub exit_codes: Vec<i32>,
    pub test_report: String,
    pub artifact_url: Option<String>,
    pub passed: bool,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreateMemoryPayload {
    pub agent: String,
    pub kind: String,
    pub title: String,
    pub content: String,
    #[serde(default = "default_importance")]
    pub importance: u8,
}

#[derive(Debug, Deserialize, IntoParams, ToSchema)]
pub struct SearchMemoryParams {
    pub q: Option<String>,
    /// Include `draft` memories. Off by default: the Brain reads approved text only.
    #[serde(default)]
    pub include_draft: bool,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct UpdateMemoryPayload {
    /// One of `draft`, `approved`, `rejected`.
    pub status: String,
    pub reviewer: Option<String>,
}

fn default_importance() -> u8 {
    5
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/runs", post(create_run).get(list_runs))
        .route("/api/v1/runs/{run_id}", get(get_run))
        .route("/api/v1/runs/{run_id}/stop", post(stop_run))
        .route("/api/v1/runs/{run_id}/tasks", post(create_task))
        .route("/api/v1/runs/{run_id}/tasks/ready", get(ready_tasks))
        .route("/api/v1/tasks/{task_id}", get(get_task).patch(update_task))
        .route(
            "/api/v1/tasks/{task_id}/evidence",
            post(create_evidence).get(list_evidence),
        )
        .route(
            "/api/v1/projects/{project_id}/memories",
            post(add_memory).get(search_memories),
        )
        .route(
            "/api/v1/projects/{project_id}/memories/{memory_id}",
            patch(update_memory),
        )
        .route("/api/v1/projects/{project_id}/tree", get(project_tree))
        .route("/api/v1/runs/{run_id}/events", get(stream_events))
}

#[utoipa::path(
    post,
    path = "/api/v1/runs",
    tag = "runs",
    request_body = CreateRunPayload,
    responses(
        (status = 200, description = "Run created", body = Run),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn create_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateRunPayload>,
) -> Result<Json<Run>, ApiError> {
    guards::ensure_project_access(&state, &headers, payload.project_id).await?;

    if payload.goal.trim().is_empty() {
        return Err(ApiError::validation("Run goal cannot be empty"));
    }

    // The run pins the team version it starts with; a later roster change never reaches it.
    let version = state
        .teams
        .current_version(payload.project_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| {
            ApiError::validation(
                "This project has no team version to pin: add its team before creating a run.",
            )
        })?;

    let run = state
        .swarm
        .create_run(payload.project_id, payload.goal, Some(version.id))
        .await
        .map_err(ApiError::internal)?;

    state
        .swarm
        .append_event(
            run.id,
            "system".to_string(),
            "run_created".to_string(),
            json!({ "goal": run.goal, "team_version_id": version.id, "team_version": version.version }),
        )
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(run))
}

#[utoipa::path(
    get,
    path = "/api/v1/runs",
    tag = "runs",
    params(ListRunsParams),
    responses(
        (status = 200, description = "Runs retrieved", body = Vec<Run>),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn list_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ListRunsParams>,
) -> Result<Json<Vec<Run>>, ApiError> {
    guards::ensure_project_access(&state, &headers, params.project_id).await?;

    let runs = state
        .swarm
        .list_runs(params.project_id)
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(runs))
}

#[utoipa::path(
    get,
    path = "/api/v1/runs/{run_id}",
    tag = "runs",
    params(("run_id" = Uuid, Path, description = "Run identifier")),
    responses(
        (status = 200, description = "Run retrieved", body = Run),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Run not found", body = ApiError)
    )
)]
pub async fn get_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<Uuid>,
) -> Result<Json<Run>, ApiError> {
    guards::ensure_run_access(&state, &headers, run_id).await?;

    state
        .swarm
        .get_run(run_id)
        .await
        .map_err(ApiError::internal)?
        .map(Json)
        .ok_or_else(|| ApiError::validation("Run not found"))
}

#[derive(Debug, serde::Serialize, ToSchema)]
pub struct StopRunResponse {
    pub run: Run,
}

#[utoipa::path(
    post,
    path = "/api/v1/runs/{run_id}/stop",
    tag = "runs",
    params(("run_id" = Uuid, Path, description = "Run identifier")),
    responses(
        (status = 200, description = "Run stopped", body = StopRunResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Run not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn stop_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<Uuid>,
) -> Response {
    let context = match crate::api::auth::require_auth(&state, &headers).await {
        Ok(context) => context,
        Err(_) => {
            return crate::api::auth::node_error(
                axum::http::StatusCode::UNAUTHORIZED,
                "Authentication required",
            );
        }
    };
    if !context.role.can_create_project() {
        return crate::api::auth::node_error(
            axum::http::StatusCode::FORBIDDEN,
            "Insufficient role permissions (runs:manage required)",
        );
    }
    let run = match state.swarm.get_run(run_id).await {
        Ok(run) => run,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let Some(run) = run else {
        return crate::api::auth::node_error(axum::http::StatusCode::NOT_FOUND, "Run not found");
    };
    let project_org: Option<Uuid> =
        sqlx::query_scalar("SELECT organization_id FROM projects WHERE id = $1")
            .bind(run.project_id)
            .fetch_optional(&state.db)
            .await
            .unwrap_or(None);
    if project_org != Some(context.organization.id)
        || !crate::governance::can_access_project_id(&state, &context, Some(run.project_id)).await
    {
        return crate::api::auth::node_error(
            axum::http::StatusCode::FORBIDDEN,
            "Access denied: you are not assigned to this project",
        );
    }
    // Rust runs are internal (no provider/external id), so the OpenHands stop
    // branch of Node's handler has no counterpart here.
    let updated = match state
        .swarm
        .update_run(run_id, "stopped".to_string(), run.current_round)
        .await
    {
        Ok(updated) => updated,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let Some(updated) = updated else {
        return crate::api::auth::node_error(axum::http::StatusCode::NOT_FOUND, "Run not found");
    };
    let _ = state
        .swarm
        .append_event(
            run_id,
            "kepler".to_string(),
            "run_stopped".to_string(),
            json!({ "run_id": run_id, "status": "stopped" }),
        )
        .await;
    crate::audit::audit_best_effort(
        &state.db,
        context.organization.id,
        crate::audit::NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "run:stop".to_string(),
            resource_type: "run".to_string(),
            resource_id: Some(run_id.to_string()),
            outcome: "success",
            details: format!("Stopped agent run {run_id}"),
        },
    )
    .await;
    Json(StopRunResponse { run: updated }).into_response()
}

#[utoipa::path(
    post,
    path = "/api/v1/runs/{run_id}/tasks",
    tag = "tasks",
    params(("run_id" = Uuid, Path, description = "Run identifier")),
    request_body = CreateTaskPayload,
    responses(
        (status = 200, description = "Task created", body = Task),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn create_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<Uuid>,
    Json(payload): Json<CreateTaskPayload>,
) -> Result<Json<Task>, ApiError> {
    guards::ensure_run_access(&state, &headers, run_id).await?;

    if state
        .swarm
        .get_run(run_id)
        .await
        .map_err(ApiError::internal)?
        .is_none()
    {
        return Err(ApiError::validation("Run not found"));
    }

    let task = state
        .swarm
        .create_task_with_priority(
            run_id,
            payload.agent,
            payload.title,
            payload.depends_on,
            payload.acceptance_criteria,
            payload.priority,
        )
        .await
        .map_err(ApiError::from_store_error)?;

    state
        .swarm
        .append_event(
            run_id,
            task.agent.clone(),
            "task_created".to_string(),
            json!({ "task_id": task.id, "title": task.title }),
        )
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(task))
}

#[utoipa::path(
    get,
    path = "/api/v1/runs/{run_id}/tasks/ready",
    tag = "tasks",
    params(
        ("run_id" = Uuid, Path, description = "Run identifier"),
        ReadyTasksParams
    ),
    responses(
        (status = 200, description = "Ready tasks retrieved", body = Vec<Task>),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn ready_tasks(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<Uuid>,
    Query(params): Query<ReadyTasksParams>,
) -> Result<Json<Vec<Task>>, ApiError> {
    guards::ensure_run_access(&state, &headers, run_id).await?;

    let max_concurrency = params.limit.unwrap_or(10).clamp(1, 100) as usize;
    let tasks = state
        .swarm
        .ready_tasks(run_id, max_concurrency)
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(tasks))
}

#[utoipa::path(
    get,
    path = "/api/v1/tasks/{task_id}",
    tag = "tasks",
    params(("task_id" = Uuid, Path, description = "Task identifier")),
    responses(
        (status = 200, description = "Task retrieved", body = Task),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Task not found", body = ApiError)
    )
)]
pub async fn get_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<Uuid>,
) -> Result<Response, ApiError> {
    // Unified dispatch (R4c): a project task card answers first by id, then the
    // swarm run task, exactly as the Node board reads one `/tasks/{id}` space.
    let context = guards::require_auth_context(&state, &headers).await?;
    if let Some(card) = crate::project_cards::load_card(&state, context.organization.id, task_id)
        .await
        .map_err(ApiError::internal)?
    {
        return Ok(Json(card).into_response());
    }
    guards::ensure_task_access(&state, &headers, task_id).await?;

    let task = state
        .swarm
        .get_task(task_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Task not found"))?;
    Ok(Json(task).into_response())
}

#[utoipa::path(
    patch,
    path = "/api/v1/tasks/{task_id}",
    tag = "tasks",
    params(("task_id" = Uuid, Path, description = "Task identifier")),
    request_body = UpdateTaskPayload,
    responses(
        (status = 200, description = "Task updated", body = Task),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn update_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<Uuid>,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    // Unified dispatch (R4c): card-first by id; swarm tasks keep the old contract.
    let context = guards::require_auth_context(&state, &headers).await?;
    if let Some(card) = crate::project_cards::load_card(&state, context.organization.id, task_id)
        .await
        .map_err(ApiError::internal)?
    {
        return Ok(
            crate::project_cards::patch_card_response(&state, &context, card, &payload).await,
        );
    }
    guards::ensure_task_access(&state, &headers, task_id).await?;

    let status = payload
        .get("status")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::validation("status is required"))?
        .to_string();
    let result_summary = payload
        .get("result_summary")
        .and_then(Value::as_str)
        .map(str::to_string);
    let task = state
        .swarm
        .update_task(task_id, status, result_summary)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Task not found"))?;

    state
        .swarm
        .append_event(
            task.run_id,
            task.agent.clone(),
            "task_updated".to_string(),
            json!({ "task_id": task.id, "status": task.status }),
        )
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(task).into_response())
}

#[utoipa::path(
    post,
    path = "/api/v1/tasks/{task_id}/evidence",
    tag = "evidence",
    params(("task_id" = Uuid, Path, description = "Task identifier")),
    request_body = CreateEvidencePayload,
    responses(
        (status = 200, description = "Evidence created", body = EvidenceRecord),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn create_evidence(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<Uuid>,
    Json(payload): Json<CreateEvidencePayload>,
) -> Result<Json<EvidenceRecord>, ApiError> {
    guards::ensure_task_access(&state, &headers, task_id).await?;
    guards::ensure_task_in_run(&state, task_id, payload.run_id).await?;

    let evidence = state
        .swarm
        .create_evidence(
            task_id,
            payload.run_id,
            payload.commit_sha,
            payload.commands,
            payload.exit_codes,
            payload.test_report,
            payload.artifact_url,
            payload.passed,
        )
        .await
        .map_err(ApiError::internal)?;

    state
        .swarm
        .append_event(
            payload.run_id,
            "system".to_string(),
            "evidence_created".to_string(),
            json!({ "task_id": task_id, "passed": payload.passed }),
        )
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(evidence))
}

#[utoipa::path(
    get,
    path = "/api/v1/tasks/{task_id}/evidence",
    tag = "evidence",
    params(("task_id" = Uuid, Path, description = "Task identifier")),
    responses(
        (status = 200, description = "Evidence retrieved", body = Vec<EvidenceRecord>),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn list_evidence(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<Uuid>,
) -> Result<Json<Vec<EvidenceRecord>>, ApiError> {
    guards::ensure_task_access(&state, &headers, task_id).await?;

    let evidence = state
        .swarm
        .list_evidence(task_id)
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(evidence))
}

#[utoipa::path(
    post,
    path = "/api/v1/projects/{project_id}/memories",
    tag = "memories",
    params(("project_id" = Uuid, Path, description = "Project identifier")),
    request_body = CreateMemoryPayload,
    responses(
        (status = 200, description = "Memory created", body = Memory),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn add_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
    Json(payload): Json<CreateMemoryPayload>,
) -> Result<Json<Memory>, ApiError> {
    guards::ensure_project_access(&state, &headers, project_id).await?;

    let memory = state
        .swarm
        .add_memory(
            project_id,
            payload.agent,
            payload.kind,
            payload.title,
            payload.content,
            payload.importance,
        )
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(memory))
}

#[utoipa::path(
    get,
    path = "/api/v1/projects/{project_id}/memories",
    tag = "memories",
    params(
        ("project_id" = Uuid, Path, description = "Project identifier"),
        SearchMemoryParams
    ),
    responses(
        (status = 200, description = "Memories retrieved", body = Vec<Memory>),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn search_memories(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
    Query(params): Query<SearchMemoryParams>,
) -> Result<Json<Vec<Memory>>, ApiError> {
    guards::ensure_project_access(&state, &headers, project_id).await?;

    let memories = state
        .swarm
        .search_memories(project_id, params.q, params.include_draft)
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(memories))
}

#[utoipa::path(
    patch,
    path = "/api/v1/projects/{project_id}/memories/{memory_id}",
    tag = "memories",
    params(
        ("project_id" = Uuid, Path, description = "Project identifier"),
        ("memory_id" = Uuid, Path, description = "Memory identifier")
    ),
    request_body = UpdateMemoryPayload,
    responses(
        (status = 200, description = "Memory governance updated", body = Memory),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 404, description = "Memory not found", body = ApiError),
        (status = 422, description = "Invalid status", body = ApiError)
    )
)]
pub async fn update_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((project_id, memory_id)): Path<(Uuid, Uuid)>,
    Json(payload): Json<UpdateMemoryPayload>,
) -> Result<Json<Memory>, ApiError> {
    guards::ensure_project_access(&state, &headers, project_id).await?;

    state
        .swarm
        .update_memory_governance(project_id, memory_id, payload.status, payload.reviewer)
        .await
        .map_err(ApiError::from_store_error)?
        .map(Json)
        .ok_or_else(|| ApiError::not_found("Memory not found"))
}

#[utoipa::path(
    get,
    path = "/api/v1/projects/{project_id}/tree",
    tag = "projects",
    params(("project_id" = Uuid, Path, description = "Project identifier")),
    responses(
        (status = 200, description = "Project tree retrieved", body = ProjectTree),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn project_tree(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
) -> Result<Json<ProjectTree>, ApiError> {
    guards::ensure_project_access(&state, &headers, project_id).await?;

    let tree = state
        .swarm
        .project_tree(project_id)
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(tree))
}

fn to_sse_event(event: SwarmEvent) -> Event {
    Event::default()
        .id(event.id.to_string())
        .event(event.kind.clone())
        .data(serde_json::to_string(&event).unwrap_or_else(|_| "{}".to_string()))
}

#[utoipa::path(
    get,
    path = "/api/v1/runs/{run_id}/events",
    tag = "events",
    params(("run_id" = Uuid, Path, description = "Run identifier")),
    responses(
        (status = 200, description = "Event stream", content_type = "text/event-stream"),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn stream_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<Uuid>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    guards::ensure_run_access(&state, &headers, run_id).await?;

    let since = headers
        .get("last-event-id")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);

    let receiver = state.swarm.subscribe();

    let replay = match state.swarm.events_since(run_id, since).await {
        Ok(events) => events,
        Err(error) => {
            tracing::warn!(%error, "failed to replay swarm events");
            Vec::new()
        }
    };

    let last_replayed = replay.last().map(|event| event.id).unwrap_or(since);

    let replay_stream = futures::stream::iter(
        replay
            .into_iter()
            .map(|event| Ok::<Event, Infallible>(to_sse_event(event))),
    );

    let live_stream = BroadcastStream::new(receiver).filter_map(move |result| async move {
        match result {
            Ok(event) if event.run_id == run_id && event.id > last_replayed => {
                Some(Ok::<Event, Infallible>(to_sse_event(event)))
            }
            _ => None,
        }
    });

    Ok(Sse::new(replay_stream.chain(live_stream)).keep_alive(KeepAlive::default()))
}
