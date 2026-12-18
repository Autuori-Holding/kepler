//! Project handoffs (Hub phase B): messages on the project board, optionally linked to a task
//! card, addressed to a session, an agent or a team role, with a one-time read receipt.

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::FromRow;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    api::auth::{node_error, require_auth},
    auth::AuthContext,
    error::ApiError,
    governance::can_access_project_id,
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/projects/{project_id}/messages",
            get(list_messages).post(create_message),
        )
        .route(
            "/api/v1/projects/{project_id}/messages/{message_id}/read",
            post(mark_read).patch(mark_read),
        )
        .route(
            "/api/v1/projects/{project_id}/messages/{message_id}",
            patch(mark_read),
        )
}

#[derive(Debug, Clone, Serialize, ToSchema, FromRow)]
pub struct ProjectMessage {
    pub id: Uuid,
    #[serde(rename = "projectId")]
    pub project_id: Uuid,
    #[serde(rename = "taskId", skip_serializing_if = "Option::is_none")]
    pub task_id: Option<Uuid>,
    #[serde(rename = "fromSessionId", skip_serializing_if = "Option::is_none")]
    pub from_session_id: Option<String>,
    #[serde(rename = "fromAgentId", skip_serializing_if = "Option::is_none")]
    pub from_agent_id: Option<Uuid>,
    #[serde(rename = "toSessionId", skip_serializing_if = "Option::is_none")]
    pub to_session_id: Option<String>,
    #[serde(rename = "toAgentId", skip_serializing_if = "Option::is_none")]
    pub to_agent_id: Option<Uuid>,
    #[serde(rename = "toRole", skip_serializing_if = "Option::is_none")]
    pub to_role: Option<String>,
    pub subject: String,
    pub body: String,
    #[serde(rename = "createdAt")]
    pub created_at: DateTime<Utc>,
    #[serde(rename = "readAt", skip_serializing_if = "Option::is_none")]
    pub read_at: Option<DateTime<Utc>>,
}

const MESSAGE_COLUMNS: &str = "id, project_id, task_id, from_session_id, from_agent_id, \
    to_session_id, to_agent_id, to_role, subject, body, created_at, read_at";

#[derive(Debug, Serialize, ToSchema)]
pub struct ProjectMessageResponse {
    pub message: ProjectMessage,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ProjectMessageListResponse {
    pub messages: Vec<ProjectMessage>,
    #[serde(rename = "unreadCount")]
    pub unread_count: i64,
}

#[derive(Debug, Default, Deserialize, ToSchema)]
pub struct CreateMessagePayload {
    #[serde(rename = "taskId", alias = "task_id")]
    pub task_id: Option<String>,
    #[serde(rename = "fromSessionId", alias = "from_session_id")]
    pub from_session_id: Option<String>,
    #[serde(rename = "fromAgentId", alias = "from_agent_id")]
    pub from_agent_id: Option<String>,
    #[serde(rename = "toSessionId", alias = "to_session_id")]
    pub to_session_id: Option<String>,
    #[serde(rename = "toAgentId", alias = "to_agent_id")]
    pub to_agent_id: Option<String>,
    #[serde(rename = "toRole", alias = "to_role")]
    pub to_role: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct MessageListQuery {
    #[serde(
        rename = "sessionId",
        alias = "session_id",
        alias = "forSessionId",
        alias = "for_session_id"
    )]
    pub session_id: Option<String>,
    #[serde(rename = "unreadOnly", alias = "unread_only")]
    pub unread_only: Option<bool>,
}

fn clean(value: Option<&str>, max: usize) -> Option<String> {
    value
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(|item| item.chars().take(max).collect())
}

async fn auth_and_project(
    state: &AppState,
    headers: &HeaderMap,
    project_id: &str,
    write: bool,
) -> Result<(AuthContext, Uuid), Response> {
    let context = require_auth(state, headers)
        .await
        .map_err(|_| node_error(StatusCode::UNAUTHORIZED, "Authentication required"))?;
    if write && !context.role.can_create_project() {
        return Err(node_error(
            StatusCode::FORBIDDEN,
            "Insufficient role permissions (tasks:write required)",
        ));
    }
    let project_id = project_id
        .parse::<Uuid>()
        .map_err(|_| node_error(StatusCode::BAD_REQUEST, "Invalid project id"))?;
    let exists: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM projects WHERE id = $1 AND organization_id = $2")
            .bind(project_id)
            .bind(context.organization.id)
            .fetch_optional(&state.db)
            .await
            .map_err(|error| ApiError::internal(error).into_response())?;
    if exists.is_none() {
        return Err(node_error(StatusCode::NOT_FOUND, "Project not found"));
    }
    if !can_access_project_id(state, &context, Some(project_id)).await {
        return Err(node_error(
            StatusCode::FORBIDDEN,
            "Access denied: you are not assigned to this project",
        ));
    }
    Ok((context, project_id))
}

