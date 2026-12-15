use std::collections::BTreeMap;
use std::convert::Infallible;
use std::path::PathBuf;
use std::time::Duration;

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::sse::{Event, KeepAlive, Sse},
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
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use super::models::{
    AgentCapabilitiesDto, AgentRegistration, AgentSessionDetail, AgentSessionEventRecord,
    AgentSessionRecord, CreateAgentPayload, DiscoveredAgentDto, DiscoveryReportDto,
    DiscoverySummaryDto, InvocationPreview, InvokeAgentPayload, KillSwitchResponse,
    SendSessionInputPayload, SpawnAgentSessionPayload, UpdateAgentPayload, ORCHESTRATOR_SLUG,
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

#[utoipa::path(
    get,
    path = "/api/v1/agents",
    tag = "agents",
    params(ListAgentsParams),
    responses(
        (status = 200, description = "Agents retrieved", body = Vec<AgentRegistration>),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn list_agents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ListAgentsParams>,
) -> Result<Json<Vec<AgentRegistration>>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;

    if let Some(project_id) = params.project_id {
        guards::ensure_project_access(&state, &headers, project_id).await?;
    } else {
        // A fresh organization is created while the server is running, after the boot-time
        // backfill: its roster would stay empty and no team could be formed. The call is
        // idempotent, and the roster is what the team dialog reads.
        state
            .agents
            .ensure_vertical_agents(context.organization.id)
            .await
            .map_err(ApiError::internal)?;
    }

    let agents = state
        .agents
        .list(context.organization.id, params.project_id)
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(agents))
}

#[utoipa::path(
    post,
    path = "/api/v1/agents",
    tag = "agents",
    request_body = CreateAgentPayload,
    responses(
        (status = 200, description = "Agent registered", body = AgentRegistration),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn create_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateAgentPayload>,
) -> Result<Json<AgentRegistration>, ApiError> {
    let context = if let Some(project_id) = payload.project_id {
        guards::ensure_project_access(&state, &headers, project_id).await?
    } else {
        guards::require_auth_context(&state, &headers).await?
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
            return Ok(Json(AgentRegistration {
                system_prompt: candidate.system_prompt,
                ..existing
            }));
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

    Ok(Json(agent))
}

/// The one default agent: the composer resolves its "Main Agent" to this id, and no fallback talks
/// to a vertical behind the owner's back.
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
        (status = 200, description = "Agent retrieved", body = AgentRegistration),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Agent not found", body = ApiError)
    )
)]
pub async fn get_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(agent_id): Path<Uuid>,
) -> Result<Json<AgentRegistration>, ApiError> {
    guards::ensure_agent_access(&state, &headers, agent_id).await?;

    state
        .agents
        .get(agent_id)
        .await
        .map_err(ApiError::internal)?
        .map(Json)
        .ok_or_else(|| ApiError::validation("Agent not found"))
}

#[utoipa::path(
    patch,
    path = "/api/v1/agents/{agent_id}",
    tag = "agents",
    params(("agent_id" = Uuid, Path, description = "Agent identifier")),
    request_body = UpdateAgentPayload,
    responses(
        (status = 200, description = "Agent updated", body = AgentRegistration),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Agent not found", body = ApiError)
    )
)]
pub async fn update_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(agent_id): Path<Uuid>,
    Json(payload): Json<UpdateAgentPayload>,
) -> Result<Json<AgentRegistration>, ApiError> {
    guards::ensure_agent_access(&state, &headers, agent_id).await?;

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

    Ok(Json(agent))
}

#[utoipa::path(
    delete,
    path = "/api/v1/agents/{agent_id}",
    tag = "agents",
    params(("agent_id" = Uuid, Path, description = "Agent identifier")),
    responses(
        (status = 204, description = "Agent deleted"),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Agent not found", body = ApiError)
    )
)]
pub async fn delete_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(agent_id): Path<Uuid>,
) -> Result<axum::http::StatusCode, ApiError> {
    guards::ensure_agent_access(&state, &headers, agent_id).await?;

    let agent = state
        .agents
        .get(agent_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::validation("Agent not found"))?;

    // The default agent is the one the composer resolves to; deleting it would leave every
    // organization without a home. Disable it instead if it must not run.
    if agent.slug.as_deref() == Some(ORCHESTRATOR_SLUG) {
        return Err(ApiError::forbidden(
            "The orchestrator is the default agent and cannot be deleted",
        ));
    }

    let deleted = state
        .agents
        .delete(agent_id)
        .await
        .map_err(ApiError::internal)?;

    if deleted {
        Ok(axum::http::StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::validation("Agent not found"))
    }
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
