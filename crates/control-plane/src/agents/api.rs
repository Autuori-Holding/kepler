use std::collections::BTreeMap;
use std::convert::Infallible;
use std::path::PathBuf;
use std::time::Duration;

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use futures::stream::Stream;
use kepler_agent_adapters::{InvocationRequest, GENERIC_CLI_RUNTIME};
use kepler_agent_discovery::{
    discover_agents as run_discovery, AdapterTier, CapabilitySupport, DiscoveryStatus,
};
use kepler_agent_runtime::{AgentSessionStatus, ExecutionPolicy, SpawnAgentRequest};
use kepler_terminal_engine::{OutputStream, TerminalMode};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use super::models::{
    AgentCapabilitiesDto, AgentProfilePatch, AgentRegistration, AgentSessionDetail,
    AgentSessionEventRecord, AgentSessionRecord, CreateAgentPayload, DiscoveredAgentDto,
    DiscoveryReportDto, DiscoverySummaryDto, InvocationPreview, InvokeAgentPayload,
    KillSwitchResponse, SendSessionInputPayload, SpawnAgentSessionPayload, UpdateAgentPayload,
    DEFAULT_MAX_CONCURRENT_RUNS, DEFAULT_MAX_COST_PER_RUN_USD, MAX_CONCURRENT_RUNS_CAP,
    MAX_COST_PER_RUN_USD_CAP, ORCHESTRATOR_SLUG,
};
use super::runtime::runtime_for;
use crate::api::guards;
use crate::error::ApiError;
use crate::state::AppState;

#[derive(Debug, Deserialize, IntoParams, ToSchema)]
pub struct ListAgentsParams {
    pub project_id: Option<Uuid>,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/agents", get(list_agents).post(create_agent))
        .route("/api/v1/agents/discover", get(discover_agents))
        .route(
            "/api/v1/agents/sessions",
            get(list_agent_sessions).post(spawn_agent_session),
        )
        .route(
            "/api/v1/agents/sessions/kill-switch",
            post(kill_switch_sessions),
        )
        .route(
            "/api/v1/agents/sessions/{session_id}",
            get(get_agent_session).delete(terminate_session),
        )
        .route(
            "/api/v1/agents/sessions/{session_id}/input",
            post(send_session_input),
        )
        .route(
            "/api/v1/agents/sessions/{session_id}/interrupt",
            post(interrupt_session),
        )
        .route(
            "/api/v1/agents/sessions/{session_id}/stream",
            get(stream_session_output),
        )
        // Static route before the `{agent_id}` parameter: Axum matches the named slug first, so
        // `orchestrator` never reaches the UUID extractor.
        .route("/api/v1/agents/orchestrator", get(get_orchestrator))
        .route(
            "/api/v1/agents/{agent_id}",
            get(get_agent).patch(update_agent).delete(delete_agent),
        )
        .route(
            "/api/v1/agents/{agent_id}/preview",
            post(preview_invocation),
        )
}

/// Characters of instructions one agent may carry: every order it receives repeats them.
const INSTRUCTIONS_MAX: usize = 40_000;

fn check_instructions(text: &str) -> Result<(), ApiError> {
    if text.chars().count() > INSTRUCTIONS_MAX {
        return Err(ApiError::validation(
            "Agent instructions are longer than 40000 characters",
        ));
    }
    Ok(())
}

/// Catalog slugs never collide with the built-in ones (`orchestrator`, `v01-…`).
fn is_catalog_slug(slug: &str) -> bool {
    slug.len() <= 120
        && slug.strip_prefix("catalog-").is_some_and(|rest| {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

/// One trimmed list entry, capped so a single long string cannot fill a profile row.
fn node_list_item(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(120).collect())
    }
}

/// Reads a string array in the Command Center shape. Missing or non-array values are empty, the
/// entries are trimmed to 120 characters, and at most `cap` entries are kept.
fn node_string_list(body: &Value, key: &str, cap: usize) -> Vec<String> {
    body.get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter_map(node_list_item)
                .take(cap)
                .collect()
        })
        .unwrap_or_default()
}

/// Like `node_string_list`, but `None` when the key is absent or not an array so a patch leaves
/// the stored list untouched.
fn node_string_list_patch(body: &Value, key: &str, cap: usize) -> Option<Vec<String>> {
    body.get(key)
        .and_then(Value::as_array)
        .map(|_| node_string_list(body, key, cap))
}

fn parse_max_concurrent_runs(value: &Value) -> i32 {
    let parsed = value.as_f64().or_else(|| {
        value
            .as_str()
            .and_then(|raw| raw.trim().parse::<f64>().ok())
    });
    match parsed {
        Some(amount) if amount.is_finite() && amount >= 1.0 => {
            amount.floor().min(MAX_CONCURRENT_RUNS_CAP as f64) as i32
        }
        _ => DEFAULT_MAX_CONCURRENT_RUNS,
    }
}

fn parse_max_cost_per_run_usd(value: &Value) -> f64 {
    let parsed = value.as_f64().or_else(|| {
        value
            .as_str()
            .and_then(|raw| raw.trim().parse::<f64>().ok())
    });
    match parsed {
        Some(amount) if amount.is_finite() && amount > 0.0 => amount.min(MAX_COST_PER_RUN_USD_CAP),
        _ => DEFAULT_MAX_COST_PER_RUN_USD,
    }
}

fn parse_preferred_cli_patch(body: &Value) -> Option<Option<String>> {
    match body.get("preferredCliId") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(raw)) => {
            let value: String = raw.trim().chars().take(60).collect();
            Some(if value.is_empty() { None } else { Some(value) })
        }
        Some(_) => None,
    }
}

async fn resolve_node_project(
    state: &AppState,
    context: &crate::auth::AuthContext,
    raw: &str,
) -> Result<Option<Uuid>, Response> {
    if raw.is_empty() {
        return Ok(None);
    }
    let parsed = raw.parse::<Uuid>().ok();
    let allowed = match parsed {
        Some(project_id) => {
            crate::governance::can_access_project_id(state, context, Some(project_id)).await
        }
        None => false,
    };
    if !allowed {
        return Err(crate::api::auth::node_error(
            StatusCode::FORBIDDEN,
            "Access denied: you are not assigned to this project",
        ));
    }
    let Some(project_id) = parsed else {
        return Ok(None);
    };
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM projects WHERE organization_id = $1 AND id = $2)",
    )
    .bind(context.organization.id)
    .bind(project_id)
    .fetch_one(&state.db)
    .await
    .unwrap_or(false);
    Ok(if exists { Some(project_id) } else { None })
}

async fn validate_project_permissions(
    state: &AppState,
    context: &crate::auth::AuthContext,
    permissions: &[String],
) -> Result<(), Response> {
    for raw in permissions {
        let Ok(project_id) = raw.parse::<Uuid>() else {
            continue;
        };
        let allowed =
            crate::governance::can_access_project_id(state, context, Some(project_id)).await;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM projects WHERE organization_id = $1 AND id = $2)",
        )
        .bind(context.organization.id)
        .bind(project_id)
        .fetch_one(&state.db)
        .await
        .unwrap_or(false);
        if !allowed || !exists {
            return Err(crate::api::auth::node_error(
                StatusCode::FORBIDDEN,
                "Access denied: you are not assigned to this project",
            ));
        }
    }
    Ok(())
}

