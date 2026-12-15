//! Governor decisions (R7): the policy engine port, decision register with
//! authorize/challenge flows, capability tool policy, and the summary panel.
//! Skills lifecycle, continuous scan and benchmarks are the follow-up slice.

use std::collections::HashSet;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    api::auth::node_error, audit::NewAudit, auth::AuthContext,
    brain::governor_seeds::CAPABILITY_SEEDS, error::ApiError, governance::can_access_project_id,
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/governor/summary", get(governor_summary))
        .route("/api/v1/governor/decisions", post(create_decision))
        .route(
            "/api/v1/governor/decisions/{decision_id}/authorize",
            post(authorize_decision),
        )
        .route(
            "/api/v1/governor/decisions/{decision_id}/challenge",
            post(challenge_decision),
        )
        .route(
            "/api/v1/governor/decisions/{decision_id}/challenges/{challenge_id}/resolve",
            post(resolve_challenge),
        )
        .route(
            "/api/v1/governor/capabilities/{capability_id}/tools/{tool_name}",
            axum::routing::patch(patch_capability_tool),
        )
}

const ACCESS_DENIED: &str = "Access denied: you are not assigned to this project";
const VALID_RESPONSIBILITIES: &[&str] = &["COMMAND", "REASON", "DELEGATE", "GOVERN", "IMPROVE"];
const VALID_RISKS: &[&str] = &["low", "medium", "high", "critical"];
const VALID_PRIORITIES: &[&str] = &["critical", "high", "medium", "low"];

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

fn require_governance(role: crate::auth::Role, permission: &str) -> Result<(), Response> {
    if role.can_manage_members() {
        Ok(())
    } else {
        Err(node_error(
            StatusCode::FORBIDDEN,
            format!("Insufficient role permissions ({permission} required)"),
        ))
    }
}

fn s(value: &Value, key: &str, max_chars: usize) -> String {
    match value.get(key).and_then(Value::as_str) {
        Some(text) => text.trim().chars().take(max_chars).collect(),
        None => String::new(),
    }
}

fn str_arr(value: Option<&Value>, max_items: usize, max_len: usize) -> Vec<String> {
    match value.and_then(Value::as_array) {
        Some(items) => items
            .iter()
            .filter_map(Value::as_str)
            .map(|text| text.trim().chars().take(max_len).collect::<String>())
            .filter(|text| !text.is_empty())
            .take(max_items)
            .collect(),
        None => Vec::new(),
    }
}

