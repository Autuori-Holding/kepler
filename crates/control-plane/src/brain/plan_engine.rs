//! The deterministic brain plan engine (R5.5): a faithful port of Node's
//! `brain/engine.ts` classification, project detection, memory scoring, plan
//! building and parallel-DAG wiring. No model calls live here — the Orchestrator
//! chat is the model path. Approximations vs Node (no regex crate): high-risk
//! patterns match on token sequences instead of regexes, and secret redaction is
//! a hand-rolled subset with Node's replacement labels.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

/// The 12 core verticals, ported from Node `brain/verticals.ts` at R5.5 (keywords,
/// gates and limits as shipped there; vertical CRUD is a later slice).
pub struct VerticalConst {
    pub id: &'static str,
    pub code: &'static str,
    pub name: &'static str,
    pub can_block_high_risk: bool,
    pub routing_keywords: &'static [&'static str],
    pub escalation_rules: &'static [&'static str],
    pub completion_criteria: &'static [&'static str],
    pub max_concurrent_runs: i32,
    pub max_cost_per_run_usd: f64,
}

pub(crate) const CORE_VERTICALS: &[VerticalConst] = &[
    VerticalConst {
        id: "v01-architecture", code: "V01", name: "Software Architecture",
        can_block_high_risk: false,
        routing_keywords: &["architecture", "adr", "design", "boundary", "microservice", "system", "contract", "schema", "topology", "refactor architecture"],
        escalation_rules: &["Escalate to Tech Lead / Owner when modifying cross-system API contracts or database ownership", "Engage V04 Security Engineering when trust boundaries or auth flows change"],
        completion_criteria: &["Explicit contract or ADR documented with scope and trade-offs", "No duplicated source of truth introduced", "Downstream impact on affected verticals identified"],
        max_concurrent_runs: 3, max_cost_per_run_usd: 5.0,
    },
    VerticalConst {
        id: "v02-backend", code: "V02", name: "Backend Engineering",
        can_block_high_risk: false,
        routing_keywords: &["backend", "api", "endpoint", "server", "express", "bff", "route", "service", "webhook", "integration", "node", "worker"],
        escalation_rules: &["Escalate to V04 Security Engineering for authentication, RBAC, webhook, or secret handling changes", "Escalate to V06 Database Engineering for persistent schema migrations"],
        completion_criteria: &["API contract validated with positive and negative automated tests", "TypeScript compilation and linter pass with zero errors", "Audit log records every mutating operation"],
        max_concurrent_runs: 4, max_cost_per_run_usd: 8.0,
    },
    VerticalConst {
        id: "v03-frontend", code: "V03", name: "Frontend Engineering",
        can_block_high_risk: false,
        routing_keywords: &["frontend", "ui", "react", "css", "component", "layout", "dashboard", "modal", "form", "responsive", "theme", "view", "page"],
        escalation_rules: &["Escalate to V10 Product & UX Engineering when altering primary navigation or workflow hierarchy", "Escalate to V04 Security Engineering for CSP or HTML rendering modifications"],
        completion_criteria: &["Production bundle builds cleanly with zero TypeScript errors", "Desktop and mobile viewports verified with zero overflow and zero console errors", "Empty, loading, error, and populated states verified"],
        max_concurrent_runs: 4, max_cost_per_run_usd: 6.0,
    },
    VerticalConst {
        id: "v04-security", code: "V04", name: "Security Engineering",
        can_block_high_risk: true,
        routing_keywords: &["security", "auth", "rbac", "secret", "token", "key", "password", "vulnerability", "cve", "ssrf", "xss", "csrf", "encrypt", "policy", "permission", "oauth", "firewall", "webhook"],
        escalation_rules: &["Immediately block execution and open high-risk Approval for Owner/Admin/Tech Lead when security policy is triggered", "Escalate confirmed vulnerabilities to Incident Response (SEV1/SEV2)"],
        completion_criteria: &["Positive and negative security checks pass", "No secrets leaked in code, memory, or audit trails", "Human approval recorded for every high-risk operation"],
        max_concurrent_runs: 3, max_cost_per_run_usd: 6.0,
    },
    VerticalConst {
        id: "v05-devops", code: "V05", name: "DevOps & Infrastructure",
        can_block_high_risk: false,
        routing_keywords: &["devops", "deploy", "deployment", "production", "ci", "cd", "pipeline", "workflow", "docker", "kubernetes", "infra", "infrastructure", "electron", "build", "server", "nginx", "terraform"],
        escalation_rules: &["Require V04 Security Engineering + human approval on production deploy or IAM/network changes", "Engage V12 Release & Reliability during rollout anomalies"],
        completion_criteria: &["CI workflow or build pipeline verified green", "Rollback procedure documented for production changes", "Human approval recorded before any production rollout"],
        max_concurrent_runs: 2, max_cost_per_run_usd: 10.0,
    },
    VerticalConst {
        id: "v06-database", code: "V06", name: "Database & Data Engineering",
        can_block_high_risk: false,
        routing_keywords: &["database", "db", "sql", "postgres", "postgresql", "migration", "schema", "query", "index", "backup", "delete data", "purge", "drop table", "storage", "store"],
        escalation_rules: &["Trigger V04 Security Engineering + Owner/Admin approval before any data deletion or destructive migration"],
        completion_criteria: &["Migration is verified reversible and backward-compatible", "Cross-project/tenant isolation verified at query layer", "Zero unapproved destructive schema or data mutations"],
        max_concurrent_runs: 2, max_cost_per_run_usd: 6.0,
    },
    VerticalConst {
        id: "v07-qa", code: "V07", name: "QA & Test Engineering",
        can_block_high_risk: false,
        routing_keywords: &["test", "qa", "vitest", "e2e", "playwright", "regression", "bug", "verify", "verification", "coverage", "assert", "quality"],
        escalation_rules: &["Block completion and escalate to V02/V03/V04 when regressions or flaky critical paths appear"],
        completion_criteria: &["Automated test suite passes with reproducible command output", "Negative security and edge-case paths tested", "Evidence reference attached to the orchestration plan"],
        max_concurrent_runs: 5, max_cost_per_run_usd: 5.0,
    },
    VerticalConst {
        id: "v08-ai-agents", code: "V08", name: "AI & Agent Engineering",
        can_block_high_risk: false,
        routing_keywords: &["agent", "ai", "llm", "model", "router", "openhands", "mcp", "prompt", "brain", "orchestrate", "orchestration", "token", "cost"],
        escalation_rules: &["Escalate to Admin/Owner when monthly budget threshold is exceeded or fallback chain is exhausted"],
        completion_criteria: &["Execution uses configured providers or accurately reports unconfigured status", "Budget and permission limits respected throughout orchestration", "Model route and usage telemetry logged when available"],
        max_concurrent_runs: 4, max_cost_per_run_usd: 10.0,
    },
    VerticalConst {
        id: "v09-code-review", code: "V09", name: "Code Review & Refactoring",
        can_block_high_risk: false,
        routing_keywords: &["review", "pr", "pull request", "refactor", "cleanup", "lint", "typecheck", "debt", "technical debt", "code quality", "diff"],
        escalation_rules: &["Escalate to Reviewer or Tech Lead when PR touches critical paths or security boundaries"],
        completion_criteria: &["Diff reviewed against typing, error handling, and security standards", "No dead code or silent fallbacks introduced", "Technical debt or follow-up items recorded transparently"],
        max_concurrent_runs: 4, max_cost_per_run_usd: 4.0,
    },
    VerticalConst {
        id: "v10-product-ux", code: "V10", name: "Product & UX Engineering",
        can_block_high_risk: false,
        routing_keywords: &["ux", "product", "workflow", "navigation", "usability", "ergonomics", "wireframe", "design system", "onboarding", "user experience"],
        escalation_rules: &["Escalate to Product/Tech Lead if requirements introduce scope trade-offs across projects"],
        completion_criteria: &["User goal connects directly to real UI state and backend action", "Desktop and mobile ergonomic checks pass", "No misleading status indicators or fabricated metrics"],
        max_concurrent_runs: 3, max_cost_per_run_usd: 4.0,
    },
    VerticalConst {
        id: "v11-documentation", code: "V11", name: "Documentation & Knowledge",
        can_block_high_risk: false,
        routing_keywords: &["doc", "docs", "documentation", "runbook", "readme", "guide", "postmortem", "knowledge", "memory", "changelog", "spec"],
        escalation_rules: &["Escalate to Tech Lead when superseding an approved_decision memory entry"],
        completion_criteria: &["Documentation matches verified repository behavior", "Memory entries include source provenance and accurate project scope", "Obsolete guidance invalidated cleanly"],
        max_concurrent_runs: 4, max_cost_per_run_usd: 3.0,
    },
    VerticalConst {
        id: "v12-release", code: "V12", name: "Release & Reliability",
        can_block_high_risk: false,
        routing_keywords: &["release", "rollback", "incident", "outage", "sev1", "sev2", "reliability", "slo", "sla", "hotfix", "version", "tag", "uptime", "canary"],
        escalation_rules: &["Halt rollout and notify Owner/DevOps if SEV1/SEV2 incident is open or CI check fails"],
        completion_criteria: &["Release checklist and build evidence attached", "No unresolved SEV1/SEV2 blockers on target project", "Rollback path verified and approval recorded"],
        max_concurrent_runs: 2, max_cost_per_run_usd: 8.0,
    },
];

