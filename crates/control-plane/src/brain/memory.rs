//! Human memory facade (R5.2): Node-shaped `/memory` routes over the canonical scoped
//! brain store. Scoped entries are the one store agents read in prompts, so human memory
//! lives there too; swarm memories stay worker-internal and organization entries legacy.

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    api::auth::node_error,
    audit::NewAudit,
    auth::AuthContext,
    brain::{
        defense::{self, DefenseAction, DefensePolicy},
        scoped::{
            BrainScopeTarget, HumanMemoryDraft, HumanMemoryPatch, HumanMemoryRow,
            HumanPatchOutcome, NearDuplicateSuggestion,
        },
    },
    error::ApiError,
    governance::can_access_project_id,
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/memory", get(list_memories).post(create_memory))
        .route(
            "/api/v1/memory/{memory_id}",
            axum::routing::patch(patch_memory),
        )
        .route(
            "/api/v1/memory/{memory_id}/invalidate",
            post(invalidate_memory),
        )
        .route(
            "/api/v1/memory/defense-policy",
            get(get_memory_defense_policy).put(update_memory_defense_policy),
        )
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct MemoryEntryRecord {
    pub id: Uuid,
    #[serde(rename = "type")]
    pub memory_type: String,
    pub title: String,
    pub content: String,
    pub scope: String,
    #[serde(rename = "projectId", skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    #[serde(rename = "repositoryId", skip_serializing_if = "Option::is_none")]
    pub repository_id: Option<Uuid>,
    #[serde(rename = "verticalId", skip_serializing_if = "Option::is_none")]
    pub vertical_id: Option<String>,
    pub source: String,
    pub author: String,
    pub confidence: f64,
    pub version: i32,
    pub status: String,
    #[serde(rename = "supersedesId", skip_serializing_if = "Option::is_none")]
    pub supersedes_id: Option<Uuid>,
    #[serde(rename = "supersededById", skip_serializing_if = "Option::is_none")]
    pub superseded_by_id: Option<Uuid>,
    #[serde(rename = "invalidationReason", skip_serializing_if = "Option::is_none")]
    pub invalidation_reason: Option<String>,
    #[serde(rename = "evidenceRefs")]
    pub evidence_refs: Vec<String>,
    #[serde(rename = "factType")]
    pub fact_type: String,
    #[serde(rename = "createdAt")]
    pub created_at: DateTime<Utc>,
    #[serde(rename = "updatedAt")]
    pub updated_at: DateTime<Utc>,
}

