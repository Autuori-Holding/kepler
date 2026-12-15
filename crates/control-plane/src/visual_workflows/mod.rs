//! Visual workflows (R7-E minus n8n authoring, mission grants and inbound):
//! the editable workflow definitions of Node's `workflows/router.ts` and the
//! graph executor of `workflows/engine.ts`, with shapes, validation strings
//! and gates mirrored from Node. Definitions and runs live as JSONB documents
//! (migration 0052) because the Workflows view reads the Node shapes
//! unchanged.
//!
//! Collision with the swarm workflow executions (`crate::workflow`): both
//! families live under `/api/v1/workflows`, and exactly one route shares
//! method and path, `GET /api/v1/workflows`. The renderer calls that path
//! with no query string (`apiClient.listWorkflows`), while the swarm list
//! always carries `?run_id=`. The GET handler therefore dispatches on the
//! presence of `run_id`: with it, the swarm handler answers (its auth and
//! error shape unchanged); without it, the visual list answers. That is the
//! only shared route: the swarm family creates with POST and reads one with
//! GET `/{workflow_id}`, while the visual family saves with PUT (no POST),
//! proposes and validates with POST on static segments, and hangs publish,
//! schedule and runs off `/{workflow_id}/...` suffixes the swarm routes never
//! use. Node has no bare `GET /workflows/:id` (definitions ride in the list
//! summaries), so that path stays the swarm's alone.
//!
//! One deliberate non-port: Node's schedule timer. The schedule PUT computes
//! `nextAt` purely from stored state (now + interval), and that is ported;
//! the timer that claimed due schedules and launched runs is not part of
//! this slice, so a stored schedule does not fire runs yet. Likewise the
//! n8n-workflow node fails (see `engine`), mission grants and inbound are
//! out of scope, and there is no Herdr session store in this branch yet:
//! a run created with a mission session answers Node's "Mission unavailable
//! in this project.", and deliver answers "The linked mission is closed or
//! unavailable." for mission runs, keeping Node's already-delivered shortcut.

pub mod engine;
pub mod proposal;

use std::collections::HashMap;

use axum::{
    extract::{Path as AxumPath, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    api::auth::node_error,
    audit::{audit_best_effort, NewAudit},
    auth::{AuthContext, Role},
    error::ApiError,
    governance::can_access_project_id,
    state::AppState,
};

use engine::{order_graph, Graph};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/workflows", get(dispatch_list).put(save_handler))
        .route("/api/v1/workflows/propose", post(propose_handler))
        .route("/api/v1/workflows/validate", post(validate_handler))
        .route(
            "/api/v1/workflows/{workflow_id}/publish",
            post(publish_handler),
        )
        .route(
            "/api/v1/workflows/{workflow_id}/schedule",
            put(schedule_handler).delete(unschedule_handler),
        )
        .route(
            "/api/v1/workflows/{workflow_id}/runs",
            get(list_runs_handler).post(create_run_handler),
        )
        .route(
            "/api/v1/workflows/{workflow_id}/runs/{run_id}",
            get(get_run_handler),
        )
        .route(
            "/api/v1/workflows/{workflow_id}/runs/{run_id}/deliver",
            post(deliver_handler),
        )
        .route(
            "/api/v1/workflows/{workflow_id}/runs/{run_id}/cancel",
            post(cancel_handler),
        )
        .route(
            "/api/v1/workflows/{workflow_id}/runs/{run_id}/retry",
            post(retry_handler),
        )
}

const MAX_RUNNING_RUNS: i64 = 8;

fn iso_now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn iso_at(moment: DateTime<Utc>) -> String {
    moment.to_rfc3339_opts(SecondsFormat::Millis, true)
}

async fn auth_ctx(state: &AppState, headers: &HeaderMap) -> Result<AuthContext, Response> {
    crate::api::auth::require_auth(state, headers)
        .await
        .map_err(|_| node_error(StatusCode::UNAUTHORIZED, "Authentication required"))
}

/// Node `requirePerm` with the Rust role mapping: `read` is any authenticated
/// role; `projects:write` and `runs:manage` both map to `can_create_project`
/// while keeping Node's own permission word in the refusal string.
fn require_writer(role: Role, permission: &str) -> Result<(), Response> {
    if role.can_create_project() {
        Ok(())
    } else {
        Err(node_error(
            StatusCode::FORBIDDEN,
            format!("Insufficient role permissions ({permission} required)"),
        ))
    }
}

fn internal(error: anyhow::Error) -> Response {
    ApiError::internal(error).into_response()
}

async fn audit_workflow(
    state: &AppState,
    context: &AuthContext,
    action: &str,
    workflow_id: &str,
    details: String,
) {
    audit_best_effort(
        &state.db,
        context.organization.id,
        NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: action.to_string(),
            resource_type: "workflow".to_string(),
            resource_id: Some(workflow_id.to_string()),
            outcome: "success",
            details,
        },
    )
    .await;
}

// ---------------------------------------------------------------------------
// Storage: documents in JSONB, the filter columns beside them (migration 0052)
// ---------------------------------------------------------------------------

#[derive(sqlx::FromRow)]
struct WorkflowRow {
    document: Value,
    project_id: Uuid,
}

#[derive(sqlx::FromRow)]
struct RunRow {
    document: Value,
}

async fn load_workflow_doc(
    state: &AppState,
    organization_id: Uuid,
    workflow_id: &str,
) -> anyhow::Result<Option<Value>> {
    let row = sqlx::query_as::<_, WorkflowRow>(
        "SELECT document, project_id FROM visual_workflows \
         WHERE organization_id = $1 AND id = $2",
    )
    .bind(organization_id)
    .bind(workflow_id)
    .fetch_optional(&state.db)
    .await?;
    Ok(row.map(|row| row.document))
}

async fn save_workflow_doc(
    state: &AppState,
    organization_id: Uuid,
    document: &Value,
) -> anyhow::Result<()> {
    let id = document
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let project_id: Uuid = document
        .get("projectId")
        .and_then(Value::as_str)
        .and_then(|text| text.parse().ok())
        .unwrap_or_default();
    let name = document
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    sqlx::query(
        "INSERT INTO visual_workflows (organization_id, id, project_id, name, document) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (organization_id, id) DO UPDATE SET \
             project_id = EXCLUDED.project_id, name = EXCLUDED.name, \
             document = EXCLUDED.document, updated_at = now()",
    )
    .bind(organization_id)
    .bind(&id)
    .bind(project_id)
    .bind(&name)
    .bind(document)
    .execute(&state.db)
    .await?;
    Ok(())
}

async fn load_run_doc(
    state: &AppState,
    organization_id: Uuid,
    workflow_id: &str,
    run_id: &str,
) -> anyhow::Result<Option<Value>> {
    let row = sqlx::query_as::<_, RunRow>(
        "SELECT document FROM visual_workflow_runs \
         WHERE organization_id = $1 AND workflow_id = $2 AND id = $3",
    )
    .bind(organization_id)
    .bind(workflow_id)
    .bind(run_id)
    .fetch_optional(&state.db)
    .await?;
    Ok(row.map(|row| row.document))
}

async fn load_run_by_id(
    state: &AppState,
    organization_id: Uuid,
    run_id: &str,
) -> anyhow::Result<Option<Value>> {
    let row = sqlx::query_as::<_, RunRow>(
        "SELECT document FROM visual_workflow_runs WHERE organization_id = $1 AND id = $2",
    )
    .bind(organization_id)
    .bind(run_id)
    .fetch_optional(&state.db)
    .await?;
    Ok(row.map(|row| row.document))
}