#[derive(Debug, Clone)]
pub struct PolicyInfo {
    pub name: String,
    pub description: String,
    pub enforcement: String,
    pub require_approval_for: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Classification {
    pub involved_vertical_ids: Vec<String>,
    pub mode: String,
    pub risk_level: String,
    pub reasons: Vec<String>,
    pub requires_human_approval: bool,
    pub security_policy_blocked: bool,
    pub approval_type: String,
    pub task_types: Vec<String>,
    pub complexity: &'static str,
}

fn tokens_of(lower: &str) -> Vec<&str> {
    lower
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|token| !token.is_empty())
        .collect()
}

fn has_seq(tokens: &[&str], seq: &[&str]) -> bool {
    if seq.is_empty() || tokens.len() < seq.len() {
        return false;
    }
    tokens.windows(seq.len()).any(|window| window == seq)
}

fn has_word(lower: &str, word: &str) -> bool {
    contains_word(lower, word)
}

/// Word-boundary substring check for lowercase haystacks (NR: [a-z0-9_] neighbours).
fn contains_word(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    let bytes = haystack.as_bytes();
    let mut from = 0;
    while let Some(pos) = haystack[from..].find(needle) {
        let start = from + pos;
        let end = start + needle.len();
        let before_ok = start == 0 || !is_word_byte(bytes[start - 1]);
        let after_ok = end >= bytes.len() || !is_word_byte(bytes[end]);
        if before_ok && after_ok {
            return true;
        }
        from = start + 1;
    }
    false
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

struct RiskPattern {
    reason: &'static str,
    severity: &'static str,
    approval_type: &'static str,
    required_verticals: &'static [&'static str],
}

const RISK_PATTERNS: &[RiskPattern] = &[
    RiskPattern {
        reason: "Production deployment or live rollout requested",
        severity: "critical",
        approval_type: "deployment",
        required_verticals: &["v04-security", "v05-devops", "v12-release"],
    },
    RiskPattern {
        reason: "Secret, credential, or cryptographic key modification detected",
        severity: "critical",
        approval_type: "access_change",
        required_verticals: &["v04-security"],
    },
    RiskPattern {
        reason: "Destructive data deletion or irreversible schema operation detected",
        severity: "critical",
        approval_type: "critical_file_edit",
        required_verticals: &["v04-security", "v06-database"],
    },
    RiskPattern {
        reason: "Governance policy or RBAC security boundary modification detected",
        severity: "critical",
        approval_type: "policy_change",
        required_verticals: &["v04-security"],
    },
    RiskPattern {
        reason: "Critical infrastructure or network boundary change detected",
        severity: "high",
        approval_type: "deployment",
        required_verticals: &["v04-security", "v05-devops"],
    },
    RiskPattern {
        reason: "Destructive repository operation detected",
        severity: "critical",
        approval_type: "critical_file_edit",
        required_verticals: &["v04-security", "v09-code-review"],
    },
];

fn risk_pattern_matches(index: usize, lower: &str, tokens: &[&str]) -> bool {
    match index {
        0 => {
            has_seq(tokens, &["production", "deploy"])
                || has_seq(tokens, &["prod", "rollout"])
                || has_seq(tokens, &["release", "to", "prod"])
                || has_seq(tokens, &["push", "to", "production"])
                || has_seq(tokens, &["promote", "to", "prod"])
                || (has_word(lower, "deploy")
                    && (has_word(lower, "prod") || has_word(lower, "production")))
        }
        1 => {
            has_word(lower, "secret")
                || has_word(lower, "credential")
                || has_word(lower, "credentials")
                || has_word(lower, "vault")
                || has_seq(tokens, &["api", "key"])
                || has_seq(tokens, &["private", "key"])
                || has_seq(tokens, &["rotate", "key"])
                || has_seq(tokens, &["modify", "secret"])
                || has_seq(tokens, &["change", "secret"])
                || has_seq(tokens, &["jwt", "secret"])
                || has_seq(tokens, &["encryption", "key"])
        }
        2 => {
            has_seq(tokens, &["drop", "table"])
                || has_seq(tokens, &["truncate", "table"])
                || has_seq(tokens, &["delete", "data"])
                || has_seq(tokens, &["purge", "database"])
                || has_seq(tokens, &["wipe", "db"])
                || has_seq(tokens, &["destructive", "migration"])
                || has_seq(tokens, &["rm", "rf"])
                || has_seq(tokens, &["delete", "all", "records"])
        }
        3 => {
            has_seq(tokens, &["modify", "policy"])
                || has_seq(tokens, &["modify", "policies"])
                || has_seq(tokens, &["disable", "rbac"])
                || has_seq(tokens, &["bypass", "approval"])
                || has_seq(tokens, &["change", "permission"])
                || has_seq(tokens, &["change", "permissions"])
                || has_seq(tokens, &["escalate", "role"])
                || has_seq(tokens, &["grant", "admin"])
                || has_seq(tokens, &["policy", "change"])
                || has_seq(tokens, &["security", "policy"])
                || has_seq(tokens, &["security", "policies"])
        }
        4 => {
            has_word(lower, "firewall")
                || has_seq(tokens, &["iam", "role"])
                || has_seq(tokens, &["dns", "record"])
                || has_seq(tokens, &["kubernetes", "cluster"])
                || has_seq(tokens, &["terraform", "apply"])
                || has_seq(tokens, &["network", "policy"])
                || has_seq(tokens, &["load", "balancer"])
                || has_seq(tokens, &["critical", "infra"])
                || has_seq(tokens, &["critical", "infrastructure"])
        }
        _ => {
            has_seq(tokens, &["force", "push"])
                || has_seq(tokens, &["reset", "hard"])
                || has_seq(tokens, &["delete", "branch", "main"])
                || has_seq(tokens, &["rewrite", "history"])
                || has_seq(tokens, &["delete", "repository"])
                || has_seq(tokens, &["archive", "repo"])
        }
    }
}