fn primary_project_permission(permissions: &[String]) -> Option<Uuid> {
    permissions.iter().find_map(|raw| raw.parse::<Uuid>().ok())
}

#[utoipa::path(
    get,
    path = "/api/v1/agents",
    tag = "agents",
    params(ListAgentsParams),
    responses(
        (status = 200, description = "Agents retrieved", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn list_agents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ListAgentsParams>,
) -> Response {
    let context = match guards::require_auth_context(&state, &headers).await {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };

    if let Some(project_id) = params.project_id {
        if let Err(error) = guards::ensure_project_access(&state, &headers, project_id).await {
            return error.into_response();
        }
    } else {
        // A fresh organization is created while the server is running, after the boot-time
        // backfill: its roster would stay empty and no team could be formed. The call is
        // idempotent, and the roster is what the team dialog reads.
        if let Err(error) = state
            .agents
            .ensure_vertical_agents(context.organization.id)
            .await
        {
            return ApiError::internal(error).into_response();
        }
        if let Err(error) = state
            .agents
            .ensure_orchestrator(context.organization.id)
            .await
        {
            return ApiError::internal(error).into_response();
        }
    }

    let agents = match state
        .agents
        .list(context.organization.id, params.project_id)
        .await
    {
        Ok(agents) => agents,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let statuses = load_integration_statuses(&state, context.organization.id).await;
    let privileged = matches!(
        context.role,
        crate::auth::Role::Owner | crate::auth::Role::Admin
    );
    let accessible = if privileged || params.project_id.is_some() {
        std::collections::HashSet::new()
    } else {
        accessible_project_set(&state, &context).await
    };
    let visible: Vec<Value> = agents
        .iter()
        .filter(|agent| {
            params.project_id.is_some()
                || privileged
                || agent.project_id.is_none()
                || agent
                    .project_id
                    .map(|id| accessible.contains(&id))
                    .unwrap_or(false)
        })
        .map(|agent| node_agent(agent, &statuses))
        .collect();
    Json(json!({ "agents": visible })).into_response()
}

async fn accessible_project_set(
    state: &AppState,
    context: &crate::auth::AuthContext,
) -> std::collections::HashSet<Uuid> {
    sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM projects WHERE organization_id = $1 AND (owner_id = $2 \
         OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = projects.id AND pm.user_id = $2))",
    )
    .bind(context.organization.id)
    .bind(context.user.id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default()
    .into_iter()
    .collect()
}

fn node_provider(runtime: &str) -> &'static str {
    match runtime {
        "claude_code" => "claude_code",
        "codex" => "codex",
        "opencode" => "herdr",
        _ => "openhands",
    }
}

fn node_type(agent: &AgentRegistration) -> &'static str {
    if agent.slug.as_deref() == Some(ORCHESTRATOR_SLUG) {
        "orchestrator"
    } else if agent.runtime.to_lowercase().contains("mcp") {
        "mcp"
    } else {
        "coding"
    }
}