#[derive(Debug, Clone)]
pub struct PolicyInput {
    pub actor_type: String,
    pub responsibility: String,
    pub risk_level: String,
    pub action_type: String,
    pub destructive: bool,
    pub budget_limit_usd: f64,
    pub requested_tools: Vec<String>,
    pub requested_skill_slugs: Vec<String>,
    pub project_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PolicyEvaluation {
    pub verdict: String,
    #[serde(rename = "matchedRules")]
    pub matched_rules: Vec<String>,
    pub reasons: Vec<String>,
    #[serde(rename = "requiresHumanApproval")]
    pub requires_human_approval: bool,
    #[serde(rename = "selfApprovalBlocked")]
    pub self_approval_blocked: bool,
    #[serde(rename = "opaInput")]
    pub opa_input: Value,
    #[serde(rename = "evaluatedAt")]
    pub evaluated_at: DateTime<Utc>,
}

struct SkillTrust {
    slug: String,
    trust_status: String,
    injection_safe: bool,
    allowed_tools: Vec<String>,
}

struct BudgetInfo {
    scope: String,
    scope_id: Option<String>,
    scope_name: String,
    spent_usd: f64,
    monthly_limit_usd: f64,
    alert_threshold_pct: f64,
}

fn evaluate_policy(
    input: &PolicyInput,
    policies: &[(String, String)], // (name, enforcement) — only enforcement matters here
    budgets: &[BudgetInfo],
    capabilities: &[CapabilityRecord],
    skills: &[SkillTrust],
) -> PolicyEvaluation {
    let mut matched_rules: Vec<String> = Vec::new();
    let mut reasons: Vec<String> = Vec::new();
    let mut verdict = "allow".to_string();
    let mut requires_human_approval = false;
    let escalate = |next: &str, verdict: &mut String, requires: &mut bool| {
        if next == "deny" {
            *verdict = "deny".to_string();
        } else if next == "require_approval" && verdict != "deny" {
            *verdict = "require_approval".to_string();
            *requires = true;
        }
    };

    if input.destructive && (input.actor_type == "model" || input.actor_type == "agent") {
        matched_rules.push("OPA-AUTCIR-001:model_no_direct_destructive_authority".to_string());
        reasons.push("Models/agents cannot execute destructive operations directly; requires sandbox isolation and explicit human authorization.".to_string());
        escalate(
            "require_approval",
            &mut verdict,
            &mut requires_human_approval,
        );
    } else if input.destructive {
        matched_rules.push("OPA-AUTCIR-002:destructive_requires_human_gate".to_string());
        reasons.push(
            "Destructive action requires explicit human approval and rollback evidence."
                .to_string(),
        );
        escalate(
            "require_approval",
            &mut verdict,
            &mut requires_human_approval,
        );
    }

    for slug in &input.requested_skill_slugs {
        match skills.iter().find(|skill| &skill.slug == slug) {
            None => {
                matched_rules.push("OPA-AUTCIR-003:unknown_skill_blocked".to_string());
                reasons.push(format!(
                    "Skill \"{slug}\" is not registered in the AutCir Skills Catalog."
                ));
                escalate("deny", &mut verdict, &mut requires_human_approval);
            }
            Some(skill) if skill.trust_status == "quarantined" || !skill.injection_safe => {
                matched_rules.push("OPA-AUTCIR-004:quarantined_skill_blocked".to_string());
                reasons.push(format!(
                    "Skill \"{slug}\" is quarantined or failed prompt-injection inspection."
                ));
                escalate("deny", &mut verdict, &mut requires_human_approval);
            }
            Some(skill) if skill.trust_status != "approved" => {
                matched_rules.push("OPA-AUTCIR-005:unapproved_skill_gate".to_string());
                reasons.push(format!(
                    "Skill \"{slug}\" is \"{}\" and must be approved before execution.",
                    skill.trust_status
                ));
                escalate(
                    "require_approval",
                    &mut verdict,
                    &mut requires_human_approval,
                );
            }
            _ => {}
        }
    }

    for tool_name in &input.requested_tools {
        let found = capabilities.iter().find_map(|cap| {
            cap.tools
                .iter()
                .find(|tool| &tool.name == tool_name)
                .map(|tool| (cap, tool))
        });
        let Some((cap, tool)) = found else {
            let in_approved_skill = skills.iter().any(|skill| {
                skill.trust_status == "approved" && skill.allowed_tools.contains(tool_name)
            });
            if !in_approved_skill {
                matched_rules.push("OPA-AUTCIR-006:unregistered_tool_denied".to_string());
                reasons.push(format!(
                    "Tool \"{tool_name}\" is not registered in the AutCir Capability Registry."
                ));
                escalate("deny", &mut verdict, &mut requires_human_approval);
            }
            continue;
        };
        if cap.status == "quarantined" {
            matched_rules.push("OPA-AUTCIR-007:quarantined_provider_denied".to_string());
            reasons.push(format!(
                "Provider \"{}\" is quarantined and blocked by policy.",
                cap.provider_name
            ));
            escalate("deny", &mut verdict, &mut requires_human_approval);
        }
        if !tool.allowed_by_policy || !tool.description_safe {
            matched_rules.push("OPA-AUTCIR-008:tool_policy_denied".to_string());
            reasons.push(format!(
                "Tool \"{tool_name}\" ({}) is explicitly denied by Policy Engine.",
                tool.side_effects
            ));
            escalate("deny", &mut verdict, &mut requires_human_approval);
        }
        if let Some(project_id) = input.project_id {
            let allowed = cap.allowed_projects.iter().any(|allowed| allowed == "*")
                || cap
                    .allowed_projects
                    .iter()
                    .any(|allowed| allowed.parse::<Uuid>().ok() == Some(project_id));
            if !allowed {
                matched_rules.push("OPA-AUTCIR-009:tool_project_scope_denied".to_string());
                reasons.push(format!(
                    "Provider \"{}\" is not allowlisted for project {}.",
                    cap.provider_name, project_id
                ));
                escalate("deny", &mut verdict, &mut requires_human_approval);
            }
        }
        if tool.requires_approval
            || tool.side_effects == "destructive"
            || tool.side_effects == "write_infra"
        {
            matched_rules.push("OPA-AUTCIR-010:privileged_tool_requires_approval".to_string());
            reasons.push(format!(
                "Tool \"{tool_name}\" ({}, risk={}) requires human approval.",
                tool.side_effects, tool.risk_level
            ));
            escalate(
                "require_approval",
                &mut verdict,
                &mut requires_human_approval,
            );
        }
    }

    let has_approval_policy = policies
        .iter()
        .any(|(_, enforcement)| enforcement == "enforce");
    if input.risk_level == "high" || input.risk_level == "critical" {
        matched_rules.push("OPA-AUTCIR-011:high_risk_human_gate".to_string());
        reasons.push(format!(
            "Risk level \"{}\" requires explicit human approval before execution.",
            input.risk_level
        ));
        escalate(
            "require_approval",
            &mut verdict,
            &mut requires_human_approval,
        );
    } else if has_approval_policy
        && input.responsibility == "COMMAND"
        && input.actor_type == "model"
    {
        matched_rules.push("OPA-AUTCIR-012:model_command_supervision".to_string());
        reasons.push(
            "Model-proposed COMMAND decision requires Governor / human authorization.".to_string(),
        );
        escalate(
            "require_approval",
            &mut verdict,
            &mut requires_human_approval,
        );
    }

    for budget in budgets {
        let scope_matches = budget.scope == "organization"
            || (budget.scope == "project"
                && budget
                    .scope_id
                    .as_deref()
                    .and_then(|raw| raw.parse::<Uuid>().ok())
                    == input.project_id);
        if !scope_matches {
            continue;
        }
        let projected = budget.spent_usd + input.budget_limit_usd.max(0.0);
        if projected > budget.monthly_limit_usd {
            matched_rules.push("OPA-AUTCIR-013:budget_hard_stop_denied".to_string());
            reasons.push(format!(
                "Projected spend (${:.2}) exceeds monthly budget \"{}\" (${:.2}).",
                projected, budget.scope_name, budget.monthly_limit_usd
            ));
            escalate("deny", &mut verdict, &mut requires_human_approval);
        } else if projected > budget.monthly_limit_usd * (budget.alert_threshold_pct / 100.0) {
            matched_rules.push("OPA-AUTCIR-014:budget_threshold_approval".to_string());
            reasons.push(format!(
                "Projected spend (${:.2}) crosses {}% threshold of \"{}\".",
                projected,
                trim_number(budget.alert_threshold_pct),
                budget.scope_name
            ));
            escalate(
                "require_approval",
                &mut verdict,
                &mut requires_human_approval,
            );
        }
    }

    if matched_rules.is_empty() {
        matched_rules.push("OPA-AUTCIR-000:compliant_default_allow".to_string());
        reasons.push(
            "Proposal satisfies all active policy, budget, skill-trust, and tool-scope rules."
                .to_string(),
        );
    }

    PolicyEvaluation {
        verdict,
        matched_rules,
        reasons,
        requires_human_approval,
        self_approval_blocked: true,
        opa_input: json!({
            "actorType": input.actor_type,
            "responsibility": input.responsibility,
            "riskLevel": input.risk_level,
            "actionType": input.action_type,
            "destructive": input.destructive,
            "budgetLimitUsd": input.budget_limit_usd,
            "requestedTools": input.requested_tools,
            "projectId": input.project_id,
        }),
        evaluated_at: Utc::now(),
    }
}

fn trim_number(value: f64) -> String {
    if value.fract() == 0.0 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CapabilityToolRecord {
    pub name: String,
    pub capability: String,
    pub scope: String,
    #[serde(rename = "sideEffects")]
    pub side_effects: String,
    #[serde(rename = "riskLevel")]
    pub risk_level: String,
    #[serde(rename = "requiresApproval")]
    pub requires_approval: bool,
    #[serde(rename = "allowedByPolicy")]
    pub allowed_by_policy: bool,
    #[serde(rename = "descriptionSafe")]
    pub description_safe: bool,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct CapabilityRecord {
    pub id: String,
    #[serde(rename = "providerName")]
    pub provider_name: String,
    pub protocol: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(rename = "endpointUrl", skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "allowedProjects")]
    pub allowed_projects: Vec<String>,
    #[serde(rename = "linkedSkillSlugs", skip_serializing_if = "Vec::is_empty")]
    pub linked_skill_slugs: Vec<String>,
    pub tools: Vec<CapabilityToolRecord>,
    #[serde(rename = "updatedAt")]
    pub updated_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow)]
struct CapabilityRow {
    id: String,
    provider_name: String,
    protocol: String,
    priority: Option<String>,
    version: Option<String>,
    endpoint_url: Option<String>,
    status: String,
    description: Option<String>,
    allowed_projects: Vec<String>,
    linked_skill_slugs: Vec<String>,
    tools: Value,
    updated_at: DateTime<Utc>,
}

const CAPABILITY_COLUMNS: &str = "id, provider_name, protocol, priority, version, endpoint_url, \
    status, description, allowed_projects, linked_skill_slugs, tools, updated_at";

impl From<CapabilityRow> for CapabilityRecord {
    fn from(row: CapabilityRow) -> Self {
        CapabilityRecord {
            id: row.id,
            provider_name: row.provider_name,
            protocol: row.protocol,
            priority: row.priority,
            version: row.version,
            endpoint_url: row.endpoint_url,
            status: row.status,
            description: row.description,
            allowed_projects: row.allowed_projects,
            linked_skill_slugs: row.linked_skill_slugs,
            tools: serde_json::from_value(row.tools).unwrap_or_default(),
            updated_at: row.updated_at,
        }
    }
}

async fn seed_capabilities_if_empty(state: &AppState, organization_id: Uuid) -> anyhow::Result<()> {
    let count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM capability_providers WHERE organization_id = $1")
            .bind(organization_id)
            .fetch_one(&state.db)
            .await?;
    if count > 0 {
        return Ok(());
    }
    let mut tx = state.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("capabilities:{organization_id}"))
        .execute(&mut *tx)
        .await?;
    for seed in CAPABILITY_SEEDS {
        let tools: Vec<Value> = seed
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "capability": tool.capability,
                    "scope": tool.scope,
                    "sideEffects": tool.side_effects,
                    "riskLevel": tool.risk_level,
                    "requiresApproval": tool.requires_approval,
                    "allowedByPolicy": tool.allowed_by_policy,
                    "descriptionSafe": tool.description_safe,
                })
            })
            .collect();
        sqlx::query(
            "INSERT INTO capability_providers \
                (organization_id, id, provider_name, protocol, priority, version, endpoint_url, \
                 status, description, allowed_projects, linked_skill_slugs, tools) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) \
             ON CONFLICT (organization_id, id) DO NOTHING",
        )
        .bind(organization_id)
        .bind(seed.id)
        .bind(seed.provider_name)
        .bind(seed.protocol)
        .bind(seed.priority)
        .bind(seed.version)
        .bind(seed.endpoint_url)
        .bind(seed.status)
        .bind(seed.description)
        .bind(seed.allowed_projects)
        .bind(seed.linked_skill_slugs)
        .bind(json!(tools))
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