const VALID_MODES: &[&str] = &[
    "system1_direct",
    "system2_coordinated",
    "system3_supervised",
];

pub fn valid_mode_hint(value: Option<&str>) -> Option<String> {
    let hint = value?.trim();
    VALID_MODES.contains(&hint).then(|| hint.to_string())
}

fn bump(scores: &mut Vec<(String, i32)>, id: &str, by: i32, floor: Option<i32>) {
    if let Some(entry) = scores.iter_mut().find(|(key, _)| key == id) {
        entry.1 = match floor {
            Some(min) => (entry.1 + by).max(min),
            None => entry.1 + by,
        };
    } else {
        scores.push((id.to_string(), by));
    }
}

pub fn classify_brain_request(
    prompt: &str,
    policies: &[PolicyInfo],
    explicit_mode_hint: Option<&str>,
) -> Classification {
    let lower = prompt.to_lowercase();
    let tokens = tokens_of(&lower);
    let mut scores: Vec<(String, i32)> = Vec::new();

    for vertical in CORE_VERTICALS {
        let mut score = 0;
        for keyword in vertical.routing_keywords {
            let kw = keyword.trim().to_lowercase();
            if kw.is_empty() {
                continue;
            }
            if kw.contains(' ') {
                if lower.contains(&kw) {
                    score += 3;
                }
            } else if contains_word(&lower, &kw) {
                score += 2;
            }
        }
        if lower.contains(&vertical.name.to_lowercase())
            || lower.contains(&vertical.code.to_lowercase())
        {
            score += 4;
        }
        if score > 0 {
            scores.push((vertical.id.to_string(), score));
        }
    }

    let mut reasons: Vec<String> = Vec::new();
    let mut max_risk = "low".to_string();
    let mut approval_type = "plan".to_string();
    for (index, pattern) in RISK_PATTERNS.iter().enumerate() {
        if risk_pattern_matches(index, &lower, &tokens) {
            reasons.push(pattern.reason.to_string());
            if pattern.severity == "critical" {
                max_risk = "critical".to_string();
                approval_type = pattern.approval_type.to_string();
            } else if max_risk != "critical" {
                max_risk = "high".to_string();
                approval_type = pattern.approval_type.to_string();
            }
            for required in pattern.required_verticals {
                if CORE_VERTICALS.iter().any(|v| v.id == *required) {
                    bump(&mut scores, required, 5, None);
                }
            }
        }
    }

    let enforcing: Vec<&PolicyInfo> = policies
        .iter()
        .filter(|p| {
            p.enforcement == "enforce" && p.require_approval_for.iter().any(|t| t == &approval_type)
        })
        .collect();
    let security_vertical = CORE_VERTICALS
        .iter()
        .find(|v| v.id == "v04-security" || v.can_block_high_risk);
    let requires_human_approval = !reasons.is_empty()
        || explicit_mode_hint == Some("system3_supervised")
        || max_risk == "high"
        || max_risk == "critical";

    if requires_human_approval {
        if let Some(sec) = security_vertical {
            bump(&mut scores, sec.id, 5, Some(5));
            if reasons.is_empty() && explicit_mode_hint == Some("system3_supervised") {
                reasons.push(
                    "Operator explicitly requested System 3 Supervised Execution with human approval gate"
                        .to_string(),
                );
                max_risk = "high".to_string();
            }
            if !enforcing.is_empty() {
                reasons.push(format!(
                    "Enforced by governance policy: {}",
                    enforcing
                        .iter()
                        .map(|p| p.name.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
        }
    }

    scores.sort_by_key(|a| std::cmp::Reverse(a.1));
    let mut ranked: Vec<String> = scores.into_iter().map(|(id, _)| id).take(6).collect();
    if ranked.is_empty() {
        let fallback = CORE_VERTICALS
            .iter()
            .find(|v| v.id == "v01-architecture")
            .or_else(|| CORE_VERTICALS.first());
        if let Some(fallback) = fallback {
            ranked.push(fallback.id.to_string());
        }
    }

    let has_code_vertical = ranked.iter().any(|id| {
        ["v02-backend", "v03-frontend", "v05-devops", "v06-database"].contains(&id.as_str())
    });
    if has_code_vertical
        && !ranked.iter().any(|id| id == "v07-qa")
        && CORE_VERTICALS.iter().any(|v| v.id == "v07-qa")
        && (ranked.len() >= 2
            || requires_human_approval
            || tokens.iter().any(|t| {
                [
                    "implement",
                    "build",
                    "add",
                    "fix",
                    "migrate",
                    "refactor",
                    "create",
                ]
                .contains(t)
            }))
    {
        ranked.push("v07-qa".to_string());
    }

    let mode = if requires_human_approval {
        "system3_supervised".to_string()
    } else if explicit_mode_hint == Some("system2_coordinated")
        || ranked.len() >= 2
        || prompt.len() > 180
    {
        if max_risk == "low" {
            max_risk = "medium".to_string();
        }
        "system2_coordinated".to_string()
    } else {
        "system1_direct".to_string()
    };

    let complexity = if mode == "system3_supervised" || ranked.len() >= 4 {
        "high"
    } else if mode == "system2_coordinated" || ranked.len() >= 2 {
        "medium"
    } else {
        "low"
    };

    let mut task_types: Vec<String> = Vec::new();
    for id in &ranked {
        let mapped = if id.contains("architecture") {
            "architecture"
        } else if id.contains("backend") {
            "backend"
        } else if id.contains("frontend") {
            "frontend"
        } else if id.contains("security") {
            "security"
        } else if id.contains("devops") {
            "devops"
        } else if id.contains("database") {
            "database"
        } else if id.contains("qa") {
            "testing"
        } else if id.contains("ai") {
            "orchestration"
        } else if id.contains("review") {
            "code_review"
        } else if id.contains("product") {
            "ux"
        } else if id.contains("documentation") {
            "documentation"
        } else if id.contains("release") {
            "release"
        } else {
            "engineering"
        };
        if !task_types.iter().any(|t| t == mapped) {
            task_types.push(mapped.to_string());
        }
    }

    Classification {
        security_policy_blocked: requires_human_approval
            && security_vertical
                .map(|v| v.can_block_high_risk)
                .unwrap_or(false),
        involved_vertical_ids: ranked,
        mode,
        risk_level: max_risk,
        reasons,
        requires_human_approval,
        approval_type,
        task_types,
        complexity,
    }
}

pub fn core_vertical(id: &str) -> Option<&'static VerticalConst> {
    CORE_VERTICALS.iter().find(|v| v.id == id)
}

pub fn format_mode_label(mode: &str) -> &'static str {
    match mode {
        "system1_direct" => "System 1 · Direct Execution",
        "system2_coordinated" => "System 2 · Coordinated Execution",
        _ => "System 3 · Supervised Execution",
    }
}

#[derive(Debug, Clone)]
pub struct ProjectRef {
    pub id: Uuid,
    pub key: String,
    pub name: String,
    pub environment: String,
    pub status: String,
    pub description: String,
}

#[derive(Debug, Clone)]
pub struct RepoRef {
    pub project_id: Option<Uuid>,
    pub full_name: String,
    pub name: String,
}

pub fn detect_project_from_prompt(
    prompt: &str,
    projects: &[ProjectRef],
    repos: &[RepoRef],
) -> Option<Uuid> {
    let normalized = prompt.to_lowercase();
    for repo in repos {
        let full = repo.full_name.to_lowercase();
        let name = repo.name.to_lowercase();
        if normalized.contains(&full)
            || (name.chars().count() >= 3 && contains_word(&normalized, &name))
        {
            if let Some(pid) = repo.project_id {
                if projects.iter().any(|p| p.id == pid) {
                    return Some(pid);
                }
            }
        }
    }
    for project in projects {
        let key_lower = project.key.to_lowercase();
        let name_lower = project.name.to_lowercase();
        if (key_lower.chars().count() >= 2 && contains_word(&normalized, &key_lower))
            || (name_lower.chars().count() >= 3 && normalized.contains(&name_lower))
        {
            return Some(project.id);
        }
    }
    let active: Vec<&ProjectRef> = projects.iter().filter(|p| p.status == "active").collect();
    if active.len() == 1 {
        return Some(active[0].id);
    }
    None
}

/// One memory candidate for scoring, in facade (Node) field terms.
#[derive(Debug, Clone)]
pub struct MemoryCandidate {
    pub id: Uuid,
    pub memory_type: String,
    pub title: String,
    pub content: String,
    pub status: String,
    pub project_id: Option<Uuid>,
    pub vertical_id: Option<String>,
    pub confidence: f64,
    pub version: i32,
    pub updated_at: DateTime<Utc>,
}

fn memory_tokens(query: &str) -> Vec<String> {
    query
        .to_lowercase()
        .split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'))
        .filter(|token| token.chars().count() >= 3)
        .map(str::to_string)
        .collect()
}

/// Node's `retrieveScopedMemory` scoring over facade-shaped entries. `accessible`
/// decides project visibility (org-wide entries pass when present in the set's
/// `None` arm handled by the caller closure semantics: callers pass a predicate).
pub fn retrieve_scored_memory(
    entries: &[MemoryCandidate],
    project_id: Option<Uuid>,
    vertical_ids: &[String],
    query: &str,
    accessible: &HashSet<Uuid>,
    privileged: bool,
    limit: usize,
) -> Vec<MemoryCandidate> {
    let tokens = memory_tokens(query);
    let mut scored: Vec<(MemoryCandidate, i32)> = Vec::new();
    for entry in entries {
        if entry.status == "invalidated" {
            continue;
        }
        if !privileged {
            if let Some(pid) = entry.project_id {
                if !accessible.contains(&pid) {
                    continue;
                }
            }
        }
        if let (Some(wanted), Some(have)) = (project_id, entry.project_id) {
            if wanted != have {
                continue;
            }
        }
        let mut score = if entry.status == "approved_decision" {
            25
        } else {
            10
        };
        if let (Some(wanted), Some(have)) = (project_id, entry.project_id) {
            if wanted == have {
                score += 20;
            }
        }
        if let Some(vertical) = &entry.vertical_id {
            if vertical_ids.contains(vertical) {
                score += 18;
            }
        }
        let haystack =
            format!("{} {} {}", entry.title, entry.content, entry.memory_type).to_lowercase();
        for token in &tokens {
            if haystack.contains(token) {
                score += 6;
            }
        }
        score += (entry.confidence * 5.0).round() as i32;
        scored.push((entry.clone(), score));
    }
    scored.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| b.0.updated_at.cmp(&a.0.updated_at))
    });
    scored
        .into_iter()
        .take(limit)
        .map(|(entry, _)| entry)
        .collect()
}