async fn resolve_task(
    state: &AppState,
    organization_id: Uuid,
    project_id: Uuid,
    raw: Option<&str>,
) -> Result<Option<Uuid>, Response> {
    let Some(raw) = clean(raw, 64) else {
        return Ok(None);
    };
    let task_id = raw
        .parse::<Uuid>()
        .map_err(|_| node_error(StatusCode::BAD_REQUEST, "taskId must be a UUID"))?;
    let task_project: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT project_id FROM project_task_cards WHERE id = $1 AND organization_id = $2",
    )
    .bind(task_id)
    .bind(organization_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| ApiError::internal(error).into_response())?;
    match task_project {
        None => Err(node_error(StatusCode::NOT_FOUND, "Task not found")),
        Some(Some(found)) if found != project_id => Err(node_error(
            StatusCode::FORBIDDEN,
            "Task does not belong to this project",
        )),
        Some(_) => Ok(Some(task_id)),
    }
}

async fn resolve_agent(
    state: &AppState,
    organization_id: Uuid,
    project_id: Uuid,
    raw: Option<&str>,
) -> Result<Option<Uuid>, Response> {
    let Some(raw) = clean(raw, 64) else {
        return Ok(None);
    };
    let agent_id = raw
        .parse::<Uuid>()
        .map_err(|_| node_error(StatusCode::BAD_REQUEST, "Agent id must be a UUID"))?;
    let agent_project: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT project_id FROM agent_registrations WHERE id = $1 AND organization_id = $2",
    )
    .bind(agent_id)
    .bind(organization_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| ApiError::internal(error).into_response())?;
    match agent_project {
        None => Err(node_error(
            StatusCode::BAD_REQUEST,
            "Agent is not in this organization",
        )),
        Some(Some(found)) if found != project_id => Err(node_error(
            StatusCode::FORBIDDEN,
            "Recipient agent belongs to another project",
        )),
        Some(_) => Ok(Some(agent_id)),
    }
}

async fn resolve_session(
    state: &AppState,
    organization_id: Uuid,
    project_id: Option<Uuid>,
    raw: Option<&str>,
    for_recipient: bool,
) -> Result<Option<(String, Option<Uuid>, Option<Uuid>)>, Response> {
    let Some(reference) = clean(raw, 120) else {
        return Ok(None);
    };
    let row: Option<(String, Option<Uuid>, Option<Uuid>)> = sqlx::query_as(
        "SELECT id, project_id, agent_registration_id FROM herdr_sessions \
         WHERE organization_id = $1 AND (id = $2 OR pane_id = $2) \
         ORDER BY (stopped_at IS NULL) DESC, created_at DESC LIMIT 1",
    )
    .bind(organization_id)
    .bind(&reference)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| ApiError::internal(error).into_response())?;
    let Some((id, session_project, agent_registration_id)) = row else {
        return Err(node_error(StatusCode::NOT_FOUND, "Herdr session not found"));
    };
    if let (Some(expected), Some(found)) = (project_id, session_project) {
        if found != expected {
            return Err(node_error(
                StatusCode::FORBIDDEN,
                if for_recipient {
                    "Recipient session belongs to another project"
                } else {
                    "Session belongs to another project"
                },
            ));
        }
    }
    Ok(Some((id, session_project, agent_registration_id)))
}