async fn load_capabilities(state: &AppState, organization_id: Uuid) -> Vec<CapabilityRecord> {
    if let Err(error) = seed_capabilities_if_empty(state, organization_id).await {
        tracing::warn!(%error, "failed to seed capabilities");
    }
    sqlx::query_as::<_, CapabilityRow>(&format!(
        "SELECT {CAPABILITY_COLUMNS} FROM capability_providers \
         WHERE organization_id = $1 ORDER BY id ASC"
    ))
    .bind(organization_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default()
    .into_iter()
    .map(CapabilityRecord::from)
    .collect()
}

async fn load_policy_context(
    state: &AppState,
    organization_id: Uuid,
) -> (
    Vec<(String, String)>,
    Vec<BudgetInfo>,
    Vec<CapabilityRecord>,
    Vec<SkillTrust>,
) {
    let policies: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT name, description, enforcement FROM governance_policies WHERE organization_id = $1",
    )
    .bind(organization_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let policy_pairs: Vec<(String, String)> = policies
        .into_iter()
        .map(|(name, _, enforcement)| (name, enforcement))
        .collect();
    let budgets: Vec<BudgetInfo> = sqlx::query_as::<_, (String, Option<String>, String, i64, i64, f64)>(
        "SELECT scope, scope_id, scope_name, spent_cents, monthly_limit_cents, alert_threshold_pct \
         FROM budget_limits WHERE organization_id = $1",
    )
    .bind(organization_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default()
    .into_iter()
    .map(|(scope, scope_id, scope_name, spent_cents, monthly_limit_cents, alert_threshold_pct)| BudgetInfo {
        scope,
        scope_id,
        scope_name,
        spent_usd: spent_cents as f64 / 100.0,
        monthly_limit_usd: monthly_limit_cents as f64 / 100.0,
        alert_threshold_pct,
    })
    .collect();
    let capabilities = load_capabilities(state, organization_id).await;
    // Rust skills registry rows: review_status is the trust signal available today;
    // the injection scan that Node carried per skill lands with the skills lifecycle.
    let skills: Vec<SkillTrust> = sqlx::query_as::<_, (String, String)>(
        "SELECT slug, review_status FROM skills_registry WHERE organization_id = $1",
    )
    .bind(organization_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default()
    .into_iter()
    .map(|(slug, review_status)| SkillTrust {
        slug,
        trust_status: match review_status.as_str() {
            "reviewed" => "approved".to_string(),
            "rejected" => "quarantined".to_string(),
            _ => "under_review".to_string(),
        },
        injection_safe: true,
        allowed_tools: Vec::new(),
    })
    .collect();
    (policy_pairs, budgets, capabilities, skills)
}

async fn accessible_ids(state: &AppState, context: &AuthContext) -> (bool, HashSet<Uuid>) {
    let privileged = matches!(
        context.role,
        crate::auth::Role::Owner | crate::auth::Role::Admin
    );
    if privileged {
        return (true, HashSet::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM projects WHERE organization_id = $1 AND (owner_id = $2 \
         OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = projects.id AND pm.user_id = $2))",
    )
    .bind(context.organization.id)
    .bind(context.user.id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    (false, rows.into_iter().collect())
}

fn can_see_project(privileged: bool, accessible: &HashSet<Uuid>, project_id: Option<Uuid>) -> bool {
    privileged
        || project_id.is_none()
        || project_id
            .map(|id| accessible.contains(&id))
            .unwrap_or(false)
}

#[derive(Debug, Serialize, ToSchema)]
pub struct GovernorMetrics {
    #[serde(rename = "totalDecisions")]
    pub total_decisions: usize,
    #[serde(rename = "awaitingApproval")]
    pub awaiting_approval: usize,
    #[serde(rename = "challengedDecisions")]
    pub challenged_decisions: usize,
    #[serde(rename = "approvedSkills")]
    pub approved_skills: usize,
    #[serde(rename = "quarantinedSkills")]
    pub quarantined_skills: usize,
    #[serde(rename = "connectedCapabilities")]
    pub connected_capabilities: usize,
    #[serde(rename = "totalCapabilities")]
    pub total_capabilities: usize,
    #[serde(rename = "totalTraces")]
    pub total_traces: usize,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct GovernorSummaryResponse {
    pub decisions: Vec<Value>,
    pub skills: Vec<Value>,
    pub capabilities: Vec<CapabilityRecord>,
    #[serde(rename = "modelRoutes")]
    pub model_routes: Vec<Value>,
    #[serde(rename = "continuousReports")]
    pub continuous_reports: Vec<Value>,
    #[serde(rename = "benchmarkRuns")]
    pub benchmark_runs: Vec<Value>,
    #[serde(rename = "telemetrySpans")]
    pub telemetry_spans: Vec<Value>,
    pub metrics: GovernorMetrics,
}

#[utoipa::path(
    get,
    path = "/api/v1/governor/summary",
    tag = "brain",
    responses(
        (status = 200, description = "Governor summary", body = GovernorSummaryResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn governor_summary(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    let org = context.organization.id;
    let (privileged, accessible) = accessible_ids(&state, &context).await;
    let decision_rows: Vec<(Value, Option<Uuid>)> = sqlx::query_as(
        "SELECT document, project_id FROM governance_decisions \
         WHERE organization_id = $1 ORDER BY created_at DESC",
    )
    .bind(org)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let decisions: Vec<Value> = decision_rows
        .into_iter()
        .filter(|(_, project_id)| can_see_project(privileged, &accessible, *project_id))
        .map(|(document, _)| document)
        .collect();
    let capabilities = load_capabilities(&state, org).await;
    let _ = crate::brain::model_routes::seed_defaults_if_empty(&state, org).await;
    let model_routes: Vec<Value> = sqlx::query_as::<_, (Value,)>(
        "SELECT TO_JSONB(m.*) FROM model_routes m WHERE m.organization_id = $1 ORDER BY m.seq ASC",
    )
    .bind(org)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default()
    .into_iter()
    .map(|(document,)| document)
    .collect();
    let skills: Vec<Value> = sqlx::query_as::<_, (Value,)>(
        "SELECT TO_JSONB(s.*) FROM skills_registry s WHERE s.organization_id = $1 ORDER BY s.created_at DESC",
    )
    .bind(org)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default()
    .into_iter()
    .map(|(document,)| document)
    .collect();
    let approved_skills = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM skills_registry WHERE organization_id = $1 AND review_status = 'reviewed'",
    )
    .bind(org)
    .fetch_one(&state.db)
    .await
    .unwrap_or(0);
    let metrics = GovernorMetrics {
        total_decisions: decisions.len(),
        awaiting_approval: decisions
            .iter()
            .filter(|d| d.get("status").and_then(Value::as_str) == Some("awaiting_approval"))
            .count(),
        challenged_decisions: decisions
            .iter()
            .filter(|d| d.get("status").and_then(Value::as_str) == Some("challenged"))
            .count(),
        approved_skills: approved_skills as usize,
        quarantined_skills: 0,
        connected_capabilities: capabilities
            .iter()
            .filter(|cap| cap.status == "connected")
            .count(),
        total_capabilities: capabilities.len(),
        total_traces: 0,
    };
    Json(GovernorSummaryResponse {
        decisions,
        skills,
        capabilities,
        model_routes,
        continuous_reports: Vec::new(),
        benchmark_runs: Vec::new(),
        telemetry_spans: Vec::new(),
        metrics,
    })
    .into_response()
}

#[derive(Debug, Serialize, ToSchema)]
pub struct DecisionResponse {
    pub decision: Value,
}

async fn audit_decision(
    state: &AppState,
    context: &AuthContext,
    action: &str,
    decision_id: &str,
    outcome: &'static str,
    details: String,
) {
    crate::audit::audit_best_effort(
        &state.db,
        context.organization.id,
        NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: action.to_string(),
            resource_type: "governor_decision".to_string(),
            resource_id: Some(decision_id.to_string()),
            outcome,
            details,
        },
    )
    .await;
}

#[derive(sqlx::FromRow)]
struct DecisionRow {
    document: Value,
    project_id: Option<Uuid>,
}

async fn load_decision(
    state: &AppState,
    organization_id: Uuid,
    decision_id: &str,
) -> anyhow::Result<Option<DecisionRow>> {
    let row = sqlx::query_as::<_, DecisionRow>(
        "SELECT document, project_id FROM governance_decisions \
         WHERE organization_id = $1 AND id = $2",
    )
    .bind(organization_id)
    .bind(decision_id)
    .fetch_optional(&state.db)
    .await
    .map_err(anyhow::Error::from)?;
    Ok(row)
}

async fn save_decision_document(
    state: &AppState,
    organization_id: Uuid,
    decision_id: &str,
    document: &Value,
    status: &str,
) -> anyhow::Result<()> {
    sqlx::query(
        "UPDATE governance_decisions SET document = $3, status = $4, updated_at = now() \
         WHERE organization_id = $1 AND id = $2",
    )
    .bind(organization_id)
    .bind(decision_id)
    .bind(document)
    .bind(status)
    .execute(&state.db)
    .await?;
    Ok(())
}

#[utoipa::path(
    post,
    path = "/api/v1/governor/decisions",
    tag = "brain",
    request_body = serde_json::Value,
    responses(
        (status = 201, description = "Decision created", body = DecisionResponse),
        (status = 400, description = "Validation error", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn create_decision(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer_node(context.role, "tasks:write") {
        return response;
    }
    let org = context.organization.id;
    let title = s(&body, "title", 180);
    let objective = s(&body, "objective", 1600);
    if title.is_empty() || objective.is_empty() {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Decision title and objective are required.",
        );
    }
    let project_raw = str_field_opt(&body, "projectId", 80);
    let project_uuid = project_raw
        .as_deref()
        .and_then(|raw| raw.parse::<Uuid>().ok());
    if project_raw.is_some() && !can_access_project_id(&state, &context, project_uuid).await {
        return node_error(StatusCode::FORBIDDEN, ACCESS_DENIED);
    }
    let responsibility = match body.get("responsibility").and_then(Value::as_str) {
        Some(value) if VALID_RESPONSIBILITIES.contains(&value) => value.to_string(),
        _ => "COMMAND".to_string(),
    };
    let priority = match body.get("priority").and_then(Value::as_str) {
        Some(value) if VALID_PRIORITIES.contains(&value) => value.to_string(),
        _ => "high".to_string(),
    };
    let risk_level = match body.get("riskLevel").and_then(Value::as_str) {
        Some(value) if VALID_RISKS.contains(&value) => value.to_string(),
        _ => "medium".to_string(),
    };
    let destructive = body
        .get("destructive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let budget_limit_usd = body
        .get("budgetLimitUsd")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .unwrap_or(25.0)
        .max(0.0);
    let proposed_by = match body.get("proposedBy").and_then(Value::as_str) {
        Some("human") => "human",
        Some("model") => "model",
        Some("continuous_engineering") => "continuous_engineering",
        _ => "brain",
    }
    .to_string();
    let proposed_by_model_id = str_field_opt(&body, "proposedByModelId", 160);
    let requested_tools = str_arr(body.get("requestedTools"), 50, 120);
    let requested_skill_slugs = str_arr(body.get("requestedSkillSlugs"), 50, 120);
    let dependencies = str_arr(body.get("dependencies"), 50, 120);
    let required_evidence_raw = str_arr(body.get("requiredEvidence"), 50, 160);
    let required_evidence = if required_evidence_raw.is_empty() {
        vec![
            "Automated test suite pass".to_string(),
            "Code Review & Security sign-off".to_string(),
            "Commit SHA provenance".to_string(),
        ]
    } else {
        required_evidence_raw
    };

    let (policies, budgets, capabilities, skills) = load_policy_context(&state, org).await;
    let input = PolicyInput {
        actor_type: proposed_by.clone(),
        responsibility: responsibility.clone(),
        risk_level: risk_level.clone(),
        action_type: format!("decision:{}", responsibility.to_lowercase()),
        destructive,
        budget_limit_usd,
        requested_tools: requested_tools.clone(),
        requested_skill_slugs,
        project_id: project_uuid,
    };
    let evaluation = evaluate_policy(&input, &policies, &budgets, &capabilities, &skills);
    let now = Utc::now();
    let status = match evaluation.verdict.as_str() {
        "deny" => "rejected",
        "require_approval" => "awaiting_approval",
        _ => "authorized",
    }
    .to_string();

    let decision_id = format!(
        "dec-{}",
        Uuid::new_v4()
            .simple()
            .to_string()
            .chars()
            .take(8)
            .collect::<String>()
    );
    let mut approval_id: Option<Uuid> = None;
    if status == "awaiting_approval" {
        let new_approval = Uuid::new_v4();
        let user_label = actor_display_name(&state, context.user.id, &context.user.email).await;
        let inserted = sqlx::query(
            "INSERT INTO approvals \
                (id, organization_id, type, title, requester_name, requester_type, requester_user_id, \
                 project_id, resource, risk_level, context, rationale, evidence, status) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending')",
        )
        .bind(new_approval)
        .bind(org)
        .bind(if destructive { "deployment" } else { "policy_change" })
        .bind(format!("Governor Decision Gate: {title}"))
        .bind(user_label)
        .bind(if proposed_by == "human" { "user" } else { "agent" })
        .bind(if proposed_by == "human" {
            Some(context.user.id)
        } else {
            None
        })
        .bind(project_uuid)
        .bind(format!("governor:decision:{}", responsibility.to_lowercase()))
        .bind(&risk_level)
        .bind(objective.chars().take(280).collect::<String>())
        .bind(evaluation.reasons.join(" "))
        .bind(&required_evidence)
        .execute(&state.db)
        .await;
        if let Err(error) = inserted {
            return ApiError::internal(error).into_response();
        }
        approval_id = Some(new_approval);
    }

    let scope = str_field_opt(&body, "scope", 240).unwrap_or_else(|| match project_uuid {
        Some(pid) => format!("Project {pid}"),
        None => "Portfolio-wide".to_string(),
    });
    let owner_field =
        str_field_opt(&body, "owner", 120).unwrap_or_else(|| context.user.email.clone());
    let document = json!({
        "id": decision_id,
        "title": title,
        "objective": objective,
        "responsibility": responsibility,
        "priority": priority,
        "scope": scope,
        "projectId": project_uuid,
        "owner": owner_field,
        "deadline": str_field_opt(&body, "deadline", 60),
        "budgetLimitUsd": budget_limit_usd,
        "dependencies": dependencies,
        "riskLevel": risk_level,
        "destructive": destructive,
        "requestedTools": requested_tools,
        "requiredApprovals": if evaluation.requires_human_approval {
            vec!["approvals:decide (Human Governor)"]
        } else {
            Vec::new()
        },
        "requiredEvidence": required_evidence,
        "proposedBy": proposed_by,
        "proposedByModelId": proposed_by_model_id,
        "policyEvaluation": serde_json::to_value(&evaluation).unwrap_or(Value::Null),
        "status": status,
        "planId": str_field_opt(&body, "planId", 80),
        "approvalId": approval_id,
        "challenges": [],
        "createdAt": now,
        "updatedAt": now,
    });
    let inserted = sqlx::query(
        "INSERT INTO governance_decisions (organization_id, id, project_id, status, document) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(org)
    .bind(&decision_id)
    .bind(project_uuid)
    .bind(&status)
    .bind(&document)
    .execute(&state.db)
    .await;
    if let Err(error) = inserted {
        return ApiError::internal(error).into_response();
    }
    audit_decision(
        &state,
        &context,
        "governor:decision:create",
        &decision_id,
        if evaluation.verdict == "deny" {
            "denied"
        } else {
            "success"
        },
        format!(
            "[{responsibility}] \"{title}\" verdict={} status={status} rules={}",
            evaluation.verdict,
            evaluation.matched_rules.join(",")
        ),
    )
    .await;
    (
        StatusCode::CREATED,
        Json(DecisionResponse { decision: document }),
    )
        .into_response()
}

fn str_field_opt(body: &Value, key: &str, max_chars: usize) -> Option<String> {
    let text = s(body, key, max_chars);
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

#[utoipa::path(
    post,
    path = "/api/v1/governor/decisions/{decision_id}/authorize",
    tag = "brain",
    params(("decision_id" = String, Path, description = "Decision identifier")),
    request_body = serde_json::Value,
    responses(
        (status = 200, description = "Decision authorized", body = DecisionResponse),
        (status = 400, description = "Validation error", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden or self-approval blocked", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Decision not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn authorize_decision(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(decision_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_governance(context.role, "approvals:decide") {
        return response;
    }
    let org = context.organization.id;
    let row = match load_decision(&state, org, &decision_id).await {
        Ok(row) => row,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let Some(row) = row else {
        return node_error(StatusCode::NOT_FOUND, "Governance decision not found.");
    };
    if !can_access_project_id(&state, &context, row.project_id).await {
        return node_error(StatusCode::FORBIDDEN, ACCESS_DENIED);
    }
    let mut document = row.document;
    if document
        .get("policyEvaluation")
        .and_then(|eval| eval.get("verdict"))
        .and_then(Value::as_str)
        == Some("deny")
    {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Policy-denied decisions cannot be authorized without modifying policy or tool scope.",
        );
    }
    let approval_uuid = document
        .get("approvalId")
        .and_then(Value::as_str)
        .and_then(|raw| raw.parse::<Uuid>().ok());
    // Self-approval: blocked when the linked approval's requester is the caller
    // and another approver exists in the organization.
    if let Some(approval_uuid) = approval_uuid {
        let requester: Option<Option<Uuid>> = sqlx::query_scalar(
            "SELECT requester_user_id FROM approvals WHERE organization_id = $1 AND id = $2",
        )
        .bind(org)
        .bind(approval_uuid)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);
        if let Some(Some(requester_id)) = requester {
            if requester_id == context.user.id {
                let other_approver: bool = sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS (SELECT 1 FROM memberships \
                     WHERE organization_id = $1 AND user_id <> $2 AND role IN ('owner', 'admin'))",
                )
                .bind(org)
                .bind(context.user.id)
                .fetch_one(&state.db)
                .await
                .unwrap_or(false);
                if other_approver {
                    audit_decision(
                        &state,
                        &context,
                        "governor:decision:self_authorization_denied",
                        &decision_id,
                        "denied",
                        format!(
                            "Blocked self-authorization of decision \"{}\": the proposer cannot authorize it while another approver exists",
                            document.get("title").and_then(Value::as_str).unwrap_or("")
                        ),
                    )
                    .await;
                    return node_error(
                        StatusCode::FORBIDDEN,
                        "Self-approval is blocked: the proposer cannot authorize their own decision while another approver exists",
                    );
                }
            }
        }
    }
    let action = s(&body, "decision", 20);
    if action != "approve" && action != "reject" {
        return node_error(
            StatusCode::BAD_REQUEST,
            "decision must be \"approve\" or \"reject\".",
        );
    }
    let now = Utc::now();
    let new_status = if action == "approve" {
        "authorized"
    } else {
        "rejected"
    };
    document["status"] = json!(new_status);
    document["decidedBy"] = json!(context.user.email);
    document["decidedAt"] = json!(now);
    document["decisionNote"] = match str_field_opt(&body, "note", 400) {
        Some(note) => json!(note),
        None => Value::Null,
    };
    document["updatedAt"] = json!(now);
    if let Err(error) =
        save_decision_document(&state, org, &decision_id, &document, new_status).await
    {
        return ApiError::internal(error).into_response();
    }
    if let Some(approval_uuid) = approval_uuid {
        let decision_note = document.get("decisionNote").cloned().unwrap_or(Value::Null);
        let _ = sqlx::query(
            "UPDATE approvals SET status = $3, decided_by_user_id = $4, decided_by_name = $5, \
             decided_at = $6, decision_note = $7 \
             WHERE organization_id = $1 AND id = $2 AND status = 'pending'",
        )
        .bind(org)
        .bind(approval_uuid)
        .bind(if action == "approve" {
            "approved"
        } else {
            "rejected"
        })
        .bind(context.user.id)
        .bind(actor_display_name(&state, context.user.id, &context.user.email).await)
        .bind(now)
        .bind(decision_note.as_str())
        .execute(&state.db)
        .await;
    }
    audit_decision(
        &state,
        &context,
        &format!("governor:decision:{action}"),
        &decision_id,
        "success",
        format!(
            "Human Governor {action}d decision \"{}\"",
            document.get("title").and_then(Value::as_str).unwrap_or("")
        ),
    )
    .await;
    Json(DecisionResponse { decision: document }).into_response()
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ChallengeResponse {
    pub decision: Value,
    pub challenge: Value,
}

#[utoipa::path(
    post,
    path = "/api/v1/governor/decisions/{decision_id}/challenge",
    tag = "brain",
    params(("decision_id" = String, Path, description = "Decision identifier")),
    request_body = serde_json::Value,
    responses(
        (status = 201, description = "Challenge raised", body = ChallengeResponse),
        (status = 400, description = "Validation error", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Decision not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn challenge_decision(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(decision_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer_node(context.role, "tasks:write") {
        return response;
    }
    let org = context.organization.id;
    let row = match load_decision(&state, org, &decision_id).await {
        Ok(row) => row,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let Some(row) = row else {
        return node_error(StatusCode::NOT_FOUND, "Governance decision not found.");
    };
    if !can_access_project_id(&state, &context, row.project_id).await {
        return node_error(StatusCode::FORBIDDEN, ACCESS_DENIED);
    }
    let objection = s(&body, "objection", 800);
    let required_action = s(&body, "requiredAction", 600);
    if objection.is_empty() || required_action.is_empty() {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Both objection and requiredAction are required to challenge a decision.",
        );
    }
    let vertical_id =
        str_field_opt(&body, "verticalId", 60).unwrap_or_else(|| "v01-architecture".to_string());
    let raised_by_name = crate::brain::plan_engine::core_vertical(&vertical_id)
        .map(|v| v.name.to_string())
        .unwrap_or_else(|| vertical_id.clone());
    let category = match body.get("category").and_then(Value::as_str) {
        Some(value @ ("architecture" | "security" | "quality" | "policy" | "performance")) => {
            value.to_string()
        }
        _ => "architecture".to_string(),
    };
    let severity = match body.get("severity").and_then(Value::as_str) {
        Some(value @ ("medium" | "high" | "critical")) => value.to_string(),
        _ => "high".to_string(),
    };
    let challenge = json!({
        "id": format!("chg-{}", Uuid::new_v4().simple().to_string().chars().take(8).collect::<String>()),
        "raisedByVerticalId": vertical_id,
        "raisedByName": raised_by_name,
        "severity": severity,
        "category": category,
        "objection": objection,
        "requiredAction": required_action,
        "status": "open",
        "createdAt": Utc::now(),
    });
    let mut document = row.document;
    let mut challenges = document
        .get("challenges")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    challenges.insert(0, challenge.clone());
    document["challenges"] = json!(challenges);
    document["status"] = json!("challenged");
    document["updatedAt"] = json!(Utc::now());
    if let Err(error) =
        save_decision_document(&state, org, &decision_id, &document, "challenged").await
    {
        return ApiError::internal(error).into_response();
    }
    audit_decision(
        &state,
        &context,
        "governor:decision:challenge",
        &decision_id,
        "success",
        format!(
            "[{}] challenged decision \"{}\" ({severity}/{category}): {objection}",
            challenge
                .get("raisedByName")
                .and_then(Value::as_str)
                .unwrap_or(""),
            document.get("title").and_then(Value::as_str).unwrap_or("")
        ),
    )
    .await;
    (
        StatusCode::CREATED,
        Json(ChallengeResponse {
            decision: document,
            challenge,
        }),
    )
        .into_response()
}

#[utoipa::path(
    post,
    path = "/api/v1/governor/decisions/{decision_id}/challenges/{challenge_id}/resolve",
    tag = "brain",
    params(
        ("decision_id" = String, Path, description = "Decision identifier"),
        ("challenge_id" = String, Path, description = "Challenge identifier")
    ),
    request_body = serde_json::Value,
    responses(
        (status = 200, description = "Challenge resolved", body = ChallengeResponse),
        (status = 400, description = "Validation error", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Decision or challenge not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn resolve_challenge(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((decision_id, challenge_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer_node(context.role, "tasks:write") {
        return response;
    }
    let org = context.organization.id;
    let row = match load_decision(&state, org, &decision_id).await {
        Ok(row) => row,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let Some(row) = row else {
        return node_error(StatusCode::NOT_FOUND, "Governance decision not found.");
    };
    if !can_access_project_id(&state, &context, row.project_id).await {
        return node_error(StatusCode::FORBIDDEN, ACCESS_DENIED);
    }
    let mut document = row.document;
    let resolution_note = s(&body, "resolutionNote", 600);
    // Challenge existence is checked before the note, Node order.
    let mut challenges = document
        .get("challenges")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let Some(challenge) = challenges.iter_mut().find(|challenge| {
        challenge.get("id").and_then(Value::as_str) == Some(challenge_id.as_str())
    }) else {
        return node_error(StatusCode::NOT_FOUND, "Challenge not found.");
    };
    if resolution_note.is_empty() {
        return node_error(
            StatusCode::BAD_REQUEST,
            "resolutionNote describing verified fix/diff is required.",
        );
    }
    challenge["status"] = json!("verified");
    challenge["resolutionNote"] = json!(resolution_note);
    challenge["resolvedAt"] = json!(Utc::now());
    let challenge_snapshot = challenge.clone();
    let still_open = challenges
        .iter()
        .any(|item| item.get("status").and_then(Value::as_str) == Some("open"));
    document["challenges"] = json!(challenges);
    let new_status = if still_open { "challenged" } else { "revised" };
    document["status"] = json!(new_status);
    document["updatedAt"] = json!(Utc::now());
    if let Err(error) =
        save_decision_document(&state, org, &decision_id, &document, new_status).await
    {
        return ApiError::internal(error).into_response();
    }
    audit_decision(
        &state,
        &context,
        "governor:challenge:resolve",
        &decision_id,
        "success",
        format!(
            "Resolved challenge {} on \"{}\": {}",
            challenge_id,
            document.get("title").and_then(Value::as_str).unwrap_or(""),
            resolution_note
        ),
    )
    .await;
    Json(ChallengeResponse {
        decision: document,
        challenge: challenge_snapshot,
    })
    .into_response()
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CapabilityResponse {
    pub capability: CapabilityRecord,
}

#[utoipa::path(
    patch,
    path = "/api/v1/governor/capabilities/{capability_id}/tools/{tool_name}",
    tag = "brain",
    params(
        ("capability_id" = String, Path, description = "Capability provider identifier"),
        ("tool_name" = String, Path, description = "Tool name")
    ),
    request_body = serde_json::Value,
    responses(
        (status = 200, description = "Tool policy updated", body = CapabilityResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Capability or tool not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn patch_capability_tool(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((capability_id, tool_name)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_governance(context.role, "governance:write") {
        return response;
    }
    let org = context.organization.id;
    if let Err(error) = seed_capabilities_if_empty(&state, org).await {
        return ApiError::internal(error).into_response();
    }
    let row = sqlx::query_as::<_, CapabilityRow>(&format!(
        "SELECT {CAPABILITY_COLUMNS} FROM capability_providers \
         WHERE organization_id = $1 AND id = $2"
    ))
    .bind(org)
    .bind(&capability_id)
    .fetch_optional(&state.db)
    .await;
    let row = match row {
        Ok(row) => row,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let Some(mut record) = row.map(CapabilityRecord::from) else {
        return node_error(StatusCode::NOT_FOUND, "Capability provider not found.");
    };
    let Some(tool) = record.tools.iter_mut().find(|tool| tool.name == tool_name) else {
        return node_error(
            StatusCode::NOT_FOUND,
            "Tool not found in capability provider.",
        );
    };
    if let Some(value) = body.get("allowedByPolicy").and_then(Value::as_bool) {
        tool.allowed_by_policy = value;
    }
    if let Some(value) = body.get("requiresApproval").and_then(Value::as_bool) {
        tool.requires_approval = value;
    }
    let (allowed, requires, changed_name) = (
        tool.allowed_by_policy,
        tool.requires_approval,
        tool.name.clone(),
    );
    let tools_value = serde_json::to_value(&record.tools).unwrap_or(Value::Null);
    if let Err(error) = sqlx::query(
        "UPDATE capability_providers SET tools = $3, updated_at = now() \
         WHERE organization_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(&capability_id)
    .bind(tools_value)
    .execute(&state.db)
    .await
    {
        return ApiError::internal(error).into_response();
    }
    record.updated_at = Utc::now();
    crate::audit::audit_best_effort(
        &state.db,
        org,
        NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "governor:capability:tool_policy".to_string(),
            resource_type: "capability".to_string(),
            resource_id: Some(format!("{capability_id}:{changed_name}")),
            outcome: "success",
            details: format!(
                "Set tool \"{changed_name}\" allowedByPolicy={allowed} requiresApproval={requires}"
            ),
        },
    )
    .await;
    Json(CapabilityResponse { capability: record }).into_response()
}

async fn actor_display_name(state: &AppState, user_id: Uuid, email_fallback: &str) -> String {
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