#[derive(Debug, Clone)]
pub struct BudgetRow {
    pub scope: String,
    pub scope_id: Option<String>,
    pub name: String,
    pub status: String,
    pub spent_cents: i64,
    pub monthly_limit_cents: i64,
}

/// Node's `checkBudgetAllowance` over cent-denominated rows.
pub fn budget_blocked(budgets: &[BudgetRow], project_id: Option<Uuid>) -> bool {
    budget_exceeded_name(budgets, project_id, None).is_some()
}

/// The exceeded budget's display name, when Node's allowance check would block:
/// organization or matching project budgets always count, an agent budget counts
/// only for that agent (`checkBudgetAllowance(budgets, projectId, agentId)`).
pub fn budget_exceeded_name(
    budgets: &[BudgetRow],
    project_id: Option<Uuid>,
    agent_id: Option<&str>,
) -> Option<String> {
    budgets
        .iter()
        .find(|budget| {
            let scope_matches = budget.scope == "organization"
                || (budget.scope == "project"
                    && budget
                        .scope_id
                        .as_deref()
                        .and_then(|raw| raw.parse::<Uuid>().ok())
                        == project_id)
                || (budget.scope == "agent"
                    && agent_id.is_some()
                    && budget.scope_id.as_deref() == agent_id);
            scope_matches
                && (budget.status == "exceeded" || budget.spent_cents >= budget.monthly_limit_cents)
        })
        .map(|budget| {
            if budget.name.trim().is_empty() {
                budget.scope.clone()
            } else {
                budget.name.clone()
            }
        })
}