impl From<HumanMemoryRow> for MemoryEntryRecord {
    fn from(row: HumanMemoryRow) -> Self {
        let scope = if row.repository_id.is_some() {
            "repository".to_string()
        } else if row.scope != "project" && row.vertical.is_some() {
            "vertical".to_string()
        } else {
            row.scope.clone()
        };
        let status = if row.status == "archived" {
            "invalidated".to_string()
        } else if row.approved_decision {
            "approved_decision".to_string()
        } else {
            "active".to_string()
        };
        MemoryEntryRecord {
            id: row.id,
            memory_type: row
                .memory_type
                .clone()
                .unwrap_or_else(|| reverse_kind(&row.kind).to_string()),
            title: row.title,
            content: row.content,
            scope,
            project_id: row.project_id,
            repository_id: row.repository_id,
            vertical_id: row.vertical,
            source: row.source,
            author: row.author_name,
            confidence: row.confidence,
            version: row.version,
            status,
            supersedes_id: row.supersedes_id,
            superseded_by_id: row.superseded_by_id,
            invalidation_reason: row.invalidation_reason,
            evidence_refs: row.evidence_refs,
            fact_type: row.fact_type,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

/// Node memory type -> scoped kind (facade writes). Unknown types never reach here:
/// the facade defaults them to `operational_knowledge` first, mirroring Node's POST.
pub(crate) fn kind_for_type(memory_type: &str) -> &'static str {
    match memory_type {
        "architecture_decision" | "engineering_decision" => "decision",
        "lesson_learned" | "incident_postmortem" => "lesson",
        "security_guardrail" | "coding_convention" => "standard",
        "best_practice" | "architecture" => "pattern",
        "runbook_note" => "runbook",
        "user_preference" => "preference",
        "agent" => "memory",
        _ => "context",
    }
}

/// Scoped kind -> Node type, only for native rows without a stored memory_type.
pub(crate) fn reverse_kind(kind: &str) -> &'static str {
    match kind {
        "decision" => "architecture_decision",
        "lesson" => "lesson_learned",
        "standard" => "security_guardrail",
        "pattern" => "best_practice",
        "runbook" => "runbook_note",
        "preference" => "user_preference",
        "memory" => "agent",
        _ => "operational_knowledge",
    }
}

const VALID_MEMORY_TYPES: &[&str] = &[
    "organization",
    "project",
    "repository",
    "architecture",
    "architecture_decision",
    "engineering_decision",
    "best_practice",
    "lesson_learned",
    "coding_convention",
    "security_guardrail",
    "technical_debt",
    "agent",
    "run_history",
    "operational_knowledge",
    "user_preference",
    "incident_postmortem",
    "runbook_note",
    "project_fact",
];

async fn actor_name(state: &AppState, user_id: Uuid, email_fallback: &str) -> String {
    let name: Option<String> = sqlx::query_scalar("SELECT name FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten();
    match name {
        Some(name) if !name.trim().is_empty() => name,
        _ => email_fallback
            .split('@')
            .next()
            .unwrap_or("Workspace member")
            .to_string(),
    }
}

async fn auth_or_node_error(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, Response> {
    crate::api::auth::require_auth(state, headers)
        .await
        .map_err(|_| node_error(StatusCode::UNAUTHORIZED, "Authentication required"))
}

fn require_writer_node(role: crate::auth::Role, permission: &str) -> Result<(), Response> {
    if role.can_create_project() {
        Ok(())
    } else {
        Err(node_error(
            StatusCode::FORBIDDEN,
            format!("Insufficient role permissions ({permission} required)"),
        ))
    }
}

const ACCESS_DENIED: &str = "Access denied: you are not assigned to this project";

#[derive(Debug, Serialize, ToSchema)]
pub struct MemoryListResponse {
    pub entries: Vec<MemoryEntryRecord>,
}

#[derive(Debug, Deserialize)]
pub struct MemoryQuery {
    #[serde(default)]
    pub r#type: Option<String>,
    #[serde(default, rename = "projectId")]
    pub project_id: Option<String>,
    #[serde(default, rename = "verticalId")]
    pub vertical_id: Option<String>,
    #[serde(default, rename = "includeInvalidated")]
    pub include_invalidated: Option<String>,
    #[serde(default)]
    pub q: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/memory", tag = "brain",
    params(
        ("type" = Option<String>, Query, description = "Memory type filter"),
        ("projectId" = Option<String>, Query, description = "Project filter"),
        ("verticalId" = Option<String>, Query, description = "Vertical filter"),
        ("includeInvalidated" = Option<String>, Query, description = "Include invalidated entries"),
        ("q" = Option<String>, Query, description = "Text search")
    ),
    responses(
        (status = 200, description = "Memory entries", body = MemoryListResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody)
    ))]
pub async fn list_memories(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<MemoryQuery>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let project_filter = query
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let project_uuid = match project_filter {
        Some(raw) => match raw.parse::<Uuid>() {
            Ok(uuid) if can_access_project_id(&state, &context, Some(uuid)).await => Some(uuid),
            _ => return node_error(StatusCode::FORBIDDEN, ACCESS_DENIED),
        },
        None => None,
    };
    let include_invalidated = query.include_invalidated.as_deref() == Some("true");
    let rows = match state
        .scoped_brain
        .list_human_memories(context.organization.id, include_invalidated)
        .await
    {
        Ok(rows) => rows,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let type_filter = query
        .r#type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let vertical_filter = query
        .vertical_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let needle = query.q.as_deref().unwrap_or_default().trim().to_lowercase();
    let entries: Vec<MemoryEntryRecord> = rows
        .into_iter()
        .map(MemoryEntryRecord::from)
        .filter(|e| project_uuid.is_none_or(|pid| e.project_id == Some(pid)))
        .filter(|e| type_filter.is_none_or(|t| e.memory_type == t))
        .filter(|e| vertical_filter.is_none_or(|v| e.vertical_id.as_deref() == Some(v)))
        .filter(|e| {
            needle.is_empty()
                || format!("{} {} {}", e.title, e.content, e.source)
                    .to_lowercase()
                    .contains(&needle)
        })
        .collect();
    Json(MemoryListResponse { entries }).into_response()
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreateMemoryPayload {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default, rename = "type")]
    pub memory_type: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default, rename = "projectId")]
    pub project_id: Option<String>,
    #[serde(default, rename = "repositoryId")]
    pub repository_id: Option<String>,
    #[serde(default, rename = "verticalId")]
    pub vertical_id: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub confidence: Option<f64>,
    #[serde(default, rename = "evidenceRefs")]
    pub evidence_refs: Vec<serde_json::Value>,
    #[serde(default, rename = "factType")]
    pub fact_type: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct MemoryResponse {
    pub entry: MemoryEntryRecord,
    /// Existing active entry that looks like the one just written.
    #[serde(rename = "suggestedEntryId", skip_serializing_if = "Option::is_none")]
    pub suggested_entry_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<NearDuplicateSuggestion>,
}

fn s(v: &Option<String>, max: usize) -> String {
    v.as_deref()
        .unwrap_or("")
        .trim()
        .chars()
        .take(max)
        .collect()
}
fn so(v: &Option<String>, max: usize) -> Option<String> {
    let t = s(v, max);
    if t.is_empty() {
        None
    } else {
        Some(t)
    }
}
fn pu(v: &Option<String>) -> Option<Uuid> {
    so(v, 64).and_then(|t| t.parse().ok())
}

#[utoipa::path(post, path = "/api/v1/memory", tag = "brain",
    request_body = CreateMemoryPayload,
    responses(
        (status = 201, description = "Memory created", body = MemoryResponse),
        (status = 400, description = "Validation error", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody)
    ))]