async fn session_role(
    state: &AppState,
    organization_id: Uuid,
    project_id: Uuid,
    agent_id: Uuid,
) -> Option<String> {
    sqlx::query_scalar(
        "SELECT tm.role FROM project_teams pt \
         JOIN team_versions tv ON tv.team_id = pt.id AND tv.version = pt.current_version \
         JOIN team_members tm ON tm.team_version_id = tv.id \
         WHERE pt.organization_id = $1 AND pt.project_id = $2 AND tm.agent_id = $3 \
         ORDER BY tm.created_at ASC LIMIT 1",
    )
    .bind(organization_id)
    .bind(project_id)
    .bind(agent_id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
}

async fn load_message(
    state: &AppState,
    organization_id: Uuid,
    project_id: Uuid,
    message_id: Uuid,
) -> anyhow::Result<Option<ProjectMessage>> {
    sqlx::query_as::<_, ProjectMessage>(&format!(
        "SELECT {MESSAGE_COLUMNS} FROM project_messages \
         WHERE organization_id = $1 AND project_id = $2 AND id = $3"
    ))
    .bind(organization_id)
    .bind(project_id)
    .bind(message_id)
    .fetch_optional(&state.db)
    .await
    .map_err(anyhow::Error::from)
}

fn publish_message(
    state: &AppState,
    organization_id: Uuid,
    message: &ProjectMessage,
    action: &str,
) {
    let scope = format!("project:{}", message.project_id);
    let _ = state.realtime.publish_to(
        organization_id,
        "project:message",
        Some(scope.clone()),
        Some(json!({ "action": action, "message": message })),
    );
    let _ = state.realtime.publish_to(
        organization_id,
        "workspace:updated",
        Some(scope),
        Some(json!({ "action": action, "messageId": message.id, "projectId": message.project_id })),
    );
}

#[utoipa::path(
    post,
    path = "/api/v1/projects/{project_id}/messages",
    tag = "tasks",
    params(("project_id" = Uuid, Path, description = "Project id")),
    request_body = CreateMessagePayload,
    responses(
        (status = 201, description = "Handoff created", body = ProjectMessageResponse),
        (status = 400, description = "Validation error", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Project, task or recipient not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn create_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(payload): Json<CreateMessagePayload>,
) -> Response {
    let (context, project_id) = match auth_and_project(&state, &headers, &project_id, true).await {
        Ok(ok) => ok,
        Err(response) => return response,
    };
    let org = context.organization.id;
    let subject = match clean(payload.subject.as_deref(), 200) {
        Some(subject) => subject,
        None => return node_error(StatusCode::BAD_REQUEST, "subject is required"),
    };
    let body = match clean(payload.body.as_deref(), 8000) {
        Some(body) => body,
        None => return node_error(StatusCode::BAD_REQUEST, "body is required"),
    };
    let task_id = match resolve_task(&state, org, project_id, payload.task_id.as_deref()).await {
        Ok(id) => id,
        Err(response) => return response,
    };
    let from_agent_id =
        match resolve_agent(&state, org, project_id, payload.from_agent_id.as_deref()).await {
            Ok(id) => id,
            Err(response) => return response,
        };
    let to_agent_id =
        match resolve_agent(&state, org, project_id, payload.to_agent_id.as_deref()).await {
            Ok(id) => id,
            Err(response) => return response,
        };
    let to_session = match resolve_session(
        &state,
        org,
        Some(project_id),
        payload.to_session_id.as_deref(),
        true,
    )
    .await
    {
        Ok(session) => session,
        Err(response) => return response,
    };
    let to_session_id = to_session.map(|item| item.0);
    let to_role = match clean(payload.to_role.as_deref(), 40).map(|role| role.to_ascii_lowercase())
    {
        Some(role) => {
            if !matches!(
                role.as_str(),
                "coordinator" | "worker" | "reviewer" | "monitor"
            ) {
                return node_error(
                    StatusCode::BAD_REQUEST,
                    "toRole must be coordinator, worker, reviewer or monitor",
                );
            }
            Some(role)
        }
        None => None,
    };
    if to_session_id.is_none() && to_agent_id.is_none() && to_role.is_none() {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Address the handoff to a session, an agent or a team role",
        );
    }
    let from_session_id = clean(payload.from_session_id.as_deref(), 120);

    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let id: Uuid = match sqlx::query_scalar(
        "INSERT INTO project_messages \
         (organization_id, project_id, task_id, from_session_id, from_agent_id, to_session_id, \
          to_agent_id, to_role, subject, body, created_by) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id",
    )
    .bind(org)
    .bind(project_id)
    .bind(task_id)
    .bind(from_session_id.as_deref())
    .bind(from_agent_id)
    .bind(to_session_id.as_deref())
    .bind(to_agent_id)
    .bind(to_role.as_deref())
    .bind(&subject)
    .bind(&body)
    .bind(context.user.id)
    .fetch_one(&mut *tx)
    .await
    {
        Ok(id) => id,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    if let Some(task_id) = task_id {
        let actor = from_session_id
            .as_deref()
            .map(str::to_string)
            .unwrap_or_else(|| context.user.email.clone());
        let summary = format!("Handoff: {subject}");
        if let Err(error) = sqlx::query(
            "INSERT INTO project_card_events (card_id, actor, summary, type, message) \
             VALUES ($1,$2,$3,'handoff',$4)",
        )
        .bind(task_id)
        .bind(&actor)
        .bind(summary.chars().take(200).collect::<String>())
        .bind(body.chars().take(2000).collect::<String>())
        .execute(&mut *tx)
        .await
        {
            return ApiError::internal(error).into_response();
        }
        if let Err(error) =
            sqlx::query("UPDATE project_task_cards SET updated_at = now() WHERE id = $1")
                .bind(task_id)
                .execute(&mut *tx)
                .await
        {
            return ApiError::internal(error).into_response();
        }
    }
    if let Err(error) = tx.commit().await {
        return ApiError::internal(error).into_response();
    }
    let message = match load_message(&state, org, project_id, id).await {
        Ok(Some(message)) => message,
        Ok(None) => return node_error(StatusCode::NOT_FOUND, "Message not found after write"),
        Err(error) => return ApiError::internal(error).into_response(),
    };
    publish_message(&state, org, &message, "created");
    (
        StatusCode::CREATED,
        Json(ProjectMessageResponse { message }),
    )
        .into_response()
}

#[utoipa::path(
    get,
    path = "/api/v1/projects/{project_id}/messages",
    tag = "tasks",
    params(
        ("project_id" = Uuid, Path, description = "Project id"),
        ("sessionId" = Option<String>, Query, description = "Inbox for one Herdr session id or pane id"),
        ("unreadOnly" = Option<bool>, Query, description = "Only unread messages")
    ),
    responses(
        (status = 200, description = "Project handoffs and unread count", body = ProjectMessageListResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Project or session not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn list_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Query(query): Query<MessageListQuery>,
) -> Response {
    let (context, project_id) = match auth_and_project(&state, &headers, &project_id, false).await {
        Ok(ok) => ok,
        Err(response) => return response,
    };
    let org = context.organization.id;
    let session = match resolve_session(
        &state,
        org,
        Some(project_id),
        query.session_id.as_deref(),
        false,
    )
    .await
    {
        Ok(session) => session,
        Err(response) => return response,
    };
    let (session_id, agent_id, role) = match session {
        Some((id, _project, agent_id)) => {
            let role = match agent_id {
                Some(agent_id) => session_role(&state, org, project_id, agent_id).await,
                None => None,
            };
            (Some(id), agent_id, role)
        }
        None => (None, None, None),
    };
    let unread_only = query.unread_only.unwrap_or(false);
    let messages = match sqlx::query_as::<_, ProjectMessage>(&format!(
        "SELECT {MESSAGE_COLUMNS} FROM project_messages \
         WHERE organization_id = $1 AND project_id = $2 \
         AND ($3::text IS NULL OR to_session_id = $3 OR ($4::uuid IS NOT NULL AND to_agent_id = $4) OR ($5::text IS NOT NULL AND to_role = $5)) \
         AND (NOT $6::bool OR read_at IS NULL) \
         ORDER BY created_at DESC, id DESC LIMIT 500"
    ))
    .bind(org)
    .bind(project_id)
    .bind(session_id.as_deref())
    .bind(agent_id)
    .bind(role.as_deref())
    .bind(unread_only)
    .fetch_all(&state.db)
    .await
    {
        Ok(messages) => messages,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let unread_count: i64 = match sqlx::query_scalar(
        "SELECT COUNT(*) FROM project_messages \
         WHERE organization_id = $1 AND project_id = $2 AND read_at IS NULL \
         AND ($3::text IS NULL OR to_session_id = $3 OR ($4::uuid IS NOT NULL AND to_agent_id = $4) OR ($5::text IS NOT NULL AND to_role = $5))",
    )
    .bind(org)
    .bind(project_id)
    .bind(session_id.as_deref())
    .bind(agent_id)
    .bind(role.as_deref())
    .fetch_one(&state.db)
    .await
    {
        Ok(count) => count,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    Json(ProjectMessageListResponse {
        messages,
        unread_count,
    })
    .into_response()
}

#[utoipa::path(
    post,
    path = "/api/v1/projects/{project_id}/messages/{message_id}/read",
    tag = "tasks",
    params(
        ("project_id" = Uuid, Path, description = "Project id"),
        ("message_id" = Uuid, Path, description = "Handoff id")
    ),
    responses(
        (status = 200, description = "Handoff marked read", body = ProjectMessageResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Message not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn mark_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((project_id, message_id)): Path<(String, String)>,
) -> Response {
    let (context, project_id) = match auth_and_project(&state, &headers, &project_id, false).await {
        Ok(ok) => ok,
        Err(response) => return response,
    };
    let message_id = match message_id.parse::<Uuid>() {
        Ok(id) => id,
        Err(_) => return node_error(StatusCode::BAD_REQUEST, "Invalid message id"),
    };
    let org = context.organization.id;
    let row = match load_message(&state, org, project_id, message_id).await {
        Ok(Some(message)) => message,
        Ok(None) => return node_error(StatusCode::NOT_FOUND, "Message not found"),
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let updated = match sqlx::query_as::<_, ProjectMessage>(&format!(
        "UPDATE project_messages SET read_at = COALESCE(read_at, now()) \
         WHERE organization_id = $1 AND project_id = $2 AND id = $3 \
         RETURNING {MESSAGE_COLUMNS}"
    ))
    .bind(org)
    .bind(project_id)
    .bind(message_id)
    .fetch_optional(&state.db)
    .await
    {
        Ok(Some(message)) => message,
        Ok(None) => return node_error(StatusCode::NOT_FOUND, "Message not found"),
        Err(error) => return ApiError::internal(error).into_response(),
    };
    if row.read_at.is_none() {
        publish_message(&state, org, &updated, "read");
    }
    Json(ProjectMessageResponse { message: updated }).into_response()
}