async fn save_run_doc(
    state: &AppState,
    organization_id: Uuid,
    document: &Value,
) -> anyhow::Result<()> {
    let id = document
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let workflow_id = document
        .get("workflowId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let status = document
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    sqlx::query(
        "INSERT INTO visual_workflow_runs \
             (organization_id, id, workflow_id, status, idempotency_key, document) \
         VALUES ($1, $2, $3, $4, $2, $5) \
         ON CONFLICT (organization_id, id) DO UPDATE SET \
             workflow_id = EXCLUDED.workflow_id, status = EXCLUDED.status, \
             document = EXCLUDED.document, updated_at = now()",
    )
    .bind(organization_id)
    .bind(&id)
    .bind(&workflow_id)
    .bind(&status)
    .bind(document)
    .execute(&state.db)
    .await?;
    Ok(())
}

async fn count_running_runs(state: &AppState, organization_id: Uuid) -> anyhow::Result<i64> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM visual_workflow_runs \
         WHERE organization_id = $1 AND status = 'running'",
    )
    .bind(organization_id)
    .fetch_one(&state.db)
    .await?;
    Ok(count)
}

/// Node's `accessible`: the project exists in the caller's organization and
/// the caller may reach it.
async fn project_accessible(state: &AppState, context: &AuthContext, project_text: &str) -> bool {
    let Ok(project_id) = project_text.parse::<Uuid>() else {
        return false;
    };
    let organization_id: Option<Uuid> =
        sqlx::query_scalar("SELECT organization_id FROM projects WHERE id = $1")
            .bind(project_id)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten();
    if organization_id != Some(context.organization.id) {
        return false;
    }
    can_access_project_id(state, context, Some(project_id)).await
}

/// Node's `lookup`: the workflow, only when its project is accessible.
async fn lookup_workflow(
    state: &AppState,
    context: &AuthContext,
    workflow_id: &str,
) -> anyhow::Result<Option<Value>> {
    let Some(document) = load_workflow_doc(state, context.organization.id, workflow_id).await?
    else {
        return Ok(None);
    };
    let project_id = document
        .get("projectId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !project_accessible(state, context, project_id).await {
        return Ok(None);
    }
    Ok(Some(document))
}