async fn load_integration_statuses(
    state: &AppState,
    organization_id: Uuid,
) -> std::collections::HashMap<String, String> {
    if let Err(error) = crate::integrations::seed_defaults_if_empty(state, organization_id).await {
        tracing::warn!(%error, "failed to seed integrations");
    }
    sqlx::query_as::<_, (String, String)>(
        "SELECT id, status FROM integrations WHERE organization_id = $1",
    )
    .bind(organization_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default()
    .into_iter()
    .collect()
}

/// The Command Center's Agent shape for one registration. Domain-specific fields that Rust does
/// not model yet (endpoint URL) are omitted, as Node's optional fields allow.
fn node_agent(
    agent: &AgentRegistration,
    integration_statuses: &std::collections::HashMap<String, String>,
) -> Value {
    let provider = node_provider(&agent.runtime);
    let adapter_status = integration_statuses
        .get(provider)
        .map(String::as_str)
        .unwrap_or("unconfigured");
    let availability = if matches!(provider, "claude_code" | "codex") {
        "not_implemented"
    } else if agent.slug.as_deref() == Some(ORCHESTRATOR_SLUG) || adapter_status == "connected" {
        "available"
    } else {
        "offline"
    };
    let assigned_verticals: Vec<String> = if !agent.assigned_vertical_ids.is_empty() {
        agent.assigned_vertical_ids.clone()
    } else {
        match agent.slug.as_deref() {
            Some(slug) if crate::brain::plan_engine::core_vertical(slug).is_some() => {
                vec![slug.to_string()]
            }
            _ => Vec::new(),
        }
    };
    let project_permissions: Vec<String> = if !agent.project_permissions.is_empty() {
        agent.project_permissions.clone()
    } else {
        agent
            .project_id
            .map(|id| id.to_string())
            .into_iter()
            .collect()
    };
    let mut out = json!({
        "id": agent.id,
        "name": agent.name,
        "slug": agent.slug,
        "project_id": agent.project_id,
        "organization_id": agent.organization_id,
        "type": node_type(agent),
        "provider": provider,
        "adapterStatus": adapter_status,
        "model": agent.model.clone().unwrap_or_else(|| "unspecified".to_string()),
        "capabilities": agent.allowed_tools,
        "supportedTools": agent.allowed_tools,
        "assignedVerticalIds": assigned_verticals,
        "assignedSkillSlugs": agent.assigned_skill_slugs,
        "assignedMcpServerIds": agent.assigned_mcp_server_ids,
        "assignedPluginIds": agent.assigned_plugin_ids,
        "maxConcurrentRuns": agent.max_concurrent_runs,
        "maxCostPerRunUsd": agent.max_cost_per_run_usd,
        "projectPermissions": project_permissions,
        "repositoryPermissions": [],
        "availability": availability,
        "status": if availability == "available" { "idle" } else { "offline" },
        "usage": { "totalTokens": 0, "totalInputTokens": 0, "totalOutputTokens": 0 },
        "totalCostUsd": 0,
        "totalRuns": 0,
        "createdAt": agent.created_at,
        "updatedAt": agent.updated_at,
    });
    if !agent.system_prompt.is_empty() {
        out["systemPrompt"] = json!(agent.system_prompt);
    }
    if let Some(cli_id) = &agent.preferred_cli_id {
        out["preferredCliId"] = json!(cli_id);
    }
    if let Some(project_id) = agent.project_id {
        out["assignedProjectId"] = json!(project_id);
    }
    out
}

fn merged_agent_response(
    agent: &AgentRegistration,
    statuses: &std::collections::HashMap<String, String>,
) -> Value {
    let mut base = serde_json::to_value(agent).unwrap_or(Value::Null);
    if let Some(object) = base.as_object_mut() {
        object.insert("agent".to_string(), node_agent(agent, statuses));
    }
    base
}

#[utoipa::path(
    post,
    path = "/api/v1/agents",
    tag = "agents",
    request_body = serde_json::Value,
    responses(
        (status = 200, description = "Agent registered (Rust-native shape)", body = serde_json::Value),
        (status = 201, description = "Agent registered (Command Center shape)", body = serde_json::Value),
        (status = 400, description = "Validation error", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn create_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let node_shaped = [
        "provider",
        "type",
        "endpointUrl",
        "assignedProjectId",
        "assignedVerticalIds",
        "assignedSkillSlugs",
        "assignedMcpServerIds",
        "assignedPluginIds",
        "preferredCliId",
        "maxConcurrentRuns",
        "maxCostPerRunUsd",
        "projectPermissions",
        "supportedTools",
        "systemPrompt",
    ]
    .iter()
    .any(|key| body.get(key).is_some());
    if node_shaped {
        return create_agent_node_shaped(state, headers, body).await;
    }
    let payload: CreateAgentPayload = match serde_json::from_value(body) {
        Ok(payload) => payload,
        Err(error) => return ApiError::validation(error.to_string()).into_response(),
    };
    match create_agent_rust(&state, &headers, payload).await {
        Ok(agent) => {
            let statuses = load_integration_statuses(&state, agent.organization_id).await;
            Json(merged_agent_response(&agent, &statuses)).into_response()
        }
        Err(error) => error.into_response(),
    }
}

async fn create_agent_node_shaped(state: AppState, headers: HeaderMap, body: Value) -> Response {
    let context = match crate::api::auth::require_auth(&state, &headers).await {
        Ok(context) => context,
        Err(_) => {
            return crate::api::auth::node_error(
                StatusCode::UNAUTHORIZED,
                "Authentication required",
            );
        }
    };
    if !context.role.can_create_project() {
        return crate::api::auth::node_error(
            StatusCode::FORBIDDEN,
            "Insufficient role permissions (runs:manage required)",
        );
    }
    let str_field = |key: &str, max_chars: usize| -> String {
        body.get(key)
            .and_then(Value::as_str)
            .map(|text| text.trim().chars().take(max_chars).collect())
            .unwrap_or_default()
    };
    let name = str_field("name", 100);
    if name.chars().count() < 2 {
        return crate::api::auth::node_error(
            StatusCode::BAD_REQUEST,
            "Agent name must be at least 2 characters",
        );
    }
    let provider = str_field("provider", 40);
    let provider = if ["openhands", "herdr", "eros", "mcp", "claude_code", "codex"]
        .contains(&provider.as_str())
    {
        provider
    } else {
        "openhands".to_string()
    };
    let assigned_project_raw = str_field("assignedProjectId", 64);
    let mut assigned_project =
        match resolve_node_project(&state, &context, &assigned_project_raw).await {
            Ok(project) => project,
            Err(response) => return response,
        };
    let endpoint_raw = str_field("endpointUrl", 300);
    if !endpoint_raw.is_empty() {
        if let Err(message) = crate::store_core::urls::validate_external_url(
            &endpoint_raw,
            crate::store_core::urls::allow_private_from_env(),
        ) {
            return crate::api::auth::node_error(StatusCode::BAD_REQUEST, message);
        }
    }
    let model = {
        let value = str_field("model", 100);
        if value.is_empty() {
            "unspecified".to_string()
        } else {
            value
        }
    };
    let strings_of = |key: &str, cap: usize| -> Vec<String> {
        body.get(key)
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .take(cap)
                    .collect()
            })
            .unwrap_or_default()
    };
    let capabilities = strings_of("capabilities", 12);
    let supported_tools = strings_of("supportedTools", 20);
    let allowed_tools = if supported_tools.is_empty() && !capabilities.is_empty() {
        capabilities.clone()
    } else {
        supported_tools.clone()
    };
    let system_prompt = str_field("systemPrompt", 4000);
    let assigned_vertical_ids = node_string_list(&body, "assignedVerticalIds", 12);
    let assigned_skill_slugs = node_string_list(&body, "assignedSkillSlugs", 40);
    let assigned_mcp_server_ids = node_string_list(&body, "assignedMcpServerIds", 20);
    let assigned_plugin_ids = node_string_list(&body, "assignedPluginIds", 20);
    let preferred_cli_id = {
        let value = str_field("preferredCliId", 60);
        if value.is_empty() {
            None
        } else {
            Some(value)
        }
    };
    let max_concurrent_runs = body
        .get("maxConcurrentRuns")
        .map(parse_max_concurrent_runs)
        .unwrap_or(DEFAULT_MAX_CONCURRENT_RUNS);
    let max_cost_per_run_usd = body
        .get("maxCostPerRunUsd")
        .map(parse_max_cost_per_run_usd)
        .unwrap_or(DEFAULT_MAX_COST_PER_RUN_USD);
    let project_permissions_supplied = node_string_list_patch(&body, "projectPermissions", 20);
    let project_permissions = project_permissions_supplied.clone().unwrap_or_default();
    if let Some(permissions) = &project_permissions_supplied {
        if let Err(response) = validate_project_permissions(&state, &context, permissions).await {
            return response;
        }
        if assigned_project.is_none() {
            assigned_project = primary_project_permission(permissions);
        }
    }
    let profile_patch = AgentProfilePatch {
        project_id: None,
        assigned_vertical_ids: Some(assigned_vertical_ids),
        assigned_skill_slugs: Some(assigned_skill_slugs),
        assigned_mcp_server_ids: Some(assigned_mcp_server_ids),
        assigned_plugin_ids: Some(assigned_plugin_ids),
        preferred_cli_id: Some(preferred_cli_id),
        max_concurrent_runs: Some(max_concurrent_runs),
        max_cost_per_run_usd: Some(max_cost_per_run_usd),
        project_permissions: Some(project_permissions),
        ..AgentProfilePatch::default()
    };
    let slug = {
        let value = str_field("slug", 120);
        if value.is_empty() {
            None
        } else {
            Some(value)
        }
    };
    if let Some(slug) = slug.as_deref() {
        if !is_catalog_slug(slug) {
            return crate::api::auth::node_error(
                StatusCode::BAD_REQUEST,
                "An agent slug must start with `catalog-` and use a-z, 0-9 or `-`",
            );
        }
    }
    if system_prompt.chars().count() > INSTRUCTIONS_MAX {
        return crate::api::auth::node_error(
            StatusCode::BAD_REQUEST,
            "Agent instructions are longer than 40000 characters",
        );
    }
    let (runtime, command) = match provider.as_str() {
        "claude_code" => ("claude_code", "claude"),
        "codex" => ("codex", "codex"),
        "herdr" => ("opencode", "opencode"),
        _ => ("generic_cli", provider.as_str()),
    };
    let org = context.organization.id;
    if let Some(slug) = slug.as_deref() {
        if let Ok(Some(existing)) = state.agents.get_by_slug(org, slug).await {
            if let Err(error) = state
                .agents
                .set_instructions(existing.id, &system_prompt)
                .await
            {
                return ApiError::internal(error).into_response();
            }
            if let Err(error) = state
                .agents
                .update(
                    existing.id,
                    None,
                    None,
                    None,
                    Some(allowed_tools.clone()),
                    None,
                    Some(model.clone()),
                    None,
                )
                .await
            {
                return ApiError::internal(error).into_response();
            }
            let mut existing_patch = profile_patch.clone();
            existing_patch.project_id = if body.get("assignedProjectId").is_some()
                || project_permissions_supplied.is_some()
            {
                Some(assigned_project)
            } else {
                None
            };
            let agent = match state
                .agents
                .update_profile(existing.id, existing_patch)
                .await
            {
                Ok(Some(agent)) => agent,
                Ok(None) => {
                    return crate::api::auth::node_error(StatusCode::NOT_FOUND, "Agent not found");
                }
                Err(error) => return ApiError::internal(error).into_response(),
            };
            let statuses = load_integration_statuses(&state, org).await;
            let merged = merged_agent_response(&agent, &statuses);
            return (StatusCode::CREATED, Json(merged)).into_response();
        }
    }
    let created = state
        .agents
        .create(
            org,
            assigned_project,
            name.clone(),
            runtime.to_string(),
            command.to_string(),
            Vec::new(),
            BTreeMap::new(),
            allowed_tools,
            Vec::new(),
            Some(model),
            true,
        )
        .await;
    let created = match created {
        Ok(agent) => agent,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let described = match state.agents.describe(created, slug, system_prompt).await {
        Ok(agent) => agent,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let agent = match state
        .agents
        .update_profile(described.id, profile_patch)
        .await
    {
        Ok(Some(agent)) => agent,
        Ok(None) => {
            return crate::api::auth::node_error(StatusCode::NOT_FOUND, "Agent not found");
        }
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let statuses = load_integration_statuses(&state, org).await;
    let adapter = statuses
        .get(&provider)
        .cloned()
        .unwrap_or_else(|| "unconfigured".to_string());
    let verticals_in = agent.assigned_vertical_ids.clone();
    crate::audit::audit_best_effort(
        &state.db,
        org,
        crate::audit::NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "agent:register".to_string(),
            resource_type: "agent".to_string(),
            resource_id: Some(agent.id.to_string()),
            outcome: "success",
            details: format!(
                "Registered agent \"{}\" (provider={}, adapterStatus={}, verticals={})",
                agent.name,
                provider,
                adapter,
                if verticals_in.is_empty() {
                    "none".to_string()
                } else {
                    verticals_in.join(",")
                }
            ),
        },
    )
    .await;
    (
        StatusCode::CREATED,
        Json(merged_agent_response(&agent, &statuses)),
    )
        .into_response()
}

async fn create_agent_rust(
    state: &AppState,
    headers: &HeaderMap,
    payload: CreateAgentPayload,
) -> Result<AgentRegistration, ApiError> {
    let context = if let Some(project_id) = payload.project_id {
        guards::ensure_project_access(state, headers, project_id).await?
    } else {
        guards::require_auth_context(state, headers).await?
    };

    if !context.role.can_create_project() {
        return Err(ApiError::forbidden("Viewers cannot register agents"));
    }

    if payload.name.trim().is_empty() {
        return Err(ApiError::validation("Agent name cannot be empty"));
    }

    check_instructions(&payload.system_prompt)?;
    if let Some(slug) = payload.slug.as_deref() {
        if !is_catalog_slug(slug) {
            return Err(ApiError::validation(
                "An agent slug must start with `catalog-` and use a-z, 0-9 or `-`",
            ));
        }
    }

    let runtime =
        runtime_for(&payload.runtime).map_err(|error| ApiError::validation(error.to_string()))?;

    let candidate = AgentRegistration {
        id: Uuid::new_v4(),
        organization_id: context.organization.id,
        project_id: payload.project_id,
        name: payload.name,
        slug: payload.slug,
        system_prompt: payload.system_prompt,
        runtime: payload.runtime,
        command: payload.command,
        args: payload.args,
        env: payload.env,
        allowed_tools: payload.allowed_tools,
        disallowed_tools: payload.disallowed_tools,
        model: payload.model,
        enabled: payload.enabled,
        assigned_vertical_ids: Vec::new(),
        assigned_skill_slugs: Vec::new(),
        assigned_mcp_server_ids: Vec::new(),
        assigned_plugin_ids: Vec::new(),
        preferred_cli_id: None,
        max_concurrent_runs: DEFAULT_MAX_CONCURRENT_RUNS,
        max_cost_per_run_usd: DEFAULT_MAX_COST_PER_RUN_USD,
        project_permissions: Vec::new(),
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    };

    runtime
        .validate(&candidate)
        .map_err(|error| ApiError::validation(error.to_string()))?;

    // A catalog entry already registered keeps its agent and takes the latest text.
    if let Some(slug) = candidate.slug.as_deref() {
        let existing = state
            .agents
            .get_by_slug(candidate.organization_id, slug)
            .await
            .map_err(ApiError::internal)?;
        if let Some(existing) = existing {
            state
                .agents
                .set_instructions(existing.id, &candidate.system_prompt)
                .await
                .map_err(ApiError::internal)?;
            return Ok(AgentRegistration {
                system_prompt: candidate.system_prompt,
                ..existing
            });
        }
    }

    let agent = state
        .agents
        .create(
            candidate.organization_id,
            candidate.project_id,
            candidate.name,
            candidate.runtime,
            candidate.command,
            candidate.args,
            candidate.env,
            candidate.allowed_tools,
            candidate.disallowed_tools,
            candidate.model,
            candidate.enabled,
        )
        .await
        .map_err(ApiError::internal)?;
    let agent = state
        .agents
        .describe(agent, candidate.slug, candidate.system_prompt)
        .await
        .map_err(ApiError::internal)?;

    Ok(agent)
}

#[utoipa::path(
    get,
    path = "/api/v1/agents/orchestrator",
    tag = "agents",
    responses(
        (status = 200, description = "The organization's default agent", body = AgentRegistration),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn get_orchestrator(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<AgentRegistration>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;

    let orchestrator = state
        .agents
        .ensure_orchestrator(context.organization.id)
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(orchestrator))
}

#[utoipa::path(
    get,
    path = "/api/v1/agents/{agent_id}",
    tag = "agents",
    params(("agent_id" = Uuid, Path, description = "Agent identifier")),
    responses(
        (status = 200, description = "Agent retrieved", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Agent not found", body = ApiError)
    )
)]
pub async fn get_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(agent_id): Path<Uuid>,
) -> Response {
    if let Err(error) = guards::ensure_agent_access(&state, &headers, agent_id).await {
        return error.into_response();
    }
    let agent = match state.agents.get(agent_id).await {
        Ok(Some(agent)) => agent,
        Ok(None) => return ApiError::validation("Agent not found").into_response(),
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let statuses = load_integration_statuses(&state, agent.organization_id).await;
    Json(merged_agent_response(&agent, &statuses)).into_response()
}

#[utoipa::path(
    patch,
    path = "/api/v1/agents/{agent_id}",
    tag = "agents",
    params(("agent_id" = Uuid, Path, description = "Agent identifier")),
    request_body = serde_json::Value,
    responses(
        (status = 200, description = "Agent updated", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Agent not found", body = ApiError)
    )
)]
pub async fn update_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(agent_id): Path<Uuid>,
    Json(body): Json<Value>,
) -> Response {
    let node_shaped = [
        "systemPrompt",
        "supportedTools",
        "assignedVerticalIds",
        "assignedSkillSlugs",
        "assignedMcpServerIds",
        "assignedPluginIds",
        "preferredCliId",
        "maxConcurrentRuns",
        "maxCostPerRunUsd",
        "projectPermissions",
        "assignedProjectId",
        "name",
    ]
    .iter()
    .any(|key| body.get(key).is_some());
    if node_shaped {
        return update_agent_node_shaped(state, headers, agent_id, body).await;
    }
    let payload: UpdateAgentPayload = match serde_json::from_value(body) {
        Ok(payload) => payload,
        Err(error) => return ApiError::validation(error.to_string()).into_response(),
    };
    match update_agent_rust(&state, &headers, agent_id, payload).await {
        Ok(agent) => {
            let statuses = load_integration_statuses(&state, agent.organization_id).await;
            Json(merged_agent_response(&agent, &statuses)).into_response()
        }
        Err(error) => error.into_response(),
    }
}