pub async fn create_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateMemoryPayload>,
) -> Response {
    let ctx = match auth_or_node_error(&state, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    if let Err(r) = require_writer_node(ctx.role, "docs:write") {
        return r;
    }
    let title = s(&body.title, 180);
    let content = s(&body.content, 8000);
    if title.chars().count() < 3 || content.chars().count() < 5 {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Memory title (>=3 chars) and content (>=5 chars) are required",
        );
    }
    let project_id = pu(&body.project_id);
    let raw_project = so(&body.project_id, 64);
    if raw_project.is_some()
        && (project_id.is_none() || !can_access_project_id(&state, &ctx, project_id).await)
    {
        return node_error(StatusCode::FORBIDDEN, ACCESS_DENIED);
    }
    let memory_type = so(&body.memory_type, 64)
        .filter(|t| VALID_MEMORY_TYPES.contains(&t.as_str()))
        .unwrap_or_else(|| "operational_knowledge".to_string());
    let org = ctx.organization.id;
    let target = match project_id {
        Some(pid) => BrainScopeTarget {
            scope: "project".into(),
            owner_user_id: None,
            team_id: None,
            project_id: Some(pid),
            agent_id: None,
        },
        None => BrainScopeTarget {
            scope: "organization".into(),
            owner_user_id: None,
            team_id: None,
            project_id: None,
            agent_id: None,
        },
    };
    let repository_id = if project_id.is_some() {
        pu(&body.repository_id)
    } else {
        None
    };
    let confidence = body
        .confidence
        .filter(|c| c.is_finite())
        .map(|c| c.clamp(0.0, 1.0))
        .unwrap_or(0.9);
    let source = so(&body.source, 160).unwrap_or_else(|| format!("manual:{}", ctx.user.email));
    let evidence_refs: Vec<String> = body
        .evidence_refs
        .iter()
        .filter_map(|v| v.as_str())
        .map(|t| t.trim().chars().take(200).collect::<String>())
        .filter(|t| !t.is_empty())
        .take(20)
        .collect();
    let author_name = actor_name(&state, ctx.user.id, &ctx.user.email).await;
    let draft = HumanMemoryDraft {
        kind: kind_for_type(&memory_type).to_string(),
        memory_type: memory_type.clone(),
        title,
        content,
        repository_id,
        vertical: so(&body.vertical_id, 64),
        source,
        author_name,
        confidence,
        evidence_refs,
        approved_decision: body.status.as_deref() == Some("approved_decision"),
        fact_type: match body.fact_type.as_deref() {
            Some("experience") => "experience".to_string(),
            _ => "world".to_string(),
        },
        actor_id: ctx.user.id,
    };
    match state
        .scoped_brain
        .create_human_memory_with_suggestion(org, &target, draft)
        .await
    {
        Ok((row, suggestion)) => {
            if let Err(error) =
                crate::brain::memory_layers::retain_entry(&state.db, org, row.id).await
            {
                return ApiError::internal(error).into_response();
            }
            let suggested_entry_id = suggestion.as_ref().map(|item| item.id);
            (
                StatusCode::CREATED,
                Json(MemoryResponse {
                    entry: MemoryEntryRecord::from(row),
                    suggested_entry_id,
                    suggestion,
                }),
            )
                .into_response()
        }
        Err(e) => ApiError::from_brain_error(e).into_response(),
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchMemoryPayload {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub confidence: Option<f64>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub supersede: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SupersededMemoryResponse {
    pub entry: MemoryEntryRecord,
    #[serde(rename = "supersededEntry")]
    pub superseded_entry: MemoryEntryRecord,
}

async fn load_accessible(
    state: &AppState,
    ctx: &AuthContext,
    id: Uuid,
) -> Result<HumanMemoryRow, Response> {
    let row = state
        .scoped_brain
        .get_human_memory(ctx.organization.id, id)
        .await
        .map_err(|e| ApiError::internal(e).into_response())?;
    let row = row.ok_or_else(|| node_error(StatusCode::NOT_FOUND, "Memory entry not found"))?;
    if !can_access_project_id(state, ctx, row.project_id).await {
        return Err(node_error(StatusCode::FORBIDDEN, ACCESS_DENIED));
    }
    Ok(row)
}

#[utoipa::path(patch, path = "/api/v1/memory/{memory_id}", tag = "brain",
    params(("memory_id" = Uuid, Path, description = "Memory identifier")),
    request_body = PatchMemoryPayload,
    responses(
        (status = 200, description = "Memory updated", body = MemoryResponse),
        (status = 201, description = "Approved decision superseded", body = SupersededMemoryResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Not found", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "Approved decision is immutable", body = crate::api::auth::NodeErrorBody)
    ))]
pub async fn patch_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(memory_id): Path<Uuid>,
    Json(body): Json<PatchMemoryPayload>,
) -> Response {
    let ctx = match auth_or_node_error(&state, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    if let Err(r) = require_writer_node(ctx.role, "docs:write") {
        return r;
    }
    if let Err(r) = load_accessible(&state, &ctx, memory_id).await {
        return r;
    }
    let patch = HumanMemoryPatch {
        title: so(&body.title, 180),
        content: so(&body.content, 8000),
        status_wire: body.status.clone(),
        confidence: body.confidence.filter(|c| c.is_finite()),
        source: so(&body.source, 160),
    };
    let name = actor_name(&state, ctx.user.id, &ctx.user.email).await;
    let outcome = state
        .scoped_brain
        .patch_human_memory(
            ctx.organization.id,
            memory_id,
            patch,
            ctx.user.id,
            &name,
            &ctx.user.email,
            body.supersede,
        )
        .await;
    match outcome {
        Ok(HumanPatchOutcome::Updated(row)) => {
            if let Err(error) =
                crate::brain::memory_layers::retain_entry(&state.db, ctx.organization.id, row.id)
                    .await
            {
                return ApiError::internal(error).into_response();
            }
            Json(MemoryResponse {
                entry: MemoryEntryRecord::from(row),
                suggested_entry_id: None,
                suggestion: None,
            })
            .into_response()
        }
        Ok(HumanPatchOutcome::Superseded { fresh, old }) => {
            if let Err(error) = crate::brain::memory_layers::retain_entry(
                &state.db,
                ctx.organization.id,
                fresh.id,
            )
            .await
            {
                return ApiError::internal(error).into_response();
            }
            (
                StatusCode::CREATED,
                Json(SupersededMemoryResponse {
                    entry: MemoryEntryRecord::from(fresh),
                    superseded_entry: MemoryEntryRecord::from(old),
                }),
            )
                .into_response()
        }
        Ok(HumanPatchOutcome::ApprovedImmutable) => node_error(
            StatusCode::CONFLICT,
            "Approved engineering decisions cannot be silently overwritten. Pass supersede: true to create a new versioned entry.",
        ),
        Ok(HumanPatchOutcome::NotFound) => {
            node_error(StatusCode::NOT_FOUND, "Memory entry not found")
        }
        Err(e) => ApiError::from_brain_error(e).into_response(),
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct InvalidateMemoryPayload {
    #[serde(default)]
    pub reason: Option<String>,
}

#[utoipa::path(post, path = "/api/v1/memory/{memory_id}/invalidate", tag = "brain",
    params(("memory_id" = Uuid, Path, description = "Memory identifier")),
    request_body = InvalidateMemoryPayload,
    responses(
        (status = 200, description = "Memory invalidated", body = MemoryResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Not found", body = crate::api::auth::NodeErrorBody)
    ))]
pub async fn invalidate_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(memory_id): Path<Uuid>,
    Json(body): Json<InvalidateMemoryPayload>,
) -> Response {
    let ctx = match auth_or_node_error(&state, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    if let Err(r) = require_writer_node(ctx.role, "docs:write") {
        return r;
    }
    if let Err(r) = load_accessible(&state, &ctx, memory_id).await {
        return r;
    }
    let reason =
        so(&body.reason, 300).unwrap_or_else(|| format!("Marked obsolete by {}", ctx.user.email));
    match state
        .scoped_brain
        .invalidate_human_memory(ctx.organization.id, memory_id, &reason, ctx.user.id)
        .await
    {
        Ok(Some(row)) => {
            if let Err(error) = crate::brain::memory_layers::consolidate_organization(
                &state.db,
                ctx.organization.id,
            )
            .await
            {
                return ApiError::internal(error).into_response();
            }
            Json(MemoryResponse {
                entry: MemoryEntryRecord::from(row),
                suggested_entry_id: None,
                suggestion: None,
            })
            .into_response()
        }
        Ok(None) => node_error(StatusCode::NOT_FOUND, "Memory entry not found"),
        Err(e) => ApiError::from_brain_error(e).into_response(),
    }
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct MemoryDefensePolicyRecord {
    #[serde(rename = "organizationId")]
    pub organization_id: Uuid,
    pub enabled: bool,
    pub action: String,
    #[serde(rename = "excludedLabels")]
    pub excluded_labels: Vec<String>,
    #[serde(rename = "updatedBy", skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<Uuid>,
    #[serde(rename = "updatedAt", skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct UpdateMemoryDefensePolicyPayload {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default, rename = "excludedLabels")]
    pub excluded_labels: Option<Vec<String>>,
}

async fn load_policy_record(
    state: &AppState,
    organization_id: Uuid,
) -> anyhow::Result<MemoryDefensePolicyRecord> {
    let row = sqlx::query(
        "SELECT enabled, action, excluded_labels, updated_by, updated_at \
         FROM memory_defense_policies WHERE organization_id = $1",
    )
    .bind(organization_id)
    .fetch_optional(&state.db)
    .await?;
    match row {
        Some(row) => {
            use sqlx::Row;
            Ok(MemoryDefensePolicyRecord {
                organization_id,
                enabled: row.try_get("enabled")?,
                action: row.try_get("action")?,
                excluded_labels: row.try_get("excluded_labels")?,
                updated_by: row.try_get("updated_by")?,
                updated_at: Some(row.try_get("updated_at")?),
            })
        }
        None => {
            let policy = DefensePolicy::default();
            Ok(MemoryDefensePolicyRecord {
                organization_id,
                enabled: policy.enabled,
                action: policy.action.as_str().to_string(),
                excluded_labels: policy.excluded_labels,
                updated_by: None,
                updated_at: None,
            })
        }
    }
}

#[utoipa::path(get, path = "/api/v1/memory/defense-policy", tag = "brain",
    responses(
        (status = 200, description = "Effective memory defense policy for this organization", body = MemoryDefensePolicyRecord),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody)
    ))]
pub async fn get_memory_defense_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    match load_policy_record(&state, context.organization.id).await {
        Ok(record) => Json(record).into_response(),
        Err(error) => ApiError::internal(error).into_response(),
    }
}