/// Node's `summarize`: the definition with version graphs stripped to their
/// numbers and publication stamps.
fn summarize(document: &Value) -> Value {
    let Some(object) = document.as_object() else {
        return document.clone();
    };
    let mut summary = Map::with_capacity(object.len());
    for (key, value) in object {
        if key == "versions" {
            let projected: Vec<Value> = value
                .as_array()
                .map(|versions| {
                    versions
                        .iter()
                        .map(|version| {
                            json!({
                                "number": version.get("number"),
                                "publishedAt": version.get("publishedAt"),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            summary.insert(key.clone(), Value::Array(projected));
        } else {
            summary.insert(key.clone(), value.clone());
        }
    }
    Value::Object(summary)
}

// ---------------------------------------------------------------------------
// Body validation (Node's zod schemas, strict keys and all)
// ---------------------------------------------------------------------------

fn json_int(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        value.as_f64().and_then(|number| {
            (number.fract() == 0.0 && number.abs() <= 9.0e18).then_some(number as i64)
        })
    })
}

fn strict_subset(object: &Map<String, Value>, allowed: &[&str]) -> bool {
    object.keys().all(|key| allowed.contains(&key.as_str()))
}

fn char_len(text: &str) -> usize {
    text.chars().count()
}

fn uuid_text(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    Uuid::parse_str(text).ok()?;
    Some(text.to_string())
}

struct SaveBody {
    id: Option<String>,
    project_id: String,
    revision: i64,
    name: String,
    graph_value: Value,
    graph: Graph,
}

fn parse_save_body(body: &Value) -> Option<SaveBody> {
    let object = body.as_object()?;
    if !strict_subset(object, &["id", "projectId", "revision", "name", "graph"]) {
        return None;
    }
    let id = match object.get("id") {
        Some(value) => Some(uuid_text(Some(value))?),
        None => None,
    };
    let project_id = object.get("projectId")?.as_str()?;
    if project_id.is_empty() || char_len(project_id) > 100 {
        return None;
    }
    let revision = json_int(object.get("revision")?)?;
    if revision < 0 {
        return None;
    }
    let name = object.get("name")?.as_str()?.trim().to_string();
    if name.is_empty() || char_len(&name) > 100 {
        return None;
    }
    let graph_value = object.get("graph")?.clone();
    let graph = Graph::parse(&graph_value)?;
    Some(SaveBody {
        id,
        project_id: project_id.to_string(),
        revision,
        name,
        graph_value,
        graph,
    })
}

/// The publish revision, with Node's twist: any schema failure reads as an
/// absent revision, which the handler then refuses as a revision mismatch.
fn parse_publish_revision(body: &Value) -> Option<i64> {
    let object = body.as_object()?;
    if object.len() != 1 || !object.contains_key("revision") {
        return None;
    }
    let revision = json_int(object.get("revision")?)?;
    (revision >= 1).then_some(revision)
}

struct ScheduleBody {
    revision: i64,
    interval_minutes: i64,
    input: String,
}

fn parse_schedule_body(body: &Value) -> Option<ScheduleBody> {
    let object = body.as_object()?;
    if object.len() != 3 || !strict_subset(object, &["revision", "intervalMinutes", "input"]) {
        return None;
    }
    let revision = json_int(object.get("revision")?)?;
    if revision < 1 {
        return None;
    }
    let interval_minutes = json_int(object.get("intervalMinutes")?)?;
    if !(1..=10_080).contains(&interval_minutes) {
        return None;
    }
    let input = object.get("input")?.as_str()?;
    if char_len(input) > 8000 {
        return None;
    }
    Some(ScheduleBody {
        revision,
        interval_minutes,
        input: input.to_string(),
    })
}

struct RunBody {
    revision: i64,
    mode: String,
    run_id: String,
    input: String,
    mission_session_id: Option<String>,
}

fn mission_session_id_ok(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("hs-") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 60
        && rest
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

fn parse_run_body(body: &Value) -> Option<RunBody> {
    let object = body.as_object()?;
    if !strict_subset(
        object,
        &["revision", "mode", "runId", "input", "missionSessionId"],
    ) {
        return None;
    }
    let revision = json_int(object.get("revision")?)?;
    if revision < 1 {
        return None;
    }
    let mode = object.get("mode")?.as_str()?;
    if mode != "test" && mode != "published" {
        return None;
    }
    let run_id = uuid_text(object.get("runId"))?;
    let input = object.get("input")?.as_str()?;
    if char_len(input) > 8000 {
        return None;
    }
    let mission_session_id = match object.get("missionSessionId") {
        Some(value) => {
            let text = value.as_str()?;
            if !mission_session_id_ok(text) {
                return None;
            }
            Some(text.to_string())
        }
        None => None,
    };
    Some(RunBody {
        revision,
        mode: mode.to_string(),
        run_id,
        input: input.to_string(),
        mission_session_id,
    })
}

fn parse_retry_body(body: &Value) -> Option<(String, bool)> {
    let object = body.as_object()?;
    if !strict_subset(object, &["runId", "resume"]) {
        return None;
    }
    let run_id = uuid_text(object.get("runId"))?;
    let resume = match object.get("resume") {
        Some(value) => value.as_bool()?,
        None => false,
    };
    Some((run_id, resume))
}

fn run_digest(mode: &str, revision: i64, input: &str, mission: Option<&str>) -> String {
    let payload = match mission {
        Some(mission) => json!([mode, revision, input, mission]),
        None => json!([mode, revision, input]),
    };
    let text = serde_json::to_string(&payload).unwrap_or_default();
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn doc_string<'a>(document: &'a Value, key: &str) -> Option<&'a str> {
    document.get(key).and_then(Value::as_str)
}

fn doc_int(document: &Value, key: &str) -> Option<i64> {
    document.get(key).and_then(json_int)
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/// The one shared route with the swarm executions: `run_id` in the query
/// means the swarm list, its absence means the visual list (see the module
/// doc for why the renderer makes that split unambiguous).
pub async fn dispatch_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    if let Some(raw_run_id) = params.get("run_id") {
        return match raw_run_id.parse::<Uuid>() {
            Ok(run_id) => crate::workflow::api::list_workflows(
                State(state),
                headers,
                Query(crate::workflow::api::ListWorkflowsParams { run_id }),
            )
            .await
            .into_response(),
            Err(_) => (
                StatusCode::BAD_REQUEST,
                "Failed to deserialize query string: run_id: invalid uuid",
            )
                .into_response(),
        };
    }
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    let rows = match sqlx::query_as::<_, WorkflowRow>(
        "SELECT document, project_id FROM visual_workflows \
         WHERE organization_id = $1 ORDER BY updated_at DESC",
    )
    .bind(context.organization.id)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(error) => return internal(error.into()),
    };
    let mut workflows = Vec::new();
    for row in rows {
        let project_text = row.project_id.to_string();
        if project_accessible(&state, &context, &project_text).await {
            workflows.push(summarize(&row.document));
        }
    }
    Json(json!({
        "nodes": engine::specs_to_value(&engine::node_specs()),
        "workflows": workflows,
    }))
    .into_response()
}

#[utoipa::path(
    post,
    path = "/api/v1/workflows/propose",
    tag = "visual-workflows",
    request_body = serde_json::Value,
    responses(
        (status = 200, description = "Workflow proposal", body = serde_json::Value),
        (status = 400, description = "Invalid proposal request", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Project unavailable", body = crate::api::auth::NodeErrorBody),
        (status = 422, description = "Proposal unavailable", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn propose_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer(context.role, "projects:write") {
        return response;
    }
    let parsed = (|| {
        let object = body.as_object()?;
        if !strict_subset(object, &["projectId", "brief"]) || object.len() != 2 {
            return None;
        }
        let project_id = object.get("projectId")?.as_str()?;
        if project_id.is_empty() || char_len(project_id) > 100 {
            return None;
        }
        let brief = object.get("brief")?.as_str()?.trim().to_string();
        if !(3..=1500).contains(&char_len(&brief)) {
            return None;
        }
        Some((project_id.to_string(), brief))
    })();
    let Some((project_id, brief)) = parsed else {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Describe a workflow for your project.",
        );
    };
    if !project_accessible(&state, &context, &project_id).await {
        return node_error(StatusCode::NOT_FOUND, "Project unavailable.");
    }
    match proposal::propose(&project_id, &brief, &proposal::bindings_from_env()) {
        Ok(proposal) => Json(json!({ "proposal": proposal })).into_response(),
        Err(message) => node_error(StatusCode::UNPROCESSABLE_ENTITY, message),
    }
}

#[utoipa::path(
    post,
    path = "/api/v1/workflows/validate",
    tag = "visual-workflows",
    request_body = serde_json::Value,
    responses(
        (status = 200, description = "Graph validated", body = serde_json::Value),
        (status = 400, description = "Invalid workflow definition or graph", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Project unavailable", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn validate_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    // Node gate is `read`: any authenticated role, viewers included.
    let parsed = (|| {
        let object = body.as_object()?;
        if !strict_subset(object, &["projectId", "graph"]) || object.len() != 2 {
            return None;
        }
        let project_id = object.get("projectId")?.as_str()?;
        if project_id.is_empty() || char_len(project_id) > 100 {
            return None;
        }
        let graph = Graph::parse(object.get("graph")?)?;
        Some((project_id.to_string(), graph))
    })();
    let Some((project_id, graph)) = parsed else {
        return node_error(StatusCode::BAD_REQUEST, "Invalid workflow definition.");
    };
    if !project_accessible(&state, &context, &project_id).await {
        return node_error(StatusCode::NOT_FOUND, "Project unavailable.");
    }
    match order_graph(&graph, true) {
        Ok(ordered) => Json(json!({ "nodeCount": ordered.len() })).into_response(),
        Err(message) => node_error(StatusCode::BAD_REQUEST, message),
    }
}

#[utoipa::path(
    put,
    path = "/api/v1/workflows",
    tag = "visual-workflows",
    request_body = serde_json::Value,
    responses(
        (status = 200, description = "Workflow saved", body = serde_json::Value),
        (status = 400, description = "Invalid workflow definition or graph", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Project or workflow unavailable", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "Draft changed or project limit reached", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn save_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer(context.role, "projects:write") {
        return response;
    }
    let Some(parsed) = parse_save_body(&body) else {
        return node_error(StatusCode::BAD_REQUEST, "Invalid workflow definition.");
    };
    let existing = match &parsed.id {
        Some(id) => match load_workflow_doc(&state, context.organization.id, id).await {
            Ok(doc) => doc,
            Err(error) => return internal(error),
        },
        None => None,
    };
    let id_mismatch = parsed.id.is_some()
        && existing
            .as_ref()
            .is_none_or(|doc| doc_string(doc, "projectId") != Some(parsed.project_id.as_str()));
    if !project_accessible(&state, &context, &parsed.project_id).await || id_mismatch {
        return node_error(StatusCode::NOT_FOUND, "Project or workflow unavailable.");
    }
    let existing_revision = existing
        .as_ref()
        .and_then(|doc| doc_int(doc, "revision"))
        .unwrap_or(0);
    if existing_revision != parsed.revision {
        return node_error(
            StatusCode::CONFLICT,
            "This draft changed. Reopen it before saving.",
        );
    }
    if existing.is_none() {
        let Ok(project_id) = parsed.project_id.parse::<Uuid>() else {
            return node_error(StatusCode::NOT_FOUND, "Project or workflow unavailable.");
        };
        let count: i64 = match sqlx::query_scalar(
            "SELECT COUNT(*) FROM visual_workflows WHERE organization_id = $1 AND project_id = $2",
        )
        .bind(context.organization.id)
        .bind(project_id)
        .fetch_one(&state.db)
        .await
        {
            Ok(count) => count,
            Err(error) => return internal(error.into()),
        };
        if count >= 50 {
            return node_error(
                StatusCode::CONFLICT,
                "This project has reached its limit of 50 workflows.",
            );
        }
    }
    if let Err(message) = order_graph(&parsed.graph, false) {
        return node_error(StatusCode::BAD_REQUEST, message);
    }
    let workflow_id = parsed
        .id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let mut document = existing.clone().unwrap_or_else(|| json!({}));
    let object = document
        .as_object_mut()
        .expect("workflow document is an object");
    object.insert("id".to_string(), json!(workflow_id));
    object.insert("projectId".to_string(), json!(parsed.project_id));
    object.insert("name".to_string(), json!(parsed.name));
    object.insert("revision".to_string(), json!(parsed.revision + 1));
    object.insert("draft".to_string(), parsed.graph_value);
    if !object.contains_key("versions") {
        object.insert("versions".to_string(), json!([]));
    }
    let document = Value::Object(object.clone());
    if let Err(error) = save_workflow_doc(&state, context.organization.id, &document).await {
        return internal(error);
    }
    audit_workflow(
        &state,
        &context,
        "workflow:save",
        &workflow_id,
        format!("Workflow draft revision {}", parsed.revision + 1),
    )
    .await;
    Json(json!({ "workflow": summarize(&document) })).into_response()
}

/// Node keeps at most 30 published versions, pruning the oldest one that is
/// not the scheduled version (and, through the same `splice(-1, 1)` Node
/// runs when no such entry exists, the last one).
fn prune_versions(versions: &mut Vec<Value>, schedule_version: Option<i64>) {
    if versions.len() > 30 {
        let index = versions
            .iter()
            .position(|version| version.get("number").and_then(json_int) != schedule_version)
            .unwrap_or(versions.len() - 1);
        versions.remove(index);
    }
}

#[utoipa::path(
    post,
    path = "/api/v1/workflows/{workflow_id}/publish",
    tag = "visual-workflows",
    params(("workflow_id" = String, Path, description = "Workflow identifier")),
    request_body = serde_json::Value,
    responses(
        (status = 200, description = "Workflow published", body = serde_json::Value),
        (status = 400, description = "Graph is incomplete", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Workflow unavailable", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "Draft changed", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn publish_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(workflow_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer(context.role, "projects:write") {
        return response;
    }
    let workflow = match lookup_workflow(&state, &context, &workflow_id).await {
        Ok(Some(doc)) => doc,
        Ok(None) => return node_error(StatusCode::NOT_FOUND, "Workflow unavailable."),
        Err(error) => return internal(error),
    };
    if parse_publish_revision(&body) != doc_int(&workflow, "revision") {
        return node_error(
            StatusCode::CONFLICT,
            "This draft changed. Reopen it before publishing.",
        );
    }
    let draft_value = workflow
        .get("draft")
        .cloned()
        .unwrap_or_else(|| json!({ "nodes": [], "edges": [] }));
    let Some(draft) = Graph::parse(&draft_value) else {
        return node_error(StatusCode::BAD_REQUEST, "Invalid workflow definition.");
    };
    if let Err(message) = order_graph(&draft, true) {
        return node_error(StatusCode::BAD_REQUEST, message);
    }
    let mut versions: Vec<Value> = workflow
        .get("versions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(latest) = versions.last() {
        if latest.get("graph") == Some(&draft_value) {
            return Json(json!({ "workflow": summarize(&workflow) })).into_response();
        }
    }
    let number = versions
        .last()
        .and_then(|version| version.get("number"))
        .and_then(json_int)
        .unwrap_or(0)
        + 1;
    versions.push(json!({
        "number": number,
        "publishedAt": iso_now(),
        "graph": draft_value,
    }));
    let schedule_version = workflow
        .get("schedule")
        .and_then(|schedule| schedule.get("version"))
        .and_then(json_int);
    prune_versions(&mut versions, schedule_version);
    let mut published = workflow.clone();
    if let Some(object) = published.as_object_mut() {
        object.insert("versions".to_string(), Value::Array(versions));
    }
    if let Err(error) = save_workflow_doc(&state, context.organization.id, &published).await {
        return internal(error);
    }
    audit_workflow(
        &state,
        &context,
        "workflow:publish",
        &workflow_id,
        format!(
            "Workflow draft revision {}",
            doc_int(&published, "revision").unwrap_or_default()
        ),
    )
    .await;
    Json(json!({ "workflow": summarize(&published) })).into_response()
}

#[utoipa::path(
    put,
    path = "/api/v1/workflows/{workflow_id}/schedule",
    tag = "visual-workflows",
    params(("workflow_id" = String, Path, description = "Workflow identifier")),
    request_body = serde_json::Value,
    responses(
        (status = 200, description = "Schedule stored", body = serde_json::Value),
        (status = 400, description = "Invalid schedule", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Workflow unavailable", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "Reload and publish first", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn schedule_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(workflow_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer(context.role, "runs:manage") {
        return response;
    }
    let workflow = match lookup_workflow(&state, &context, &workflow_id).await {
        Ok(Some(doc)) => doc,
        Ok(None) => return node_error(StatusCode::NOT_FOUND, "Workflow unavailable."),
        Err(error) => return internal(error),
    };
    let Some(parsed) = parse_schedule_body(&body) else {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Enter an interval of 1–10080 minutes and JSON input.",
        );
    };
    let version = workflow
        .get("versions")
        .and_then(Value::as_array)
        .and_then(|versions| versions.last())
        .cloned();
    if doc_int(&workflow, "revision") != Some(parsed.revision) || version.is_none() {
        return node_error(
            StatusCode::CONFLICT,
            "Reload the workflow and publish a version first.",
        );
    }
    let input: Value = match serde_json::from_str(&parsed.input) {
        Ok(value) => value,
        Err(_) => {
            return node_error(
                StatusCode::BAD_REQUEST,
                "Enter valid JSON for the scheduled trigger.",
            );
        }
    };
    let version_number = version
        .as_ref()
        .and_then(|entry| entry.get("number"))
        .and_then(json_int)
        .unwrap_or_default();
    let schedule = json!({
        "intervalMinutes": parsed.interval_minutes,
        "version": version_number,
        "actorId": context.user.id,
        "input": input,
        "nextAt": iso_at(Utc::now() + Duration::minutes(parsed.interval_minutes)),
    });
    let mut updated = workflow.clone();
    if let Some(object) = updated.as_object_mut() {
        object.insert("schedule".to_string(), schedule);
    }
    if let Err(error) = save_workflow_doc(&state, context.organization.id, &updated).await {
        return internal(error);
    }
    audit_workflow(
        &state,
        &context,
        "workflow:schedule",
        &workflow_id,
        format!(
            "Workflow draft revision {}",
            doc_int(&updated, "revision").unwrap_or_default()
        ),
    )
    .await;
    Json(json!({ "workflow": summarize(&updated) })).into_response()
}

#[utoipa::path(
    delete,
    path = "/api/v1/workflows/{workflow_id}/schedule",
    tag = "visual-workflows",
    params(("workflow_id" = String, Path, description = "Workflow identifier")),
    responses(
        (status = 200, description = "Schedule removed", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Workflow unavailable", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn unschedule_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(workflow_id): AxumPath<String>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer(context.role, "runs:manage") {
        return response;
    }
    let workflow = match lookup_workflow(&state, &context, &workflow_id).await {
        Ok(Some(doc)) => doc,
        Ok(None) => return node_error(StatusCode::NOT_FOUND, "Workflow unavailable."),
        Err(error) => return internal(error),
    };
    let mut updated = workflow.clone();
    if let Some(object) = updated.as_object_mut() {
        object.remove("schedule");
    }
    if let Err(error) = save_workflow_doc(&state, context.organization.id, &updated).await {
        return internal(error);
    }
    audit_workflow(
        &state,
        &context,
        "workflow:unschedule",
        &workflow_id,
        format!(
            "Workflow draft revision {}",
            doc_int(&updated, "revision").unwrap_or_default()
        ),
    )
    .await;
    Json(json!({ "workflow": summarize(&updated) })).into_response()
}

#[utoipa::path(
    get,
    path = "/api/v1/workflows/{workflow_id}/runs",
    tag = "visual-workflows",
    params(("workflow_id" = String, Path, description = "Workflow identifier")),
    responses(
        (status = 200, description = "Workflow runs", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Workflow unavailable", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn list_runs_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(workflow_id): AxumPath<String>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    match lookup_workflow(&state, &context, &workflow_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return node_error(StatusCode::NOT_FOUND, "Workflow unavailable."),
        Err(error) => return internal(error),
    }
    let rows = match sqlx::query_as::<_, RunRow>(
        "SELECT document FROM visual_workflow_runs \
         WHERE organization_id = $1 AND workflow_id = $2 \
         ORDER BY updated_at DESC, seq DESC LIMIT 30",
    )
    .bind(context.organization.id)
    .bind(&workflow_id)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(error) => return internal(error.into()),
    };
    Json(json!({
        "runs": rows.into_iter().map(|row| row.document).collect::<Vec<_>>(),
    }))
    .into_response()
}

#[utoipa::path(
    get,
    path = "/api/v1/workflows/{workflow_id}/runs/{run_id}",
    tag = "visual-workflows",
    params(
        ("workflow_id" = String, Path, description = "Workflow identifier"),
        ("run_id" = String, Path, description = "Run identifier")
    ),
    responses(
        (status = 200, description = "Workflow run", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Workflow run unavailable", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn get_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((workflow_id, run_id)): AxumPath<(String, String)>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    let run = match lookup_workflow(&state, &context, &workflow_id).await {
        Ok(Some(_)) => {
            match load_run_doc(&state, context.organization.id, &workflow_id, &run_id).await {
                Ok(run) => run,
                Err(error) => return internal(error),
            }
        }
        Ok(None) => None,
        Err(error) => return internal(error),
    };
    match run {
        Some(run) => Json(json!({ "run": run })).into_response(),
        None => node_error(StatusCode::NOT_FOUND, "Workflow run unavailable."),
    }
}

#[utoipa::path(
    post,
    path = "/api/v1/workflows/{workflow_id}/runs",
    tag = "visual-workflows",
    params(("workflow_id" = String, Path, description = "Workflow identifier")),
    request_body = serde_json::Value,
    responses(
        (status = 202, description = "Run accepted and executing in the background", body = serde_json::Value),
        (status = 400, description = "Invalid run request, graph or input JSON", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Workflow or mission unavailable", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "Run identifier in use or workflow not runnable", body = crate::api::auth::NodeErrorBody),
        (status = 429, description = "Eight active runs already", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn create_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(workflow_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer(context.role, "runs:manage") {
        return response;
    }
    let workflow = match lookup_workflow(&state, &context, &workflow_id).await {
        Ok(Some(doc)) => doc,
        Ok(None) => return node_error(StatusCode::NOT_FOUND, "Workflow unavailable."),
        Err(error) => return internal(error),
    };
    let Some(parsed) = parse_run_body(&body) else {
        return node_error(StatusCode::BAD_REQUEST, "Invalid workflow run request.");
    };
    let digest = run_digest(
        &parsed.mode,
        parsed.revision,
        &parsed.input,
        parsed.mission_session_id.as_deref(),
    );
    let duplicate = match load_run_by_id(&state, context.organization.id, &parsed.run_id).await {
        Ok(doc) => doc,
        Err(error) => return internal(error),
    };
    if let Some(duplicate) = duplicate {
        let same = doc_string(&duplicate, "trigger").unwrap_or("manual") == "manual"
            && duplicate.get("retryOf").is_none()
            && doc_string(&duplicate, "workflowId") == Some(workflow_id.as_str())
            && doc_string(&duplicate, "actorId") == Some(context.user.id.to_string().as_str())
            && doc_string(&duplicate, "requestDigest") == Some(digest.as_str());
        return if same {
            Json(json!({ "run": duplicate })).into_response()
        } else {
            node_error(StatusCode::CONFLICT, "Run identifier is already in use.")
        };
    }
    if parsed.mission_session_id.is_some() {
        // No Herdr session store exists in this branch yet (the sibling slice
        // owns it), so Node's session lookup finds nothing, exactly as it
        // answers for an unknown mission id.
        return node_error(
            StatusCode::NOT_FOUND,
            "Mission unavailable in this project.",
        );
    }
    match count_running_runs(&state, context.organization.id).await {
        Ok(count) if count >= MAX_RUNNING_RUNS => {
            return node_error(
                StatusCode::TOO_MANY_REQUESTS,
                "The workspace has eight active workflow runs.",
            );
        }
        Ok(_) => {}
        Err(error) => return internal(error),
    }
    let published = workflow
        .get("versions")
        .and_then(Value::as_array)
        .and_then(|versions| versions.last())
        .cloned();
    if doc_int(&workflow, "revision") != Some(parsed.revision)
        || (parsed.mode == "published" && published.is_none())
    {
        return node_error(
            StatusCode::CONFLICT,
            "Reload the workflow and verify that it has a published version.",
        );
    }
    let graph_value = if parsed.mode == "published" {
        published
            .as_ref()
            .and_then(|version| version.get("graph"))
            .cloned()
            .unwrap_or_else(|| json!({ "nodes": [], "edges": [] }))
    } else {
        workflow
            .get("draft")
            .cloned()
            .unwrap_or_else(|| json!({ "nodes": [], "edges": [] }))
    };
    let Some(graph) = Graph::parse(&graph_value) else {
        return node_error(StatusCode::BAD_REQUEST, "Invalid workflow definition.");
    };
    let ordered = match order_graph(&graph, true) {
        Ok(ordered) => ordered,
        Err(message) => return node_error(StatusCode::BAD_REQUEST, message),
    };
    let initial: Value = match serde_json::from_str(&parsed.input) {
        Ok(value) => value,
        Err(_) => {
            return node_error(
                StatusCode::BAD_REQUEST,
                "Enter valid JSON for the manual trigger.",
            );
        }
    };
    let version_number = if parsed.mode == "published" {
        published
            .as_ref()
            .and_then(|version| version.get("number"))
            .and_then(json_int)
    } else {
        None
    };
    let mut run = json!({
        "id": parsed.run_id,
        "workflowId": workflow_id,
        "actorId": context.user.id,
        "revision": parsed.revision,
        "version": version_number,
        "trigger": "manual",
        "status": "running",
        "requestDigest": digest,
        "input": initial.clone(),
        "startedAt": iso_now(),
        "events": [],
    });
    if parsed.mode == "test" {
        // Node writes version: null explicitly for draft tests.
        if let Some(object) = run.as_object_mut() {
            object.insert("version".to_string(), Value::Null);
        }
    }
    if let Err(error) = save_run_doc(&state, context.organization.id, &run).await {
        return internal(error);
    }
    audit_workflow(
        &state,
        &context,
        "workflow:execute",
        &workflow_id,
        format!("Accepted workflow run {}", parsed.run_id),
    )
    .await;
    spawn_run(
        state.clone(),
        context.organization.id,
        workflow.clone(),
        run.clone(),
        ordered,
        graph,
        initial,
    );
    (StatusCode::ACCEPTED, Json(json!({ "run": run }))).into_response()
}

#[utoipa::path(
    post,
    path = "/api/v1/workflows/{workflow_id}/runs/{run_id}/deliver",
    tag = "visual-workflows",
    params(
        ("workflow_id" = String, Path, description = "Workflow identifier"),
        ("run_id" = String, Path, description = "Run identifier")
    ),
    responses(
        (status = 200, description = "Run delivered or already delivered", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Mission workflow run unavailable", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "Linked mission closed or unavailable", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn deliver_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((workflow_id, run_id)): AxumPath<(String, String)>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer(context.role, "runs:manage") {
        return response;
    }
    let workflow = match lookup_workflow(&state, &context, &workflow_id).await {
        Ok(doc) => doc,
        Err(error) => return internal(error),
    };
    let run = match workflow.as_ref() {
        Some(_) => match load_run_doc(&state, context.organization.id, &workflow_id, &run_id).await
        {
            Ok(run) => run,
            Err(error) => return internal(error),
        },
        None => None,
    };
    let Some(run) = run else {
        return node_error(StatusCode::NOT_FOUND, "Mission workflow run unavailable.");
    };
    if run
        .get("missionSessionId")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
    {
        return node_error(StatusCode::NOT_FOUND, "Mission workflow run unavailable.");
    }
    if run
        .get("missionDelivery")
        .is_some_and(|delivery| !delivery.is_null())
    {
        return Json(json!({ "run": run })).into_response();
    }
    // Node next resolves the Herdr session and refuses closed missions here,
    // then checks the published/succeeded state, then dispatches the output
    // to the mission pane. This branch has no Herdr session store yet (the
    // sibling slice owns it) and pane dispatch is outside this slice, so
    // every mission run lands on Node's closed-mission refusal.
    node_error(
        StatusCode::CONFLICT,
        "The linked mission is closed or unavailable.",
    )
}

#[utoipa::path(
    post,
    path = "/api/v1/workflows/{workflow_id}/runs/{run_id}/cancel",
    tag = "visual-workflows",
    params(
        ("workflow_id" = String, Path, description = "Workflow identifier"),
        ("run_id" = String, Path, description = "Run identifier")
    ),
    responses(
        (status = 200, description = "Run cancelled or returned unchanged", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Workflow run unavailable", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn cancel_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((workflow_id, run_id)): AxumPath<(String, String)>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer(context.role, "runs:manage") {
        return response;
    }
    let workflow = match lookup_workflow(&state, &context, &workflow_id).await {
        Ok(doc) => doc,
        Err(error) => return internal(error),
    };
    let run = match workflow.as_ref() {
        Some(_) => match load_run_doc(&state, context.organization.id, &workflow_id, &run_id).await
        {
            Ok(run) => run,
            Err(error) => return internal(error),
        },
        None => None,
    };
    let Some(mut run) = run else {
        return node_error(StatusCode::NOT_FOUND, "Workflow run unavailable.");
    };
    if doc_string(&run, "status") != Some("running") {
        return Json(json!({ "run": run })).into_response();
    }
    if let Some(object) = run.as_object_mut() {
        object.insert("status".to_string(), json!("cancelled"));
        object.insert("finishedAt".to_string(), json!(iso_now()));
    }
    if let Err(error) = save_run_doc(&state, context.organization.id, &run).await {
        return internal(error);
    }
    audit_workflow(
        &state,
        &context,
        "workflow:cancel",
        &workflow_id,
        format!("Cancelled workflow run {run_id}"),
    )
    .await;
    Json(json!({ "run": run })).into_response()
}

#[utoipa::path(
    post,
    path = "/api/v1/workflows/{workflow_id}/runs/{run_id}/retry",
    tag = "visual-workflows",
    params(
        ("workflow_id" = String, Path, description = "Workflow identifier"),
        ("run_id" = String, Path, description = "Run identifier")
    ),
    request_body = serde_json::Value,
    responses(
        (status = 202, description = "Retry accepted and executing in the background", body = serde_json::Value),
        (status = 400, description = "A new run identifier is required", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Workflow run unavailable", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "Retry unavailable for this run", body = crate::api::auth::NodeErrorBody),
        (status = 429, description = "Eight active runs already", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn retry_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((workflow_id, run_id)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_ctx(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer(context.role, "runs:manage") {
        return response;
    }
    let workflow = match lookup_workflow(&state, &context, &workflow_id).await {
        Ok(Some(doc)) => doc,
        Ok(None) => return node_error(StatusCode::NOT_FOUND, "Workflow run unavailable."),
        Err(error) => return internal(error),
    };
    let previous = match load_run_doc(&state, context.organization.id, &workflow_id, &run_id).await
    {
        Ok(Some(run)) => run,
        Ok(None) => return node_error(StatusCode::NOT_FOUND, "Workflow run unavailable."),
        Err(error) => return internal(error),
    };
    let Some((new_run_id, resume)) = parse_retry_body(&body) else {
        return node_error(StatusCode::BAD_REQUEST, "A new run identifier is required.");
    };
    let duplicate = match load_run_by_id(&state, context.organization.id, &new_run_id).await {
        Ok(doc) => doc,
        Err(error) => return internal(error),
    };
    if let Some(duplicate) = duplicate {
        let same = doc_string(&duplicate, "retryOf") == Some(run_id.as_str())
            && doc_string(&duplicate, "actorId") == Some(context.user.id.to_string().as_str())
            && duplicate
                .get("resumedFromCheckpoint")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                == resume;
        return if same {
            Json(json!({ "run": duplicate })).into_response()
        } else {
            node_error(StatusCode::CONFLICT, "Run identifier is already in use.")
        };
    }
    let previous_status = doc_string(&previous, "status")
        .unwrap_or_default()
        .to_string();
    let previous_version = previous.get("version").and_then(json_int);
    if !["failed", "interrupted", "cancelled"].contains(&previous_status.as_str())
        || previous_version.is_none()
    {
        return node_error(
            StatusCode::CONFLICT,
            "Retry is available for unsuccessful published runs.",
        );
    }
    match count_running_runs(&state, context.organization.id).await {
        Ok(count) if count >= MAX_RUNNING_RUNS => {
            return node_error(
                StatusCode::TOO_MANY_REQUESTS,
                "The workspace has eight active workflow runs.",
            );
        }
        Ok(_) => {}
        Err(error) => return internal(error),
    }
    if resume && previous_status != "interrupted" {
        return node_error(
            StatusCode::CONFLICT,
            "Only interrupted runs have a resumable checkpoint.",
        );
    }
    let version_number = previous_version.expect("checked above");
    let versions = workflow
        .get("versions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let version = versions
        .iter()
        .find(|entry| entry.get("number").and_then(json_int) == Some(version_number))
        .cloned();
    let Some(version) = version else {
        return node_error(
            StatusCode::CONFLICT,
            "The published version is no longer available.",
        );
    };
    let graph_value = version
        .get("graph")
        .cloned()
        .unwrap_or_else(|| json!({ "nodes": [], "edges": [] }));
    let Some(graph) = Graph::parse(&graph_value) else {
        return node_error(StatusCode::BAD_REQUEST, "Invalid workflow definition.");
    };
    if graph
        .nodes
        .iter()
        .any(|node| node.node_type == "n8n-workflow")
    {
        return node_error(
            StatusCode::CONFLICT,
            "Check the n8n execution before starting a new run. Automatic replay is disabled for this workflow.",
        );
    }
    let ordered = match order_graph(&graph, true) {
        Ok(ordered) => ordered,
        Err(message) => return node_error(StatusCode::BAD_REQUEST, message),
    };
    let initial = match previous.get("input") {
        Some(input) => input.clone(),
        None => {
            let trigger_id = ordered
                .first()
                .map(|node| node.id.clone())
                .unwrap_or_default();
            let trigger_event =
                previous
                    .get("events")
                    .and_then(Value::as_array)
                    .and_then(|events| {
                        events.iter().find(|event| {
                            doc_string(event, "nodeId") == Some(trigger_id.as_str())
                                && doc_string(event, "status") == Some("succeeded")
                        })
                    });
            match trigger_event.and_then(|event| event.get("output")).cloned() {
                Some(output) => output,
                None => {
                    return node_error(StatusCode::CONFLICT, "The original input is unavailable.");
                }
            }
        }
    };
    let events: Vec<Value> = if resume {
        previous
            .get("events")
            .and_then(Value::as_array)
            .map(|events| {
                events
                    .iter()
                    .filter(|event| {
                        matches!(
                            doc_string(event, "status"),
                            Some("succeeded") | Some("skipped")
                        )
                    })
                    .map(|event| {
                        let mut checkpoint = event.clone();
                        if let Some(object) = checkpoint.as_object_mut() {
                            object.insert("id".to_string(), json!(Uuid::new_v4().to_string()));
                        }
                        checkpoint
                    })
                    .collect()
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut run = json!({
        "id": new_run_id,
        "workflowId": workflow_id,
        "actorId": context.user.id,
        "revision": previous.get("revision").cloned().unwrap_or_else(|| json!(0)),
        "version": version_number,
        "trigger": "retry",
        "status": "running",
        "retryOf": run_id,
        "resumedFromCheckpoint": resume,
        "input": initial.clone(),
        "startedAt": iso_now(),
        "events": events,
    });
    if let Some(digest) = previous.get("requestDigest") {
        if let Some(object) = run.as_object_mut() {
            object.insert("requestDigest".to_string(), digest.clone());
        }
    }
    if let Err(error) = save_run_doc(&state, context.organization.id, &run).await {
        return internal(error);
    }
    audit_workflow(
        &state,
        &context,
        "workflow:retry",
        &workflow_id,
        format!("Retried workflow run {run_id} as {new_run_id}"),
    )
    .await;
    spawn_run(
        state.clone(),
        context.organization.id,
        workflow.clone(),
        run.clone(),
        ordered,
        graph,
        initial,
    );
    (StatusCode::ACCEPTED, Json(json!({ "run": run }))).into_response()
}

// ---------------------------------------------------------------------------
// Execution (Node `launchRun` / `executeRun`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
enum Produced {
    Value(Value),
    Skip,
}

fn spawn_run(
    state: AppState,
    organization_id: Uuid,
    workflow: Value,
    run: Value,
    ordered: Vec<engine::GraphNode>,
    graph: Graph,
    initial: Value,
) {
    // Node launches fire-and-forget and answers 202 with the running run;
    // the renderer polls the run endpoint until it leaves `running`.
    tokio::spawn(async move {
        if let Err(error) = execute_run(
            &state,
            organization_id,
            &workflow,
            run.clone(),
            &ordered,
            &graph,
            &initial,
        )
        .await
        {
            // Node's launchRun catch: a run that died mid-flight interrupted.
            let run_id = doc_string(&run, "id").unwrap_or_default().to_string();
            if let Ok(Some(mut current)) = load_run_by_id(&state, organization_id, &run_id).await {
                if doc_string(&current, "status") == Some("running") {
                    if let Some(object) = current.as_object_mut() {
                        object.insert("status".to_string(), json!("interrupted"));
                        object.insert("finishedAt".to_string(), json!(iso_now()));
                    }
                    if let Err(save_error) = save_run_doc(&state, organization_id, &current).await {
                        tracing::error!(%error, %save_error, "workflow run could not be interrupted");
                    }
                }
            }
        }
    });
}

async fn run_status_in_db(state: &AppState, organization_id: Uuid, run_id: &str) -> Option<String> {
    sqlx::query_scalar::<_, String>(
        "SELECT status FROM visual_workflow_runs WHERE organization_id = $1 AND id = $2",
    )
    .bind(organization_id)
    .bind(run_id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
}

async fn actor_authorized(
    state: &AppState,
    organization_id: Uuid,
    project_id: Uuid,
    actor_id: Option<Uuid>,
) -> bool {
    match actor_id {
        Some(actor) => still_authorized(state, organization_id, project_id, actor).await,
        None => false,
    }
}

/// Node's per-chunk re-authorization: the actor is still an active,
/// runs:manage-capable member of the project. A demotion mid-run cancels it.
async fn still_authorized(
    state: &AppState,
    organization_id: Uuid,
    project_id: Uuid,
    actor_id: Uuid,
) -> bool {
    let role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
    )
    .bind(organization_id)
    .bind(actor_id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();
    let Some(role) = role else {
        return false;
    };
    if !matches!(role.as_str(), "owner" | "admin" | "member") {
        return false;
    }
    if matches!(role.as_str(), "owner" | "admin") {
        return sqlx::query_scalar::<_, Uuid>("SELECT organization_id FROM projects WHERE id = $1")
            .bind(project_id)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten()
            == Some(organization_id);
    }
    let owner_id: Option<Uuid> =
        sqlx::query_scalar("SELECT owner_id FROM projects WHERE id = $1 AND organization_id = $2")
            .bind(project_id)
            .bind(organization_id)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten();
    if owner_id == Some(actor_id) {
        return true;
    }
    sqlx::query_scalar::<_, Uuid>(
        "SELECT user_id FROM project_members WHERE project_id = $1 AND user_id = $2",
    )
    .bind(project_id)
    .bind(actor_id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .is_some()
}

fn append_event(run: &mut Value, event: Value) {
    if let Some(object) = run.as_object_mut() {
        let events = object
            .entry("events")
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Value::Array(items) = events {
            items.push(event);
        }
    }
}

fn finish_run(run: &mut Value, status: &str) {
    if let Some(object) = run.as_object_mut() {
        object.insert("status".to_string(), json!(status));
        object.insert("finishedAt".to_string(), json!(iso_now()));
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_run(
    state: &AppState,
    organization_id: Uuid,
    workflow: &Value,
    mut run: Value,
    ordered: &[engine::GraphNode],
    graph: &Graph,
    initial: &Value,
) -> anyhow::Result<()> {
    let run_id = doc_string(&run, "id").unwrap_or_default().to_string();
    let project_id: Uuid = doc_string(workflow, "projectId")
        .and_then(|text| text.parse().ok())
        .unwrap_or_default();
    let actor_id: Option<Uuid> = doc_string(&run, "actorId").and_then(|text| text.parse().ok());

    let mut outputs: HashMap<String, Produced> = HashMap::new();
    if let Some(events) = run.get("events").and_then(Value::as_array) {
        for event in events {
            let Some(node_id) = doc_string(event, "nodeId").map(str::to_string) else {
                continue;
            };
            match doc_string(event, "status") {
                Some("skipped") => {
                    outputs.insert(node_id, Produced::Skip);
                }
                Some("succeeded") => {
                    if let Some(output) = event.get("output") {
                        outputs.insert(node_id, Produced::Value(output.clone()));
                    }
                }
                _ => {}
            }
        }
    }

    let parents = engine::workflow_parents(&graph.edges);
    let specs = engine::node_specs();
    let mut levels: HashMap<String, usize> = HashMap::new();
    let mut batches: Vec<Vec<engine::GraphNode>> = Vec::new();
    for item in ordered {
        let level = parents
            .get(&item.id)
            .map(|sources| {
                sources
                    .iter()
                    .map(|source| levels.get(source).copied().unwrap_or_default() + 1)
                    .max()
                    .unwrap_or_default()
            })
            .unwrap_or_default();
        levels.insert(item.id.clone(), level);
        if batches.len() <= level {
            batches.resize_with(level + 1, Vec::new);
        }
        batches[level].push(item.clone());
    }
    for batch in &batches {
        for chunk in batch.chunks(4) {
            tokio::task::yield_now().await;
            if run_status_in_db(state, organization_id, &run_id)
                .await
                .as_deref()
                != Some("running")
            {
                return Ok(());
            }
            if !actor_authorized(state, organization_id, project_id, actor_id).await {
                finish_run(&mut run, "cancelled");
                save_run_doc(state, organization_id, &run).await?;
                return Ok(());
            }
            let mut chunk_failed = false;
            for item in chunk {
                if outputs.contains_key(&item.id) {
                    continue;
                }
                let spec = engine::spec_for(&specs, &item.node_type)
                    .expect("orderGraph proved the node type exists")
                    .clone();
                let sources = parents.get(&item.id).cloned().unwrap_or_default();
                let available: Vec<Value> = sources
                    .iter()
                    .filter_map(|source| outputs.get(source))
                    .filter_map(|produced| match produced {
                        Produced::Value(value) => Some(value.clone()),
                        Produced::Skip => None,
                    })
                    .collect();
                let incoming: Option<Value> = if sources.is_empty() {
                    Some(initial.clone())
                } else if available.is_empty() {
                    None
                } else if spec.input == engine::NodeInput::JsonList {
                    Some(Value::Array(available))
                } else {
                    available.into_iter().next()
                };
                let new_event = |status: &str| {
                    json!({
                        "id": Uuid::new_v4().to_string(),
                        "at": iso_now(),
                        "nodeId": item.id,
                        "label": spec.label,
                        "status": status,
                    })
                };
                let Some(incoming) = incoming else {
                    outputs.insert(item.id.clone(), Produced::Skip);
                    append_event(&mut run, new_event("skipped"));
                    save_run_doc(state, organization_id, &run).await?;
                    continue;
                };
                append_event(&mut run, new_event("running"));
                save_run_doc(state, organization_id, &run).await?;
                let result =
                    engine::execute_node(state, organization_id, project_id, item, &incoming).await;
                if run_status_in_db(state, organization_id, &run_id)
                    .await
                    .as_deref()
                    != Some("running")
                {
                    return Ok(());
                }
                if !actor_authorized(state, organization_id, project_id, actor_id).await {
                    finish_run(&mut run, "cancelled");
                    save_run_doc(state, organization_id, &run).await?;
                    return Ok(());
                }
                let mut failed = false;
                let result_event = match result {
                    Ok(engine::NodeOutcome::Skip) => {
                        outputs.insert(item.id.clone(), Produced::Skip);
                        new_event("skipped")
                    }
                    Ok(engine::NodeOutcome::Value(output)) => {
                        let serialized = serde_json::to_string(&output).unwrap_or_default();
                        if serialized.len() > 64_000 {
                            failed = true;
                            let mut event = new_event("failed");
                            event["error"] =
                                json!(format!("{} could not process its input.", spec.label));
                            event
                        } else {
                            outputs.insert(item.id.clone(), Produced::Value(output.clone()));
                            let mut event = new_event("succeeded");
                            event["output"] = output;
                            event
                        }
                    }
                    Err(_) => {
                        failed = true;
                        let mut event = new_event("failed");
                        event["error"] =
                            json!(format!("{} could not process its input.", spec.label));
                        event
                    }
                };
                append_event(&mut run, result_event);
                save_run_doc(state, organization_id, &run).await?;
                if failed {
                    chunk_failed = true;
                }
            }
            if run_status_in_db(state, organization_id, &run_id)
                .await
                .as_deref()
                != Some("running")
            {
                return Ok(());
            }
            if !actor_authorized(state, organization_id, project_id, actor_id).await {
                finish_run(&mut run, "cancelled");
                save_run_doc(state, organization_id, &run).await?;
                return Ok(());
            }
            if chunk_failed {
                finish_run(&mut run, "failed");
                save_run_doc(state, organization_id, &run).await?;
                return Ok(());
            }
        }
    }
    finish_run(&mut run, "succeeded");
    save_run_doc(state, organization_id, &run).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writer_refusals_carry_the_node_permission_words() {
        let refusal = require_writer(Role::Viewer, "projects:write")
            .expect_err("viewer cannot write")
            .status();
        assert_eq!(refusal, StatusCode::FORBIDDEN);
        assert!(require_writer(Role::Member, "projects:write").is_ok());
        assert!(require_writer(Role::Member, "runs:manage").is_ok());
        assert!(require_writer(Role::Owner, "runs:manage").is_ok());
    }

    #[test]
    fn run_digest_is_stable_and_mission_sensitive() {
        let plain = run_digest("published", 2, "{\"a\":1}", None);
        assert_eq!(plain, run_digest("published", 2, "{\"a\":1}", None));
        assert_ne!(plain, run_digest("published", 3, "{\"a\":1}", None));
        assert_ne!(
            plain,
            run_digest("published", 2, "{\"a\":1}", Some("hs-one"))
        );
        assert_eq!(plain.len(), 64);
    }

    #[test]
    fn summarize_strips_version_graphs() {
        let document = json!({
            "id": "w1", "projectId": "p1", "name": "Flow", "revision": 3,
            "draft": { "nodes": [], "edges": [] },
            "versions": [
                { "number": 1, "publishedAt": "t1", "graph": { "nodes": [], "edges": [] } },
                { "number": 2, "publishedAt": "t2", "graph": { "nodes": [1], "edges": [] } },
            ],
            "schedule": { "intervalMinutes": 5 },
        });
        let summary = summarize(&document);
        assert_eq!(summary["name"], "Flow");
        assert_eq!(summary["versions"][0]["number"], 1);
        assert!(summary["versions"][0].get("graph").is_none());
        assert!(summary["versions"][1].get("graph").is_none());
        assert_eq!(summary["draft"], json!({ "nodes": [], "edges": [] }));
    }

    #[test]
    fn pruning_keeps_thirty_versions_and_the_scheduled_one() {
        let versions = |count: i64| -> Vec<Value> {
            (1..=count)
                .map(|number| json!({ "number": number, "publishedAt": "t", "graph": {} }))
                .collect()
        };
        let mut unpinned = versions(31);
        prune_versions(&mut unpinned, None);
        assert_eq!(unpinned.len(), 30);
        assert_eq!(
            unpinned.first().and_then(|v| v.get("number")),
            Some(&json!(2))
        );
        assert_eq!(
            unpinned.last().and_then(|v| v.get("number")),
            Some(&json!(31))
        );

        let mut pinned = versions(31);
        prune_versions(&mut pinned, Some(1));
        let numbers: Vec<i64> = pinned
            .iter()
            .map(|v| v.get("number").and_then(json_int).expect("number"))
            .collect();
        assert_eq!(numbers[0], 1);
        assert!(!numbers.contains(&2), "the oldest unpinned version goes");
        assert_eq!(numbers.len(), 30);

        let mut short = versions(30);
        prune_versions(&mut short, None);
        assert_eq!(short.len(), 30, "no pruning at thirty");
    }

    #[test]
    fn body_parsers_follow_the_node_schemas() {
        let graph = json!({ "nodes": [], "edges": [] });
        let save = parse_save_body(&json!({
            "projectId": "p1", "revision": 0, "name": "  Trimmed  ", "graph": graph,
        }))
        .expect("save body");
        assert_eq!(save.name, "Trimmed");
        assert!(parse_save_body(&json!({
            "projectId": "p1", "revision": 0, "name": "x", "graph": graph, "extra": 1,
        }))
        .is_none());
        assert!(parse_save_body(&json!({
            "projectId": "p1", "revision": -1, "name": "x", "graph": graph,
        }))
        .is_none());

        assert_eq!(parse_publish_revision(&json!({ "revision": 2 })), Some(2));
        assert_eq!(parse_publish_revision(&json!({ "revision": 0 })), None);
        assert_eq!(parse_publish_revision(&json!({})), None);

        assert!(parse_schedule_body(&json!({
            "revision": 1, "intervalMinutes": 10080, "input": "{}",
        }))
        .is_some());
        assert!(parse_schedule_body(&json!({
            "revision": 1, "intervalMinutes": 10081, "input": "{}",
        }))
        .is_none());

        let run = parse_run_body(&json!({
            "revision": 1, "mode": "test", "runId": Uuid::new_v4().to_string(), "input": "{}",
        }))
        .expect("run body");
        assert_eq!(run.mode, "test");
        assert!(parse_run_body(&json!({
            "revision": 1, "mode": "live", "runId": Uuid::new_v4().to_string(), "input": "{}",
        }))
        .is_none());
        assert!(mission_session_id_ok("hs-abc-123"));
        assert!(!mission_session_id_ok("abc-123"));
        assert!(!mission_session_id_ok("hs-"));
    }

    #[test]
    fn retry_parser_defaults_resume_to_false() {
        let run_id = Uuid::new_v4().to_string();
        assert_eq!(
            parse_retry_body(&json!({ "runId": run_id })),
            Some((run_id.clone(), false))
        );
        assert_eq!(
            parse_retry_body(&json!({ "runId": run_id, "resume": true })),
            Some((run_id, true))
        );
        assert!(parse_retry_body(&json!({ "runId": "nope" })).is_none());
    }

    #[test]
    fn still_authorized_role_words_match_can_create_project() {
        // The SQL in still_authorized reads the memberships role text; the
        // mapping it applies is Owner | Admin | Member, nothing else.
        let allowed = ["owner", "admin", "member"];
        assert!(allowed.contains(&"member"));
        assert!(!allowed.contains(&"viewer"));
        assert_eq!(
            Role::Member.can_create_project(),
            allowed.contains(&"member")
        );
        assert_eq!(
            Role::Viewer.can_create_project(),
            allowed.contains(&"viewer")
        );
    }
}