async fn update_agent_node_shaped(
    state: AppState,
    headers: HeaderMap,
    agent_id: Uuid,
    body: Value,
) -> Response {
    let context = match guards::require_auth_context(&state, &headers).await {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    if let Err(error) = guards::ensure_agent_access(&state, &headers, agent_id).await {
        return error.into_response();
    }
    if !context.role.can_create_project() {
        return crate::api::auth::node_error(
            StatusCode::FORBIDDEN,
            "Insufficient role permissions (runs:manage required)",
        );
    }
    let current = match state.agents.get(agent_id).await {
        Ok(Some(agent)) => agent,
        Ok(None) => {
            return crate::api::auth::node_error(StatusCode::NOT_FOUND, "Agent not found");
        }
        Err(error) => return ApiError::internal(error).into_response(),
    };
    if !crate::governance::can_access_project_id(&state, &context, current.project_id).await {
        return crate::api::auth::node_error(
            StatusCode::FORBIDDEN,
            "Access denied: you are not assigned to this project",
        );
    }
    let str_field = |key: &str, max_chars: usize| -> String {
        body.get(key)
            .and_then(Value::as_str)
            .map(|text| text.trim().chars().take(max_chars).collect())
            .unwrap_or_default()
    };
    let new_name = match body.get("name").and_then(Value::as_str) {
        Some(raw) if raw.trim().chars().count() >= 2 => Some(str_field("name", 100)),
        _ => None,
    };
    let new_model = match body.get("model").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => Some(str_field("model", 100)),
        _ => None,
    };
    let new_tools = body
        .get("supportedTools")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .take(20)
                .collect::<Vec<_>>()
        });
    let new_prompt = body
        .get("systemPrompt")
        .and_then(Value::as_str)
        .map(|prompt| prompt.trim().chars().take(4000).collect::<String>());
    let assigned_vertical_ids = node_string_list_patch(&body, "assignedVerticalIds", 12);
    let assigned_skill_slugs = node_string_list_patch(&body, "assignedSkillSlugs", 40);
    let assigned_mcp_server_ids = node_string_list_patch(&body, "assignedMcpServerIds", 20);
    let assigned_plugin_ids = node_string_list_patch(&body, "assignedPluginIds", 20);
    let preferred_cli_id = parse_preferred_cli_patch(&body);
    let max_concurrent_runs = body.get("maxConcurrentRuns").map(parse_max_concurrent_runs);
    let max_cost_per_run_usd = body.get("maxCostPerRunUsd").map(parse_max_cost_per_run_usd);
    let project_permissions = node_string_list_patch(&body, "projectPermissions", 20);
    if let Some(permissions) = &project_permissions {
        if let Err(response) = validate_project_permissions(&state, &context, permissions).await {
            return response;
        }
    }
    let assigned_project_patch = match body.get("assignedProjectId") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(raw)) => {
            let cleaned: String = raw.trim().chars().take(64).collect();
            if cleaned.is_empty() {
                Some(None)
            } else {
                match resolve_node_project(&state, &context, &cleaned).await {
                    Ok(project) => Some(project),
                    Err(response) => return response,
                }
            }
        }
        Some(_) => None,
    };
    let project_patch = assigned_project_patch.or_else(|| {
        project_permissions.as_ref().and_then(|permissions| {
            if permissions.is_empty() {
                Some(None)
            } else {
                primary_project_permission(permissions).map(Some)
            }
        })
    });
    let profile_patch = AgentProfilePatch {
        name: new_name,
        project_id: project_patch,
        assigned_vertical_ids,
        assigned_skill_slugs,
        assigned_mcp_server_ids,
        assigned_plugin_ids,
        preferred_cli_id,
        max_concurrent_runs,
        max_cost_per_run_usd,
        project_permissions,
    };
    if !profile_patch.is_empty() {
        if let Err(error) = state.agents.update_profile(agent_id, profile_patch).await {
            return ApiError::internal(error).into_response();
        }
    }
    if new_model.is_some() || new_tools.is_some() {
        if let Err(error) = state
            .agents
            .update(
                agent_id,
                None,
                None,
                None,
                new_tools.clone(),
                None,
                new_model.clone(),
                None,
            )
            .await
        {
            return ApiError::internal(error).into_response();
        }
    }
    if let Some(prompt) = new_prompt {
        if let Err(error) = state.agents.set_instructions(agent_id, &prompt).await {
            return ApiError::internal(error).into_response();
        }
    }
    let updated = match state.agents.get(agent_id).await {
        Ok(Some(agent)) => agent,
        Ok(None) => {
            return crate::api::auth::node_error(StatusCode::NOT_FOUND, "Agent not found");
        }
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let statuses = load_integration_statuses(&state, updated.organization_id).await;
    let node = node_agent(&updated, &statuses);
    crate::audit::audit_best_effort(
        &state.db,
        updated.organization_id,
        crate::audit::NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "agent:update".to_string(),
            resource_type: "agent".to_string(),
            resource_id: Some(agent_id.to_string()),
            outcome: "success",
            details: format!(
                "Updated agent \"{}\" (verticals={}, availability={})",
                updated.name,
                node["assignedVerticalIds"]
                    .as_array()
                    .map(|items| items
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(","))
                    .unwrap_or_default(),
                node["availability"].as_str().unwrap_or("offline")
            ),
        },
    )
    .await;
    Json(merged_agent_response(&updated, &statuses)).into_response()
}