#[utoipa::path(put, path = "/api/v1/memory/defense-policy", tag = "brain",
    request_body = UpdateMemoryDefensePolicyPayload,
    responses(
        (status = 200, description = "Memory defense policy updated", body = MemoryDefensePolicyRecord),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 422, description = "Validation error", body = crate::api::auth::NodeErrorBody)
    ))]
pub async fn update_memory_defense_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UpdateMemoryDefensePolicyPayload>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    if !context.role.can_manage_members() {
        return node_error(
            StatusCode::FORBIDDEN,
            "Insufficient role permissions (governance:write required)",
        );
    }
    let current = match load_policy_record(&state, context.organization.id).await {
        Ok(record) => record,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let enabled = body.enabled.unwrap_or(current.enabled);
    let action = match body.action.as_deref() {
        Some(raw) => match DefenseAction::parse(raw) {
            Some(action) => action,
            None => {
                return node_error(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "Memory defense action must be redact or block",
                )
            }
        },
        None => DefenseAction::parse(&current.action).unwrap_or_default(),
    };
    let excluded_labels = match body.excluded_labels {
        Some(labels) => match defense::validate_excluded_labels(&labels) {
            Ok(labels) => labels,
            Err(message) => return node_error(StatusCode::UNPROCESSABLE_ENTITY, message),
        },
        None => current.excluded_labels.clone(),
    };
    let row = sqlx::query(
        "INSERT INTO memory_defense_policies \
         (organization_id, enabled, action, excluded_labels, updated_by, updated_at) \
         VALUES ($1, $2, $3, $4, $5, now()) \
         ON CONFLICT (organization_id) DO UPDATE SET \
           enabled = EXCLUDED.enabled, action = EXCLUDED.action, \
           excluded_labels = EXCLUDED.excluded_labels, \
           updated_by = EXCLUDED.updated_by, updated_at = now() \
         RETURNING enabled, action, excluded_labels, updated_by, updated_at",
    )
    .bind(context.organization.id)
    .bind(enabled)
    .bind(action.as_str())
    .bind(&excluded_labels)
    .bind(context.user.id)
    .fetch_one(&state.db)
    .await;
    let row = match row {
        Ok(row) => row,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let policy = DefensePolicy {
        enabled,
        action,
        excluded_labels: excluded_labels.clone(),
    };
    let details = serde_json::json!({
        "enabled": enabled,
        "action": action.as_str(),
        "excludedLabels": excluded_labels,
        "policyFingerprint": defense::policy_fingerprint(&policy),
    })
    .to_string();
    crate::audit::audit_best_effort(
        &state.db,
        context.organization.id,
        NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "memory_defense.policy_updated".to_string(),
            resource_type: "memory_defense_policy".to_string(),
            resource_id: Some(context.organization.id.to_string()),
            outcome: "success",
            details,
        },
    )
    .await;
    use sqlx::Row;
    let response = MemoryDefensePolicyRecord {
        organization_id: context.organization.id,
        enabled: row.try_get("enabled").unwrap_or(enabled),
        action: row
            .try_get::<String, _>("action")
            .unwrap_or_else(|_| action.as_str().to_string()),
        excluded_labels: row.try_get("excluded_labels").unwrap_or(excluded_labels),
        updated_by: row.try_get("updated_by").ok(),
        updated_at: row.try_get("updated_at").ok(),
    };
    Json(response).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn type_maps_round_trip_common_kinds() {
        assert_eq!(kind_for_type("engineering_decision"), "decision");
        assert_eq!(kind_for_type("lesson_learned"), "lesson");
        assert_eq!(kind_for_type("security_guardrail"), "standard");
        assert_eq!(kind_for_type("operational_knowledge"), "context");
        assert_eq!(reverse_kind("decision"), "architecture_decision");
        assert_eq!(reverse_kind("context"), "operational_knowledge");
    }
}