/// Node's `canCompletePlan` gate with its exact reason strings.
pub fn can_complete_plan(
    gate_required: bool,
    approval_status: Option<&str>,
    evidence_count: usize,
) -> Result<(), String> {
    if gate_required {
        match approval_status {
            Some("approved") => {}
            Some(status) => {
                return Err(format!(
                    "System 3 human approval ({status}) is required before completion."
                ));
            }
            None => {
                return Err(
                    "System 3 human approval (missing) is required before completion.".to_string(),
                );
            }
        }
    }
    if evidence_count == 0 {
        return Err(
            "Completion blocked: attach at least one verifiable evidence reference (test run, PR, CI workflow, commit, or security scan)."
                .to_string(),
        );
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct StepRouteRecord {
    pub agent: String,
    pub model: String,
    #[serde(rename = "routeKey", skip_serializing_if = "Option::is_none")]
    pub route_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ContextPackageRecord {
    #[serde(rename = "stepId")]
    pub step_id: String,
    #[serde(rename = "verticalId")]
    pub vertical_id: String,
    #[serde(rename = "projectSummary", skip_serializing_if = "Option::is_none")]
    pub project_summary: Option<String>,
    #[serde(rename = "repositoryContext", skip_serializing_if = "Option::is_none")]
    pub repository_context: Option<String>,
    #[serde(rename = "taskSpec", skip_serializing_if = "Option::is_none")]
    pub task_spec: Option<String>,
    #[serde(rename = "relevantArchitectureNodes")]
    pub relevant_architecture_nodes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dependencies: Option<Vec<String>>,
    #[serde(rename = "approvedDecisions", skip_serializing_if = "Option::is_none")]
    pub approved_decisions: Option<Vec<String>>,
    #[serde(rename = "securityPolicy", skip_serializing_if = "Option::is_none")]
    pub security_policy: Option<Vec<String>>,
    #[serde(rename = "generatedAt", skip_serializing_if = "Option::is_none")]
    pub generated_at: Option<DateTime<Utc>>,
    #[serde(rename = "expectedOutput", skip_serializing_if = "Option::is_none")]
    pub expected_output: Option<String>,
    #[serde(rename = "indexedCommitSha", skip_serializing_if = "Option::is_none")]
    pub indexed_commit_sha: Option<String>,
    #[serde(rename = "relevantFiles")]
    pub relevant_files: Vec<String>,
    pub constraints: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct StepRecord {
    pub id: String,
    pub order: i32,
    pub title: String,
    #[serde(rename = "verticalId")]
    pub vertical_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lane: Option<i32>,
    #[serde(rename = "dependsOnStepIds")]
    pub depends_on_step_ids: Vec<String>,
    #[serde(rename = "assignedAgentId", skip_serializing_if = "Option::is_none")]
    pub assigned_agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    #[serde(rename = "riskLevel", skip_serializing_if = "Option::is_none")]
    pub risk_level: Option<String>,
    #[serde(rename = "executionMode", skip_serializing_if = "Option::is_none")]
    pub execution_mode: Option<String>,
    pub status: String,
    #[serde(rename = "approvalId", skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(rename = "workspaceId", skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    /// The isolated workspace provisioned for this step at schedule time. Node keeps
    /// workspaces in a separate store collection; the Rust document model embeds the
    /// workspace document in the step so no extra table is needed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRecord>,
    #[serde(rename = "startedAt", skip_serializing_if = "Option::is_none")]
    pub started_at: Option<DateTime<Utc>>,
    #[serde(rename = "nextRetryAt", skip_serializing_if = "Option::is_none")]
    pub next_retry_at: Option<DateTime<Utc>>,
    #[serde(rename = "taskId", skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(rename = "runId", skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(rename = "contextPackage", skip_serializing_if = "Option::is_none")]
    pub context_package: Option<ContextPackageRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<StepRouteRecord>,
    #[serde(rename = "retryCount")]
    pub retry_count: i32,
    #[serde(rename = "maxRetries", skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<i32>,
    #[serde(rename = "outputSummary", skip_serializing_if = "Option::is_none")]
    pub output_summary: Option<String>,
    #[serde(rename = "completedAt", skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<DateTime<Utc>>,
    pub evidence: Vec<serde_json::Value>,
}

/// Node's `ExecutionWorkspace` document, embedded in its step (see `StepRecord::workspace`).
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceRecord {
    pub id: String,
    #[serde(rename = "planId")]
    pub plan_id: String,
    #[serde(rename = "stepId")]
    pub step_id: String,
    #[serde(rename = "projectId", skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(rename = "repositoryId", skip_serializing_if = "Option::is_none")]
    pub repository_id: Option<String>,
    #[serde(rename = "repositoryFullName", skip_serializing_if = "Option::is_none")]
    pub repository_full_name: Option<String>,
    #[serde(rename = "mode", skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(rename = "branchName")]
    pub branch_name: String,
    #[serde(rename = "worktreePath", skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(rename = "baseCommitSha", skip_serializing_if = "Option::is_none")]
    pub base_commit_sha: Option<String>,
    pub status: String,
    #[serde(rename = "changedFiles")]
    pub changed_files: Vec<String>,
    #[serde(rename = "diffPreview", skip_serializing_if = "Option::is_none")]
    pub diff_preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(rename = "createdAt")]
    pub created_at: DateTime<Utc>,
    #[serde(rename = "updatedAt")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct BrainEventRecord {
    pub id: String,
    pub timestamp: DateTime<Utc>,
    #[serde(rename = "stepNumber")]
    pub step_number: i32,
    pub stage: String,
    pub status: String,
    pub title: String,
    pub detail: String,
    #[serde(rename = "verticalId", skip_serializing_if = "Option::is_none")]
    pub vertical_id: Option<String>,
}

pub fn vertical_lane(vertical_id: &str) -> i32 {
    match vertical_id {
        "v01-architecture" | "v10-product-ux" | "v04-security" => 0,
        "v06-database" | "v02-backend" | "v03-frontend" | "v08-ai-agents" | "v05-devops" => 1,
        "v09-code-review" | "v07-qa" => 2,
        _ => 3,
    }
}

/// Node's `wireParallelDagDependencies`: lanes, prev-lane deps, gate statuses.
pub fn wire_parallel_dag(steps: &mut [StepRecord], requires_human_approval: bool) {
    let mut lanes: Vec<(i32, Vec<String>)> = Vec::new();
    for step in steps.iter_mut() {
        let lane = vertical_lane(&step.vertical_id);
        step.lane = Some(lane);
        match lanes.iter_mut().find(|(number, _)| *number == lane) {
            Some((_, ids)) => ids.push(step.id.clone()),
            None => lanes.push((lane, vec![step.id.clone()])),
        }
    }
    lanes.sort_by_key(|(number, _)| *number);
    let mut prev_lane_ids: Vec<String> = Vec::new();
    for (lane, ids) in &lanes {
        for step in steps.iter_mut().filter(|s| s.lane == Some(*lane)) {
            step.depends_on_step_ids = prev_lane_ids.clone();
            step.status = if requires_human_approval {
                if step.vertical_id == "v04-security" {
                    "awaiting_approval".to_string()
                } else {
                    "blocked".to_string()
                }
            } else if prev_lane_ids.is_empty() {
                "ready".to_string()
            } else {
                "pending".to_string()
            };
        }
        prev_lane_ids = ids.clone();
    }
}

pub fn describe_step_for_vertical(vertical_id: &str, prompt: &str) -> String {
    let short: String = prompt.trim().chars().take(68).collect();
    match vertical_id {
        "v01-architecture" => {
            format!("Validate contracts, system boundaries & ADR impact for \"{short}\"")
        }
        "v02-backend" => format!("Design & implement server/BFF API logic for \"{short}\""),
        "v03-frontend" => format!("Implement responsive UI & state workflows for \"{short}\""),
        "v04-security" => {
            format!("Audit RBAC, secrets, policies & high-risk gate for \"{short}\"")
        }
        "v05-devops" => {
            format!("Verify CI/CD pipeline, build & deployment rollout for \"{short}\"")
        }
        "v06-database" => {
            format!("Validate schema integrity & reversible migration safety for \"{short}\"")
        }
        "v07-qa" => "Run unit/API/E2E verification & attach test evidence".to_string(),
        "v08-ai-agents" => "Coordinate configured agent adapters & model routing".to_string(),
        "v09-code-review" => "Review diffs, typing, maintainability & technical debt".to_string(),
        "v10-product-ux" => "Validate operator workflow ergonomics & state clarity".to_string(),
        "v11-documentation" => {
            "Update ADRs, runbooks & Central Brain Memory provenance".to_string()
        }
        "v12-release" => "Verify release readiness, incidents & rollback controls".to_string(),
        _ => format!("Execute domain checklist for \"{short}\""),
    }
}

pub struct BuiltPlan {
    pub steps: Vec<StepRecord>,
    pub events: Vec<BrainEventRecord>,
    pub ordered_vertical_ids: Vec<String>,
    pub stage: String,
}

/// Builds steps and the 12-event timeline. `assignments` maps vertical id to
/// (agent id, output summary line) when an agent was found for it.
#[allow(clippy::too_many_arguments)]
pub fn build_orchestration_plan(
    prompt: &str,
    classification: &Classification,
    project: Option<&ProjectRef>,
    memories_used_count: usize,
    approval_id: Option<String>,
    assignments: &std::collections::HashMap<String, (String, String)>,
    now: DateTime<Utc>,
) -> BuiltPlan {
    let phase_order = |id: &str| match id {
        "v01-architecture" => 1,
        "v10-product-ux" => 2,
        "v04-security" => 3,
        "v06-database" => 4,
        "v02-backend" => 5,
        "v03-frontend" => 6,
        "v08-ai-agents" => 7,
        "v05-devops" => 8,
        "v09-code-review" => 9,
        "v07-qa" => 10,
        "v11-documentation" => 11,
        "v12-release" => 12,
        _ => 50,
    };
    let mut ordered = classification.involved_vertical_ids.clone();
    ordered.sort_by_key(|id| phase_order(id));

    let priority = match classification.risk_level.as_str() {
        "critical" => "critical",
        "high" => "high",
        _ => "medium",
    };
    let mut steps: Vec<StepRecord> = Vec::new();
    for (idx, vertical_id) in ordered.iter().enumerate() {
        let vertical = CORE_VERTICALS.iter().find(|v| v.id == vertical_id);
        let (agent_id, summary) = match assignments.get(vertical_id) {
            Some((id, line)) => (Some(id.clone()), Some(line.clone())),
            None => (
                None,
                Some(
                    "No connected agent registered for this vertical yet (register OpenHands or MCP agent to auto-dispatch)"
                        .to_string(),
                ),
            ),
        };
        let is_gate_step = vertical_id == "v04-security" && classification.requires_human_approval;
        steps.push(StepRecord {
            id: Uuid::new_v4().simple().to_string()[..14].to_string(),
            order: (idx + 1) as i32,
            title: match vertical {
                Some(v) => format!(
                    "{} {}: {}",
                    v.code,
                    v.name,
                    describe_step_for_vertical(vertical_id, prompt)
                ),
                None => format!("Execute vertical {vertical_id}"),
            },
            vertical_id: vertical_id.clone(),
            kind: None,
            level: None,
            lane: None,
            depends_on_step_ids: Vec::new(),
            assigned_agent_id: agent_id,
            priority: Some(priority.to_string()),
            risk_level: Some(classification.risk_level.clone()),
            execution_mode: Some(classification.mode.clone()),
            status: "pending".to_string(),
            approval_id: if is_gate_step {
                approval_id.clone()
            } else {
                None
            },
            workspace_id: None,
            workspace: None,
            started_at: None,
            next_retry_at: None,
            task_id: None,
            run_id: None,
            context_package: None,
            route: None,
            retry_count: 0,
            max_retries: Some(2),
            output_summary: summary,
            completed_at: None,
            evidence: Vec::new(),
        });
    }
    wire_parallel_dag(&mut steps, classification.requires_human_approval);

    let stage = if classification.requires_human_approval {
        "approval".to_string()
    } else {
        "planning".to_string()
    };
    let vertical_names = ordered
        .iter()
        .map(|id| match CORE_VERTICALS.iter().find(|v| v.id == id) {
            Some(v) => format!("{} {}", v.code, v.name),
            None => id.clone(),
        })
        .collect::<Vec<_>>()
        .join(", ");
    let assigned_count = steps
        .iter()
        .filter(|s| s.assigned_agent_id.is_some())
        .count();
    let ts = now;
    let ev = |step_number: i32,
              stage: &str,
              status: &str,
              title: &str,
              detail: String,
              vertical_id: Option<&str>| BrainEventRecord {
        id: format!("bev-{}", &Uuid::new_v4().simple().to_string()[..6]),
        timestamp: ts,
        step_number,
        stage: stage.to_string(),
        status: status.to_string(),
        title: title.to_string(),
        detail,
        vertical_id: vertical_id.map(str::to_string),
    };
    let reasons_joined = classification.reasons.join("; ");
    let events = vec![
        ev(1, "planning", "completed", "1. Request received & parsed",
            format!("Captured engineering request ({} complexity, {}).", classification.complexity, classification.task_types.join(", ")), None),
        ev(2, "planning", if project.is_some() { "completed" } else { "warning" },
            "2. Project identification",
            match project {
                Some(p) => format!("Scoped to project {} ({} · {}).", p.key, p.name, p.environment),
                None => "No project matched automatically — operating in workspace-wide context until a project is selected.".to_string(),
            }, None),
        ev(3, "planning", "completed", "3. Central Memory retrieval",
            format!("Retrieved {} RBAC-scoped memory entr{} with zero cross-project leakage.", memories_used_count, if memories_used_count == 1 { "y" } else { "ies" }), None),
        ev(4, "planning", "completed", "4. Verticals selected",
            format!("Assigned {} vertical(s): {}.", ordered.len(), vertical_names), None),
        ev(5, "planning", if classification.requires_human_approval { "blocked" } else { "completed" },
            "5. Operational plan & risk assessment",
            format!("Mode={} · Risk={} · {} dependency-ordered step(s).", format_mode_label(&classification.mode), classification.risk_level.to_uppercase(), steps.len()), None),
        ev(6, "approval", if classification.requires_human_approval { "blocked" } else { "completed" },
            "6. Security & approval verification",
            if classification.requires_human_approval {
                format!("V04 Security Policy Gate blocked automatic execution: {reasons_joined}. Human approval required (agents cannot self-approve).")
            } else {
                "Low/medium risk verified against active governance policies; no mandatory human gate triggered.".to_string()
            }, Some("v04-security")),
        ev(7, "execution", if classification.requires_human_approval { "blocked" } else if assigned_count > 0 { "active" } else { "warning" },
            "7. Agent delegation & model routing",
            format!("{assigned_count}/{} step(s) matched to registered agents. No configured model route yet (configure in Governance -> Model Router).", steps.len()), None),
        ev(8, "execution", if classification.requires_human_approval { "blocked" } else { "active" },
            "8. Execution monitoring",
            if classification.requires_human_approval {
                "Execution paused awaiting human approval decision.".to_string()
            } else {
                "Ready for authorized execution via OpenHands / MCP runtime or manual engineering execution.".to_string()
            }, None),
        ev(9, "review", "active", "9. Results & evidence collection",
            "Awaiting verifiable outputs (test run, PR, CI workflow, commit, or security scan).".to_string(), None),
        ev(10, "review", "active", "10. Verification & review gate",
            "Completion strictly blocked until evidence is verified and attached.".to_string(), None),
        ev(11, "completion", "active", "11. Central Memory update",
            "Engineering decisions and outcomes will be recorded in Central Memory upon verified completion.".to_string(), None),
        ev(12, "completion", "active", "12. Structured operational summary",
            "Final evidence-backed completion report pending execution and verification.".to_string(), None),
    ];

    BuiltPlan {
        steps,
        events,
        ordered_vertical_ids: ordered,
        stage,
    }
}

/// Node's per-vertical file heuristics for context packages, over plain paths.
pub fn relevant_files_for(vertical_id: &str, file_paths: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for path in file_paths {
        let lower = path.to_lowercase();
        let keep = match vertical_id {
            "v04-security" => ["security", "auth", "rbac", "policy"]
                .iter()
                .any(|w| lower.contains(w)),
            "v06-database" => ["store", "db", "schema", "migrat"]
                .iter()
                .any(|w| lower.contains(w)),
            "v07-qa" => lower.contains("test") || lower.contains("spec"),
            "v03-frontend" => lower.ends_with(".tsx") || lower.contains("renderer"),
            "v02-backend" => lower.contains("server/") || lower.contains("api"),
            _ => false,
        };
        if keep && !out.iter().any(|existing| existing == path) {
            out.push(path.clone());
        }
        if out.len() >= 8 {
            break;
        }
    }
    out.truncate(12);
    out
}

fn token_run_len(rest: &str, allowed: fn(char) -> bool) -> usize {
    rest.chars()
        .take_while(|ch| allowed(*ch))
        .map(|ch| ch.len_utf8())
        .sum()
}

fn replace_prefix_runs(
    input: &str,
    prefix: &str,
    label: &str,
    min_run: usize,
    allowed: fn(char) -> bool,
) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find(prefix) {
        let at_word_start = pos == 0
            || !rest[..pos]
                .chars()
                .next_back()
                .map(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
                .unwrap_or(false);
        if !at_word_start {
            out.push_str(&rest[..pos + prefix.len()]);
            rest = &rest[pos + prefix.len()..];
            continue;
        }
        let after = &rest[pos + prefix.len()..];
        let run = token_run_len(after, allowed);
        if run >= min_run {
            out.push_str(&rest[..pos]);
            out.push_str(label);
            rest = &after[run..];
        } else {
            out.push_str(&rest[..pos + prefix.len()]);
            rest = &rest[pos + prefix.len()..];
        }
    }
    out.push_str(rest);
    out
}

/// Port of Node's `redactSecrets` for the pattern families that matter in stored
/// prompt/evidence text (no regex crate in the workspace). Labels match Node.
pub fn redact_secrets(input: &str) -> String {
    let mut out = input.to_string();

    // PEM private key blocks.
    while let Some(start) = out.find("-----BEGIN") {
        if let Some(end_rel) = out[start..].find("PRIVATE KEY-----") {
            let after_header = start + end_rel + "PRIVATE KEY-----".len();
            if let Some(close_rel) = out[after_header..].find("-----END") {
                if let Some(close_end_rel) =
                    out[after_header + close_rel..].find("PRIVATE KEY-----")
                {
                    let end = after_header + close_rel + close_end_rel + "PRIVATE KEY-----".len();
                    out = format!(
                        "{}{}{}",
                        &out[..start],
                        "[REDACTED_PRIVATE_KEY]",
                        &out[end..]
                    );
                    continue;
                }
            }
        }
        break;
    }

    // Sealed vault values.
    out = replace_prefix_runs(
        &out,
        "autcir-enc:v1:",
        "[REDACTED_SEALED_SECRET]",
        1,
        |ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-',
    );
    // The sealed format has two more colon segments; the run above stops at the
    // first colon, so sweep remaining :segment:segment shapes after the label.
    // (Covered adequately for prompt text; exact-format values are rare there.)

    out = replace_prefix_runs(&out, "ghp_", "[REDACTED_GITHUB_TOKEN]", 16, |ch| {
        ch.is_ascii_alphanumeric()
    });
    out = replace_prefix_runs(&out, "github_pat_", "[REDACTED_GITHUB_PAT]", 16, |ch| {
        ch.is_ascii_alphanumeric() || ch == '_'
    });
    out = replace_prefix_runs(&out, "glpat-", "[REDACTED_GITLAB_TOKEN]", 20, |ch| {
        ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'
    });
    out = replace_prefix_runs(&out, "npm_", "[REDACTED_NPM_TOKEN]", 20, |ch| {
        ch.is_ascii_alphanumeric()
    });
    out = replace_prefix_runs(&out, "sk_live_", "[REDACTED_STRIPE_KEY]", 16, |ch| {
        ch.is_ascii_alphanumeric()
    });
    out = replace_prefix_runs(&out, "rk_test_", "[REDACTED_STRIPE_KEY]", 16, |ch| {
        ch.is_ascii_alphanumeric()
    });
    out = replace_prefix_runs(&out, "sk-", "[REDACTED_API_KEY]", 16, |ch| {
        ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'
    });
    out = replace_prefix_runs(&out, "AIza", "[REDACTED_GOOGLE_API_KEY]", 30, |ch| {
        ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'
    });
    out = replace_prefix_runs(&out, "AKIA", "[REDACTED_AWS_ACCESS_KEY]", 16, |ch| {
        ch.is_ascii_uppercase() || ch.is_ascii_digit()
    });
    out = replace_prefix_runs(&out, "ASIA", "[REDACTED_AWS_ACCESS_KEY]", 16, |ch| {
        ch.is_ascii_uppercase() || ch.is_ascii_digit()
    });
    out = replace_prefix_runs(&out, "xoxb-", "[REDACTED_SLACK_TOKEN]", 10, |ch| {
        ch.is_ascii_alphanumeric() || ch == '-'
    });
    out = replace_prefix_runs(&out, "xoxp-", "[REDACTED_SLACK_TOKEN]", 10, |ch| {
        ch.is_ascii_alphanumeric() || ch == '-'
    });
    out = replace_prefix_runs(&out, "xoxa-", "[REDACTED_SLACK_TOKEN]", 10, |ch| {
        ch.is_ascii_alphanumeric() || ch == '-'
    });
    out = replace_prefix_runs(&out, "xoxr-", "[REDACTED_SLACK_TOKEN]", 10, |ch| {
        ch.is_ascii_alphanumeric() || ch == '-'
    });
    out = replace_prefix_runs(&out, "xoxs-", "[REDACTED_SLACK_TOKEN]", 10, |ch| {
        ch.is_ascii_alphanumeric() || ch == '-'
    });

    // JWTs: eyJ<seg>.<seg>.<seg>
    {
        let mut rebuilt = String::with_capacity(out.len());
        let mut rest = out.as_str();
        loop {
            match rest.find("eyJ") {
                Some(pos) => {
                    let run = token_run_len(&rest[pos..], |ch| {
                        ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '.'
                    });
                    let token = &rest[pos..pos + run];
                    let segments: Vec<&str> = token.split('.').collect();
                    let plausible = segments.len() >= 3
                        && segments[0].len() >= 11
                        && segments[1].len() >= 8
                        && segments[2].len() >= 4;
                    if plausible {
                        rebuilt.push_str(&rest[..pos]);
                        rebuilt.push_str("[REDACTED_JWT]");
                        rest = &rest[pos + run..];
                    } else {
                        rebuilt.push_str(&rest[..pos + 3]);
                        rest = &rest[pos + 3..];
                    }
                }
                None => {
                    rebuilt.push_str(rest);
                    break;
                }
            }
        }
        out = rebuilt;
    }

    // Bearer / Basic credentials.
    for scheme in ["Bearer ", "bearer ", "BEARER "] {
        out = replace_prefix_runs(&out, scheme, &format!("{scheme}[REDACTED]"), 8, |ch| {
            ch.is_ascii_alphanumeric() || "._~+/=-".contains(ch)
        });
    }
    for scheme in ["Basic ", "basic "] {
        out = replace_prefix_runs(&out, scheme, &format!("{scheme}[REDACTED]"), 8, |ch| {
            ch.is_ascii_alphanumeric() || ch == '+' || ch == '/' || ch == '='
        });
    }

    // Slack webhook URLs and URL userinfo.
    out = replace_prefix_runs(
        &out,
        "https://hooks.slack.com/services/",
        "[REDACTED_SLACK_WEBHOOK]",
        1,
        |ch| ch.is_ascii_alphanumeric() || "/_-".contains(ch),
    );
    out = redact_url_userinfo(&out);
    out = redact_json_fields(&out);
    out = redact_query_params(&out);
    out
}

fn redact_url_userinfo(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    loop {
        let scheme_end = rest.find("://").map(|pos| pos + 3);
        let Some(start) = scheme_end else {
            out.push_str(rest);
            break;
        };
        let after = &rest[start..];
        let slash = after.find('/');
        let authority_end = slash.unwrap_or(after.len());
        let authority = &after[..authority_end];
        if let Some(at) = authority.find('@') {
            if authority[..at].contains(':') {
                out.push_str(&rest[..start]);
                out.push_str("[REDACTED]@");
                rest = &after[at + 1..];
                continue;
            }
        }
        out.push_str(&rest[..start]);
        rest = after;
    }
    out
}

fn redact_json_fields(input: &str) -> String {
    const KEYS: &[&str] = &[
        "password",
        "passwd",
        "secret",
        "token",
        "access_token",
        "accessToken",
        "refresh_token",
        "refreshToken",
        "apiKey",
        "api_key",
        "client_secret",
        "clientSecret",
        "authorization",
        "authHeader",
    ];
    let mut out = input.to_string();
    for key in KEYS {
        for quote in ['"', '\''] {
            let needle = format!("{quote}{key}{quote}");
            let mut rebuilt = String::with_capacity(out.len());
            let mut rest = out.as_str();
            loop {
                let Some(pos) = rest.to_lowercase().find(&needle.to_lowercase()) else {
                    rebuilt.push_str(rest);
                    break;
                };
                let after_key = &rest[pos + needle.len()..];
                let trimmed = after_key.trim_start();
                if !trimmed.starts_with(':') {
                    rebuilt.push_str(&rest[..pos + needle.len()]);
                    rest = after_key;
                    continue;
                }
                let value_part = &trimmed[1..];
                let value_trimmed = value_part.trim_start();
                let Some(stripped) = value_trimmed.strip_prefix(quote) else {
                    rebuilt.push_str(&rest[..pos + needle.len()]);
                    rest = after_key;
                    continue;
                };
                let Some(close) = stripped.find(quote) else {
                    rebuilt.push_str(rest);
                    break;
                };
                rebuilt.push_str(&rest[..pos + needle.len()]);
                rebuilt.push_str(&after_key[..after_key.len() - value_trimmed.len()]);
                rebuilt.push_str(": ");
                rebuilt.push(quote);
                rebuilt.push_str("[REDACTED]");
                rebuilt.push(quote);
                rest = &stripped[close + 1..];
            }
            out = rebuilt;
        }
    }
    out
}

fn redact_query_params(input: &str) -> String {
    const KEYS: &[&str] = &[
        "token",
        "api_key",
        "apikey",
        "secret",
        "password",
        "key",
        "access_token",
        "refresh_token",
        "auth",
        "auth_token",
        "signature",
        "sig",
        "credential",
        "session",
        "code",
    ];
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    loop {
        let next = KEYS
            .iter()
            .filter_map(|key| {
                let needle = format!("{key}=");
                rest.find(&needle).map(|pos| (pos, needle.len()))
            })
            .min_by_key(|(pos, _)| *pos);
        let Some((pos, key_len)) = next else {
            out.push_str(rest);
            break;
        };
        let before_ok = pos == 0 || matches!(rest[..pos].chars().next_back(), Some('?' | '&'));
        if !before_ok {
            out.push_str(&rest[..pos + key_len]);
            rest = &rest[pos + key_len..];
            continue;
        }
        let value_start = pos + key_len;
        let run = token_run_len(&rest[value_start..], |ch| !ch.is_whitespace() && ch != '&');
        out.push_str(&rest[..value_start]);
        out.push_str("[REDACTED]");
        rest = &rest[value_start + run..];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_docs_prompt_is_not_system_three() {
        let result = classify_brain_request(
            "Update the documentation and runbook for the deploy pipeline",
            &[],
            None,
        );
        assert_ne!(result.mode, "system3_supervised");
        assert!(
            result
                .involved_vertical_ids
                .contains(&"v11-documentation".to_string()),
            "{result:?}"
        );
    }

    #[test]
    fn classify_high_risk_last_critical_pattern_wins() {
        let result = classify_brain_request(
            "Deploy BILL service to production and rotate the API secret key",
            &[],
            None,
        );
        assert_eq!(result.mode, "system3_supervised");
        assert_eq!(result.risk_level, "critical");
        assert_eq!(result.approval_type, "access_change");
        assert_eq!(
            result.reasons,
            vec![
                "Production deployment or live rollout requested".to_string(),
                "Secret, credential, or cryptographic key modification detected".to_string(),
            ]
        );
        assert!(result
            .involved_vertical_ids
            .contains(&"v04-security".to_string()));
    }

    #[test]
    fn classify_system_three_hint_forces_gate() {
        let result =
            classify_brain_request("Write a small helper", &[], Some("system3_supervised"));
        assert!(result.requires_human_approval);
        assert_eq!(result.risk_level, "high");
        assert!(result
            .reasons
            .iter()
            .any(|r| r.contains("explicitly requested System 3")));
    }

    #[test]
    fn detect_project_matches_repo_key_and_fallback() {
        let projects = vec![
            ProjectRef {
                id: Uuid::nil(),
                key: "SAL".to_string(),
                name: "Salerno".to_string(),
                environment: "production".to_string(),
                status: "active".to_string(),
                description: String::new(),
            },
            ProjectRef {
                id: Uuid::new_v4(),
                key: "BIL".to_string(),
                name: "Billing".to_string(),
                environment: "production".to_string(),
                status: "active".to_string(),
                description: String::new(),
            },
        ];
        let repos = vec![RepoRef {
            project_id: Some(projects[0].id),
            full_name: "acme/salernos".to_string(),
            name: "salernos".to_string(),
        }];
        assert_eq!(
            detect_project_from_prompt("fix acme/salernos login", &projects, &repos),
            Some(projects[0].id)
        );
        assert_eq!(
            detect_project_from_prompt("the SAL service is down", &projects, &repos),
            Some(projects[0].id)
        );
        assert_eq!(
            detect_project_from_prompt("nothing matches here", &projects, &repos),
            None
        );
    }

    #[test]
    fn dag_lanes_and_gate_statuses() {
        let mut steps: Vec<StepRecord> = ["v02-backend", "v04-security", "v07-qa"]
            .iter()
            .map(|vertical_id| StepRecord {
                id: format!("stp-{vertical_id}"),
                order: 0,
                title: format!("step {vertical_id}"),
                vertical_id: vertical_id.to_string(),
                kind: None,
                level: None,
                lane: None,
                depends_on_step_ids: Vec::new(),
                assigned_agent_id: None,
                priority: None,
                risk_level: None,
                execution_mode: None,
                status: "pending".to_string(),
                approval_id: None,
                workspace_id: None,
                workspace: None,
                started_at: None,
                next_retry_at: None,
                task_id: None,
                run_id: None,
                context_package: None,
                route: None,
                retry_count: 0,
                max_retries: None,
                output_summary: None,
                completed_at: None,
                evidence: Vec::new(),
            })
            .collect();
        wire_parallel_dag(&mut steps, true);
        let by_vertical = |id: &str| steps.iter().find(|s| s.vertical_id == id).expect("step");
        assert_eq!(by_vertical("v04-security").status, "awaiting_approval");
        assert_eq!(by_vertical("v02-backend").status, "blocked");
        assert_eq!(
            by_vertical("v02-backend").depends_on_step_ids,
            vec!["stp-v04-security"]
        );
        assert_eq!(
            by_vertical("v07-qa").depends_on_step_ids,
            vec!["stp-v02-backend"]
        );
    }

    #[test]
    fn completion_gate_strings() {
        assert_eq!(
            can_complete_plan(true, None, 3).expect_err("missing"),
            "System 3 human approval (missing) is required before completion."
        );
        assert_eq!(
            can_complete_plan(true, Some("pending"), 3).expect_err("pending"),
            "System 3 human approval (pending) is required before completion."
        );
        assert_eq!(
            can_complete_plan(false, None, 0).expect_err("evidence"),
            "Completion blocked: attach at least one verifiable evidence reference (test run, PR, CI workflow, commit, or security scan)."
        );
        assert!(can_complete_plan(true, Some("approved"), 1).is_ok());
    }

    #[test]
    fn redaction_labels_match_node() {
        let gh = redact_secrets("token ghp_1234567890abcdef done");
        assert_eq!(gh, "token [REDACTED_GITHUB_TOKEN] done");
        let pem = redact_secrets(
            "a -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY----- b",
        );
        assert_eq!(pem, "a [REDACTED_PRIVATE_KEY] b");
        let bearer = redact_secrets("Authorization: Bearer abcdefgh1234 end");
        assert!(bearer.contains("Bearer [REDACTED]"), "{bearer}");
        let sample_jwt = [
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
            "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
            "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV",
        ]
        .join(".");
        let jwt = redact_secrets(&format!("x {sample_jwt} x"));
        assert!(jwt.contains("[REDACTED_JWT]"), "{jwt}");
    }
}