async fn update_agent_rust(
    state: &AppState,
    headers: &HeaderMap,
    agent_id: Uuid,
    payload: UpdateAgentPayload,
) -> Result<AgentRegistration, ApiError> {
    guards::ensure_agent_access(state, headers, agent_id).await?;

    let current = state
        .agents
        .get(agent_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Agent not found"))?;

    // The Orchestrator has no executable: its runtime is the control-plane role, so the CLI
    // validation does not apply. Its model and enabled flag stay editable.
    if current.slug.as_deref() != Some(ORCHESTRATOR_SLUG) {
        let runtime = runtime_for(&current.runtime)
            .map_err(|error| ApiError::validation(error.to_string()))?;

        let candidate = AgentRegistration {
            command: payload
                .command
                .clone()
                .unwrap_or_else(|| current.command.clone()),
            args: payload.args.clone().unwrap_or_else(|| current.args.clone()),
            env: payload.env.clone().unwrap_or_else(|| current.env.clone()),
            allowed_tools: payload
                .allowed_tools
                .clone()
                .unwrap_or_else(|| current.allowed_tools.clone()),
            disallowed_tools: payload
                .disallowed_tools
                .clone()
                .unwrap_or_else(|| current.disallowed_tools.clone()),
            model: payload.model.clone().or_else(|| current.model.clone()),
            enabled: payload.enabled.unwrap_or(current.enabled),
            ..current.clone()
        };

        runtime
            .validate(&candidate)
            .map_err(|error| ApiError::validation(error.to_string()))?;
    }

    if let Some(instructions) = payload.system_prompt.as_deref() {
        check_instructions(instructions)?;
        state
            .agents
            .set_instructions(agent_id, instructions)
            .await
            .map_err(ApiError::internal)?;
    }

    let agent = state
        .agents
        .update(
            agent_id,
            payload.command,
            payload.args,
            payload.env,
            payload.allowed_tools,
            payload.disallowed_tools,
            payload.model,
            payload.enabled,
        )
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Agent not found"))?;

    Ok(agent)
}

#[utoipa::path(
    delete,
    path = "/api/v1/agents/{agent_id}",
    tag = "agents",
    params(("agent_id" = Uuid, Path, description = "Agent identifier")),
    responses(
        (status = 200, description = "Agent deleted", body = crate::api::auth::OkResponse),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Agent not found", body = ApiError)
    )
)]
pub async fn delete_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(agent_id): Path<Uuid>,
) -> Response {
    let context = match guards::require_auth_context(&state, &headers).await {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    if let Err(error) = guards::ensure_agent_access(&state, &headers, agent_id).await {
        return error.into_response();
    }
    let agent = match state.agents.get(agent_id).await {
        Ok(agent) => agent,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let Some(agent) = agent else {
        return ApiError::validation("Agent not found").into_response();
    };

    // The default agent is the one the composer resolves to; deleting it would leave every
    // organization without a home. Disable it instead if it must not run.
    if agent.slug.as_deref() == Some(ORCHESTRATOR_SLUG) {
        return ApiError::forbidden("The orchestrator is the default agent and cannot be deleted")
            .into_response();
    }

    let deleted = match state.agents.delete(agent_id).await {
        Ok(deleted) => deleted,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    if !deleted {
        return ApiError::validation("Agent not found").into_response();
    }
    crate::audit::audit_best_effort(
        &state.db,
        context.organization.id,
        crate::audit::NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "agent:delete".to_string(),
            resource_type: "agent".to_string(),
            resource_id: Some(agent_id.to_string()),
            outcome: "success",
            details: format!(
                "Removed agent \"{}\" ({})",
                agent.name,
                node_provider(&agent.runtime)
            ),
        },
    )
    .await;
    Json(crate::api::auth::OkResponse { ok: true }).into_response()
}

#[utoipa::path(
    post,
    path = "/api/v1/agents/{agent_id}/preview",
    tag = "agents",
    params(("agent_id" = Uuid, Path, description = "Agent identifier")),
    request_body = InvokeAgentPayload,
    responses(
        (status = 200, description = "Invocation preview created", body = InvocationPreview),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn preview_invocation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(agent_id): Path<Uuid>,
    Json(payload): Json<InvokeAgentPayload>,
) -> Result<Json<InvocationPreview>, ApiError> {
    guards::ensure_agent_access(&state, &headers, agent_id).await?;

    let agent = state
        .agents
        .get(agent_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Agent not found"))?;

    let runtime =
        runtime_for(&agent.runtime).map_err(|error| ApiError::validation(error.to_string()))?;

    let invocation = runtime
        .build_invocation(&agent, &payload.prompt)
        .map_err(|error| ApiError::validation(error.to_string()))?;

    Ok(Json(InvocationPreview {
        runtime: agent.runtime.clone(),
        agent_name: agent.name.clone(),
        invocation,
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/agents/discover",
    tag = "agents",
    responses(
        (status = 200, description = "Discovered CLI agents", body = DiscoveryReportDto),
        (status = 401, description = "Unauthorized", body = ApiError)
    )
)]
pub async fn discover_agents(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<DiscoveryReportDto>, ApiError> {
    guards::require_auth_context(&state, &headers).await?;
    let report = run_discovery(&[]).await;

    let agents = report
        .agents
        .into_iter()
        .map(|agent| DiscoveredAgentDto {
            id: agent.id,
            display_name: agent.display_name,
            binary_name: agent.binary_name,
            executable_path: agent.executable_path.display().to_string(),
            version: agent.version,
            version_probed: agent.version_probed,
            adapter_tier: match agent.adapter_tier {
                AdapterTier::Protocol => "protocol".into(),
                AdapterTier::Native => "native".into(),
                AdapterTier::Generic => "generic".into(),
            },
            status: match agent.status {
                DiscoveryStatus::Verified => "verified".into(),
                DiscoveryStatus::DetectedUnprobed => "detected_unprobed".into(),
                DiscoveryStatus::ProbeFailed => "probe_failed".into(),
            },
            capabilities: AgentCapabilitiesDto {
                non_interactive: cap_str(agent.capabilities.non_interactive),
                pty: cap_str(agent.capabilities.pty),
                json_stream: cap_str(agent.capabilities.json_stream),
                resume: cap_str(agent.capabilities.resume),
                tool_policy: cap_str(agent.capabilities.tool_policy),
                verified: agent.capabilities.verified,
            },
        })
        .collect();

    Ok(Json(DiscoveryReportDto {
        scanned_at: report.scanned_at,
        agents,
        summary: DiscoverySummaryDto {
            executables_found: report.summary.executables_found,
            verified_integrations: report.summary.verified_integrations,
            generic_adapters: report.summary.generic_adapters,
        },
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/agents/sessions",
    tag = "agents",
    responses(
        (status = 200, description = "Agent sessions retrieved", body = Vec<AgentSessionRecord>),
        (status = 401, description = "Unauthorized", body = ApiError)
    )
)]
pub async fn list_agent_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<AgentSessionRecord>>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let sessions = state
        .agents
        .list_sessions(context.organization.id)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(sessions))
}

#[utoipa::path(
    post,
    path = "/api/v1/agents/sessions",
    tag = "agents",
    request_body = SpawnAgentSessionPayload,
    responses(
        (status = 200, description = "Agent session started", body = AgentSessionRecord),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn spawn_agent_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<SpawnAgentSessionPayload>,
) -> Result<Json<AgentSessionRecord>, ApiError> {
    let context = if let Some(project_id) = payload.project_id {
        guards::ensure_project_access(&state, &headers, project_id).await?
    } else {
        guards::require_auth_context(&state, &headers).await?
    };

    if !context.role.can_create_project() {
        return Err(ApiError::forbidden("Viewers cannot spawn agent sessions"));
    }

    if let Some(run_id) = payload.run_id {
        guards::ensure_run_access(&state, &headers, run_id).await?;
    }
    if let (Some(project_id), Some(run_id)) = (payload.project_id, payload.run_id) {
        let run_project_id: Option<Uuid> =
            sqlx::query_scalar("SELECT project_id FROM runs WHERE id = $1")
                .bind(run_id)
                .fetch_optional(&state.db)
                .await
                .map_err(ApiError::internal)?;
        if run_project_id != Some(project_id) {
            return Err(ApiError::validation("Run does not belong to the project"));
        }
    }
    if let Some(task_id) = payload.task_id {
        match payload.run_id {
            Some(run_id) => guards::ensure_task_in_run(&state, task_id, run_id).await?,
            None => {
                guards::ensure_task_access(&state, &headers, task_id).await?;
            }
        }
    }

    let (runtime_id, command, base_args, env, allowed_tools, disallowed_tools, model) =
        if let Some(agent_id) = payload.agent_id {
            guards::ensure_agent_access(&state, &headers, agent_id).await?;
            let reg = state
                .agents
                .get(agent_id)
                .await
                .map_err(ApiError::internal)?
                .ok_or_else(|| ApiError::validation("Agent not found"))?;
            if let (Some(agent_project_id), Some(project_id)) = (reg.project_id, payload.project_id)
            {
                if agent_project_id != project_id {
                    return Err(ApiError::validation("Agent belongs to a different project"));
                }
            }
            (
                reg.runtime,
                reg.command,
                reg.args,
                reg.env,
                reg.allowed_tools,
                reg.disallowed_tools,
                payload.model.or(reg.model),
            )
        } else {
            let runtime_id = payload
                .runtime
                .clone()
                .unwrap_or_else(|| GENERIC_CLI_RUNTIME.into());
            let command = payload.command.clone().ok_or_else(|| {
                ApiError::validation("command is required when agent_id is omitted")
            })?;
            (
                runtime_id,
                command,
                payload.args.clone(),
                BTreeMap::new(),
                Vec::new(),
                Vec::new(),
                payload.model.clone(),
            )
        };

    let working_directory = payload.working_directory.clone().map(PathBuf::from);
    let snap = state
        .runtime
        .spawn(SpawnAgentRequest {
            runtime: runtime_id,
            invocation: InvocationRequest {
                command,
                base_args,
                env,
                allowed_tools,
                disallowed_tools,
                model,
                prompt: payload.prompt,
                working_directory: payload.working_directory.clone(),
            },
            policy: ExecutionPolicy {
                working_directory,
                inherit_env: true,
                sanitize_secrets: true,
                timeout_secs: payload.timeout_secs.or(Some(600)),
                terminal_mode: if payload.use_pty {
                    TerminalMode::default()
                } else {
                    TerminalMode::Pipe
                },
                close_stdin: false,
            },
        })
        .await
        .map_err(|err| ApiError::validation(err.to_string()))?;

    let record = state
        .agents
        .create_session(
            snap.id,
            context.organization.id,
            payload.project_id,
            payload.run_id,
            payload.task_id,
            payload.agent_id,
            snap.runtime.clone(),
            snap.program.clone(),
            snap.args.clone(),
            snap.working_directory
                .as_ref()
                .map(|p| p.display().to_string()),
            session_status_str(snap.status).into(),
            snap.pid.and_then(|p| i32::try_from(p).ok()),
        )
        .await
        .map_err(ApiError::internal)?;

    // Background sync from runtime lifecycle and output stream to PostgreSQL.
    let event_state = state.clone();
    let event_session_id = snap.id;
    if let Ok(mut rx) = state.runtime.stream_output(event_session_id).await {
        tokio::spawn(async move {
            while let Ok(event) = rx.recv().await {
                if let Some(chunk) = event.chunk {
                    let stream = match chunk.stream {
                        OutputStream::Pty => "pty",
                        OutputStream::Stdout => "stdout",
                        OutputStream::Stderr => "stderr",
                    };
                    let _ = event_state
                        .agents
                        .append_session_event(
                            event_session_id,
                            stream,
                            "output",
                            serde_json::json!({ "data": chunk.data }),
                        )
                        .await;
                }
                if let Some(structured) = event.structured {
                    let _ = event_state
                        .agents
                        .append_session_event(
                            event_session_id,
                            "protocol",
                            "structured",
                            serde_json::to_value(&structured).unwrap_or_default(),
                        )
                        .await;
                }
            }
        });
    }

    let sync_state = state.clone();
    let session_id = snap.id;
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(150)).await;
            let Ok(observed) = sync_state.runtime.observe(session_id).await else {
                break;
            };
            if observed.status != AgentSessionStatus::Running {
                let status_str = session_status_str(observed.status);
                let _ = sync_state
                    .agents
                    .update_session_state(
                        session_id,
                        status_str,
                        observed.native_session_id.as_deref(),
                        observed.exit_code,
                        observed.ended_at,
                    )
                    .await;
                let _ = sync_state
                    .agents
                    .append_session_event(
                        session_id,
                        "system",
                        "exit",
                        serde_json::json!({
                            "status": status_str,
                            "exit_code": observed.exit_code,
                        }),
                    )
                    .await;
                break;
            }
        }
    });

    Ok(Json(record))
}

#[utoipa::path(
    post,
    path = "/api/v1/agents/sessions/kill-switch",
    tag = "agents",
    responses(
        (status = 200, description = "All running sessions terminated", body = KillSwitchResponse),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn kill_switch_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<KillSwitchResponse>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    if !context.role.can_create_project() {
        return Err(ApiError::forbidden(
            "Viewers cannot trigger the kill switch",
        ));
    }

    let db_terminated = state
        .agents
        .terminate_org_running_sessions(context.organization.id)
        .await
        .map_err(ApiError::internal)?;

    for session_id in &db_terminated {
        let _ = state.runtime.terminate(*session_id).await;
    }

    Ok(Json(KillSwitchResponse {
        terminated_session_ids: db_terminated,
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/agents/sessions/{session_id}",
    tag = "agents",
    params(("session_id" = Uuid, Path, description = "Agent session identifier")),
    responses(
        (status = 200, description = "Agent session detail", body = AgentSessionDetail),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 422, description = "Session not found", body = ApiError)
    )
)]
pub async fn get_agent_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<Uuid>,
) -> Result<Json<AgentSessionDetail>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let session = state
        .agents
        .get_session(context.organization.id, session_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Agent session not found"))?;

    let events = state
        .agents
        .session_events_since(session_id, 0)
        .await
        .map_err(ApiError::internal)?;

    let mut output_history = state
        .runtime
        .read_history(session_id)
        .await
        .unwrap_or_default();

    if output_history.is_empty() && !events.is_empty() {
        output_history = events
            .iter()
            .filter(|ev| ev.kind == "output")
            .filter_map(|ev| ev.payload.get("data").and_then(|v| v.as_str()))
            .collect::<String>();
    }

    Ok(Json(AgentSessionDetail {
        session,
        output_history,
        events,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/agents/sessions/{session_id}/input",
    tag = "agents",
    params(("session_id" = Uuid, Path, description = "Agent session identifier")),
    request_body = SendSessionInputPayload,
    responses(
        (status = 204, description = "Input delivered"),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 422, description = "Session not found or not running", body = ApiError)
    )
)]
pub async fn send_session_input(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<Uuid>,
    Json(payload): Json<SendSessionInputPayload>,
) -> Result<StatusCode, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    state
        .agents
        .get_session(context.organization.id, session_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Agent session not found"))?;

    state
        .runtime
        .send_input(session_id, payload.input.as_bytes())
        .await
        .map_err(|err| ApiError::validation(err.to_string()))?;

    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    post,
    path = "/api/v1/agents/sessions/{session_id}/interrupt",
    tag = "agents",
    params(("session_id" = Uuid, Path, description = "Agent session identifier")),
    responses(
        (status = 204, description = "Session interrupted"),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 422, description = "Session not found", body = ApiError)
    )
)]
pub async fn interrupt_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    state
        .agents
        .get_session(context.organization.id, session_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Agent session not found"))?;

    state
        .runtime
        .interrupt(session_id)
        .await
        .map_err(|err| ApiError::validation(err.to_string()))?;

    let _ = state
        .agents
        .update_session_state(session_id, "interrupted", None, None, None)
        .await;

    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    delete,
    path = "/api/v1/agents/sessions/{session_id}",
    tag = "agents",
    params(("session_id" = Uuid, Path, description = "Agent session identifier")),
    responses(
        (status = 204, description = "Session terminated"),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 422, description = "Session not found", body = ApiError)
    )
)]
pub async fn terminate_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    state
        .agents
        .get_session(context.organization.id, session_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Agent session not found"))?;

    state
        .runtime
        .terminate(session_id)
        .await
        .map_err(|err| ApiError::validation(err.to_string()))?;

    let _ = state
        .agents
        .update_session_state(
            session_id,
            "terminated",
            None,
            None,
            Some(chrono::Utc::now()),
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get,
    path = "/api/v1/agents/sessions/{session_id}/stream",
    tag = "agents",
    params(("session_id" = Uuid, Path, description = "Agent session identifier")),
    responses(
        (status = 200, description = "SSE stream of agent output with Last-Event-ID replay"),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 422, description = "Session not found", body = ApiError)
    )
)]
pub async fn stream_session_output(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<Uuid>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    state
        .agents
        .get_session(context.organization.id, session_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Agent session not found"))?;

    let since = headers
        .get("last-event-id")
        .and_then(|val| val.to_str().ok())
        .and_then(|val| val.parse::<i64>().ok())
        .unwrap_or(0);

    let replay = state
        .agents
        .session_events_since(session_id, since)
        .await
        .unwrap_or_default();
    let last_replayed = replay.last().map(|ev| ev.id).unwrap_or(since);

    let replay_stream = futures::stream::iter(replay.into_iter().filter_map(|ev| {
        serde_json::to_string(&ev).ok().map(|data| {
            Ok(Event::default()
                .id(ev.id.to_string())
                .event("agent_output")
                .data(data))
        })
    }));

    let live_rx = state.runtime.stream_output(session_id).await.ok();
    let live_stream = match live_rx {
        Some(rx) => {
            let mut next_seq = last_replayed;
            futures::stream::StreamExt::boxed(BroadcastStream::new(rx).filter_map(move |item| {
                match item {
                    Ok(event) => {
                        next_seq += 1;
                        let record = AgentSessionEventRecord {
                            id: next_seq,
                            session_id: event.session_id,
                            stream: "live".into(),
                            kind: if event.structured.is_some() {
                                "structured".into()
                            } else {
                                "output".into()
                            },
                            payload: serde_json::to_value(&event).unwrap_or_default(),
                            created_at: event.timestamp,
                        };
                        serde_json::to_string(&record).ok().map(|data| {
                            Ok(Event::default()
                                .id(next_seq.to_string())
                                .event("agent_output")
                                .data(data))
                        })
                    }
                    Err(_) => None,
                }
            }))
        }
        None => futures::stream::StreamExt::boxed(futures::stream::empty()),
    };

    Ok(Sse::new(futures::stream::StreamExt::chain(
        replay_stream,
        live_stream,
    ))
    .keep_alive(KeepAlive::default()))
}

fn cap_str(cap: CapabilitySupport) -> String {
    match cap {
        CapabilitySupport::Supported => "supported".into(),
        CapabilitySupport::Unsupported => "unsupported".into(),
        CapabilitySupport::Unknown => "unknown".into(),
    }
}

fn session_status_str(status: AgentSessionStatus) -> &'static str {
    match status {
        AgentSessionStatus::Running => "running",
        AgentSessionStatus::Completed => "completed",
        AgentSessionStatus::Failed => "failed",
        AgentSessionStatus::Interrupted => "interrupted",
        AgentSessionStatus::TimedOut => "timed_out",
        AgentSessionStatus::Terminated => "terminated",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registration() -> AgentRegistration {
        AgentRegistration {
            id: Uuid::new_v4(),
            organization_id: Uuid::new_v4(),
            project_id: None,
            name: "Agent".into(),
            slug: None,
            system_prompt: String::new(),
            runtime: "opencode".into(),
            command: "opencode".into(),
            args: Vec::new(),
            env: BTreeMap::new(),
            allowed_tools: vec!["git".into()],
            disallowed_tools: Vec::new(),
            model: Some("auto".into()),
            enabled: true,
            assigned_vertical_ids: Vec::new(),
            assigned_skill_slugs: Vec::new(),
            assigned_mcp_server_ids: Vec::new(),
            assigned_plugin_ids: Vec::new(),
            preferred_cli_id: None,
            max_concurrent_runs: DEFAULT_MAX_CONCURRENT_RUNS,
            max_cost_per_run_usd: DEFAULT_MAX_COST_PER_RUN_USD,
            project_permissions: Vec::new(),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn node_agent_serializes_stored_profile_fields() {
        let project_id = Uuid::new_v4();
        let mut agent = registration();
        agent.assigned_vertical_ids = vec!["v02-backend".into(), "vert-custom".into()];
        agent.assigned_skill_slugs = vec!["skill-a".into(), "skill-b".into()];
        agent.assigned_mcp_server_ids = vec!["mcp-a".into()];
        agent.assigned_plugin_ids = vec!["plugin-a".into()];
        agent.preferred_cli_id = Some("codex".into());
        agent.max_concurrent_runs = 7;
        agent.max_cost_per_run_usd = 12.5;
        agent.project_id = Some(project_id);
        agent.project_permissions = vec!["perm-a".into()];

        let node = node_agent(&agent, &std::collections::HashMap::new());

        assert_eq!(
            node["assignedVerticalIds"],
            json!(["v02-backend", "vert-custom"])
        );
        assert_eq!(node["assignedSkillSlugs"], json!(["skill-a", "skill-b"]));
        assert_eq!(node["assignedMcpServerIds"], json!(["mcp-a"]));
        assert_eq!(node["assignedPluginIds"], json!(["plugin-a"]));
        assert_eq!(node["preferredCliId"], "codex");
        assert_eq!(node["maxConcurrentRuns"], 7);
        assert_eq!(node["maxCostPerRunUsd"].as_f64(), Some(12.5));
        assert_eq!(node["projectPermissions"], json!(["perm-a"]));
        assert_eq!(node["assignedProjectId"], project_id.to_string());
    }

    #[test]
    fn node_agent_falls_back_to_core_vertical_and_project_id() {
        let project_id = Uuid::new_v4();
        let mut agent = registration();
        agent.slug = Some("v02-backend".into());
        agent.project_id = Some(project_id);

        let node = node_agent(&agent, &std::collections::HashMap::new());

        assert_eq!(node["assignedVerticalIds"], json!(["v02-backend"]));
        assert_eq!(node["assignedSkillSlugs"], json!([]));
        assert_eq!(node["assignedMcpServerIds"], json!([]));
        assert_eq!(node["assignedPluginIds"], json!([]));
        assert_eq!(node["projectPermissions"], json!([project_id.to_string()]));
        assert!(node.get("preferredCliId").is_none());
        assert_eq!(node["maxConcurrentRuns"], 3);
        assert_eq!(node["maxCostPerRunUsd"].as_f64(), Some(10.0));
    }

    #[test]
    fn node_parsers_cap_lists_and_limits() {
        let long_item = "x".repeat(200);
        let body = json!({
            "assignedSkillSlugs": [" skill-a ", "", long_item, "skill-b"],
            "assignedVerticalIds": ["v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "v9", "v10", "v11", "v12", "v13"],
        });
        let skills = node_string_list(&body, "assignedSkillSlugs", 40);
        assert_eq!(skills.len(), 3);
        assert_eq!(skills[0], "skill-a");
        assert_eq!(skills[1].chars().count(), 120);
        assert_eq!(skills[2], "skill-b");
        assert_eq!(node_string_list(&body, "assignedVerticalIds", 12).len(), 12);

        assert_eq!(parse_max_concurrent_runs(&json!(4.9)), 4);
        assert_eq!(parse_max_concurrent_runs(&json!(99)), 10);
        assert_eq!(parse_max_concurrent_runs(&json!(0)), 3);
        assert_eq!(parse_max_cost_per_run_usd(&json!(12.5)), 12.5);
        assert_eq!(parse_max_cost_per_run_usd(&json!(999)), 500.0);
        assert_eq!(parse_max_cost_per_run_usd(&json!(-1)), 10.0);
    }
}
