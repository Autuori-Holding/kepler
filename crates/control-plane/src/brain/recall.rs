//! Scoped SQL recall over the Brain memory layers.
//!
//! PostgreSQL full-text search (`ts_rank_cd` over generated `search_tsv` columns) is the
//! primary match. Token substring matching is the deterministic fallback, and score also
//! weighs confidence, scope specificity, project/vertical preference and recency.
//! Visibility mirrors `brain/prompt.rs`: organization, owner, project, the project's team
//! and, when named, the agent.

use std::collections::HashSet;

use axum::{extract::State, http::HeaderMap, routing::post, Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{PgPool, Row};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    api::guards, brain::plan_engine::MemoryCandidate, error::ApiError,
    governance::can_access_project_id, state::AppState,
};

const DEFAULT_LIMIT: usize = 10;
const MAX_LIMIT: usize = 50;
const DEFAULT_MAX_CHARS: usize = 4_000;
const MIN_MAX_CHARS: usize = 200;
const MAX_MAX_CHARS: usize = 20_000;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct RecallRequest {
    #[serde(default)]
    pub query: String,
    #[serde(rename = "projectId", default)]
    pub project_id: Option<Uuid>,
    #[serde(rename = "agentId", default)]
    pub agent_id: Option<Uuid>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(rename = "maxChars", default)]
    pub max_chars: Option<usize>,
    #[serde(rename = "memoryTypes", default)]
    pub memory_types: Vec<String>,
    /// Preferred verticals boost ranking without excluding general memory.
    #[serde(rename = "verticalIds", default)]
    pub vertical_ids: Vec<String>,
    /// Strict vertical filter when set.
    #[serde(default)]
    pub vertical: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(rename = "factTypes", default)]
    pub fact_types: Vec<String>,
    #[serde(rename = "includeMemories", default = "default_true")]
    pub include_memories: bool,
    #[serde(rename = "includeObservations", default = "default_true")]
    pub include_observations: bool,
    #[serde(rename = "includeMentalModels", default = "default_true")]
    pub include_mental_models: bool,
    #[serde(rename = "includeStale", default)]
    pub include_stale: bool,
}

impl Default for RecallRequest {
    fn default() -> Self {
        Self {
            query: String::new(),
            project_id: None,
            agent_id: None,
            limit: None,
            max_chars: None,
            memory_types: Vec::new(),
            vertical_ids: Vec::new(),
            vertical: None,
            tags: Vec::new(),
            fact_types: Vec::new(),
            include_memories: true,
            include_observations: true,
            include_mental_models: true,
            include_stale: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, Default)]
pub struct RecallCitation {
    pub id: Uuid,
    /// `memory`, `observation` or `mental_model`.
    pub source: String,
    pub title: String,
    pub content: String,
    pub score: f64,
    pub version: i32,
    pub stale: bool,
    #[serde(rename = "memoryType", skip_serializing_if = "Option::is_none")]
    pub memory_type: Option<String>,
    #[serde(rename = "factType", skip_serializing_if = "Option::is_none")]
    pub fact_type: Option<String>,
    #[serde(rename = "projectId", skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    #[serde(rename = "verticalId", skip_serializing_if = "Option::is_none")]
    pub vertical_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(rename = "proofCount", skip_serializing_if = "Option::is_none")]
    pub proof_count: Option<i32>,
    #[serde(rename = "sourceEntryIds", default)]
    pub source_entry_ids: Vec<Uuid>,
    #[serde(rename = "sourceEntryVersions", default)]
    pub source_entry_versions: Vec<i32>,
    #[serde(rename = "lastRefreshedAt", skip_serializing_if = "Option::is_none")]
    pub last_refreshed_at: Option<DateTime<Utc>>,
    #[serde(rename = "lastMemorySeenAt", skip_serializing_if = "Option::is_none")]
    pub last_memory_seen_at: Option<DateTime<Utc>>,
    #[serde(rename = "isFresh", skip_serializing_if = "Option::is_none")]
    pub is_fresh: Option<bool>,
    #[serde(rename = "updatedAt")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct RecallResponse {
    pub query: String,
    #[serde(rename = "projectId", skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    pub citations: Vec<RecallCitation>,
    #[serde(rename = "usedChars")]
    pub used_chars: usize,
    #[serde(rename = "maxChars")]
    pub max_chars: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct RecallVisibility {
    pub privileged: bool,
    pub accessible: HashSet<Uuid>,
}

/// Same freshness rule used by recall, mental models and prompt injection.
pub fn model_is_fresh(
    last_memory_seen_at: Option<DateTime<Utc>>,
    watermark: Option<DateTime<Utc>>,
) -> bool {
    match watermark {
        None => true,
        Some(watermark) => last_memory_seen_at.is_some_and(|seen| seen >= watermark),
    }
}

pub(crate) fn visibility_clause(alias: &str) -> String {
    format!(
        "(
            ($2::uuid IS NOT NULL AND (
                {alias}.scope IN ('organization', 'owner')
                OR ({alias}.scope = 'project' AND {alias}.project_id = $2)
                OR ({alias}.scope = 'team' AND {alias}.team_id IN (
                    SELECT id FROM project_teams WHERE project_id = $2
                ))
                OR ({alias}.scope = 'agent' AND {alias}.agent_id = $3)
            ))
            OR
            ($2::uuid IS NULL AND (
                {alias}.scope IN ('organization', 'owner')
                OR $4
                OR ({alias}.scope = 'project' AND {alias}.project_id = ANY($5))
                OR ({alias}.scope = 'team' AND {alias}.team_id IN (
                    SELECT id FROM project_teams WHERE project_id = ANY($5)
                ))
                OR ({alias}.scope = 'agent' AND {alias}.agent_id = $3)
            ))
        )"
    )
}

fn query_tokens(query: &str) -> Vec<String> {
    let mut tokens: Vec<String> = query
        .to_lowercase()
        .split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'))
        .filter(|token| token.chars().count() >= 2)
        .map(str::to_string)
        .take(32)
        .collect();
    tokens.sort();
    tokens.dedup();
    tokens
}

fn tags_from_json(value: Value) -> Vec<String> {
    serde_json::from_value(value).unwrap_or_default()
}

fn normalize_request(req: &RecallRequest) -> (usize, usize) {
    let limit = req.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let max_chars = req
        .max_chars
        .unwrap_or(DEFAULT_MAX_CHARS)
        .clamp(MIN_MAX_CHARS, MAX_MAX_CHARS);
    (limit, max_chars)
}

/// Highest memory/observation update watermark visible in the requested scope.
pub async fn memory_watermark(
    pool: &PgPool,
    organization_id: Uuid,
    project_id: Option<Uuid>,
    agent_id: Option<Uuid>,
    visibility: &RecallVisibility,
) -> anyhow::Result<Option<DateTime<Utc>>> {
    let accessible: Vec<Uuid> = visibility.accessible.iter().copied().collect();
    let entry_visibility = visibility_clause("e");
    let observation_visibility = visibility_clause("o");
    let sql = format!(
        "SELECT MAX(ts) FROM (
            SELECT MAX(e.updated_at) AS ts FROM scoped_brain_entries e
            WHERE e.organization_id = $1 AND e.status = 'active' AND {entry_visibility}
            UNION ALL
            SELECT MAX(o.updated_at) AS ts FROM brain_observations o
            WHERE o.organization_id = $1 AND NOT o.stale AND {observation_visibility}
        ) watermarks"
    );
    let watermark: Option<DateTime<Utc>> = sqlx::query_scalar(&sql)
        .bind(organization_id)
        .bind(project_id)
        .bind(agent_id)
        .bind(visibility.privileged)
        .bind(&accessible)
        .fetch_one(pool)
        .await?;
    Ok(watermark)
}

async fn memory_hits(
    pool: &PgPool,
    organization_id: Uuid,
    req: &RecallRequest,
    visibility: &RecallVisibility,
    limit: i64,
) -> anyhow::Result<Vec<RecallCitation>> {
    let accessible: Vec<Uuid> = visibility.accessible.iter().copied().collect();
    let query = req.query.trim();
    let tokens = query_tokens(query);
    let clause = visibility_clause("e");
    let sql = format!(
        "SELECT id, scope, memory_type, vertical, fact_type, title, content, tags, version,
                status, project_id, confidence, source_entry_id, updated_at, score
         FROM (
             SELECT e.id, e.scope,
                    COALESCE(e.memory_type, CASE e.kind
                        WHEN 'decision' THEN 'architecture_decision'
                        WHEN 'lesson' THEN 'lesson_learned'
                        WHEN 'standard' THEN 'security_guardrail'
                        WHEN 'pattern' THEN 'best_practice'
                        WHEN 'runbook' THEN 'runbook_note'
                        WHEN 'preference' THEN 'user_preference'
                        WHEN 'memory' THEN 'agent'
                        ELSE 'operational_knowledge' END) AS memory_type,
                    e.vertical, e.fact_type, e.title, e.content, e.tags, e.version,
                    CASE WHEN e.approved_decision THEN 'approved_decision' ELSE 'active' END AS status,
                    e.project_id, e.confidence, e.source_entry_id, e.updated_at,
                    (
                        CASE WHEN btrim($10) = '' THEN 0.0::float8
                             ELSE ts_rank_cd(e.search_tsv, plainto_tsquery('english', $10))::float8
                        END * 25.0
                        + CASE WHEN cardinality($11::text[]) > 0 THEN (
                            SELECT COUNT(*)::float8 FROM unnest($11::text[]) AS tok
                            WHERE e.title ILIKE '%' || tok || '%'
                               OR e.content ILIKE '%' || tok || '%'
                          ) ELSE 0.0 END * 4.0
                        + CASE WHEN e.approved_decision THEN 10.0 ELSE 0.0 END
                        + e.confidence * 5.0
                        + CASE e.scope
                            WHEN 'agent' THEN 4.0
                            WHEN 'team' THEN 3.0
                            WHEN 'project' THEN 2.0
                            WHEN 'owner' THEN 1.0
                            ELSE 0.0 END
                        + CASE WHEN $2::uuid IS NOT NULL AND e.project_id = $2 THEN 8.0 ELSE 0.0 END
                        + CASE WHEN cardinality($12::text[]) > 0 AND e.vertical = ANY($12::text[])
                               THEN 8.0 ELSE 0.0 END
                        + CASE WHEN cardinality($8::text[]) > 0 AND e.tags ?| $8::text[]
                               THEN 3.0 ELSE 0.0 END
                        + GREATEST(
                            0.0,
                            1.0 - (EXTRACT(EPOCH FROM (now() - e.updated_at)) / 86400.0 / 90.0)
                          ) * 3.0
                    )::float8 AS score
             FROM scoped_brain_entries e
             WHERE e.organization_id = $1
               AND e.status = 'active'
               AND {clause}
               AND (
                   cardinality($6::text[]) = 0
                   OR COALESCE(e.memory_type, CASE e.kind
                        WHEN 'decision' THEN 'architecture_decision'
                        WHEN 'lesson' THEN 'lesson_learned'
                        WHEN 'standard' THEN 'security_guardrail'
                        WHEN 'pattern' THEN 'best_practice'
                        WHEN 'runbook' THEN 'runbook_note'
                        WHEN 'preference' THEN 'user_preference'
                        WHEN 'memory' THEN 'agent'
                        ELSE 'operational_knowledge' END) = ANY($6::text[])
               )
               AND (cardinality($7::text[]) = 0 OR e.fact_type = ANY($7::text[]))
               AND (cardinality($8::text[]) = 0 OR e.tags ?| $8::text[])
               AND ($9::text IS NULL OR e.vertical = $9::text)
         ) ranked
         ORDER BY score DESC, updated_at DESC, id
         LIMIT $13"
    );
    let rows = sqlx::query(&sql)
        .bind(organization_id)
        .bind(req.project_id)
        .bind(req.agent_id)
        .bind(visibility.privileged)
        .bind(&accessible)
        .bind(&req.memory_types)
        .bind(&req.fact_types)
        .bind(&req.tags)
        .bind(req.vertical.as_deref())
        .bind(query)
        .bind(&tokens)
        .bind(&req.vertical_ids)
        .bind(limit)
        .fetch_all(pool)
        .await?;
    let mut hits = Vec::with_capacity(rows.len());
    for row in rows {
        let tags: Value = row.try_get("tags")?;
        hits.push(RecallCitation {
            id: row.try_get("id")?,
            source: "memory".to_string(),
            title: row.try_get("title")?,
            content: row.try_get("content")?,
            score: row.try_get("score")?,
            version: row.try_get("version")?,
            stale: false,
            memory_type: row.try_get("memory_type")?,
            fact_type: row.try_get("fact_type")?,
            project_id: row.try_get("project_id")?,
            vertical_id: row.try_get("vertical")?,
            scope: row.try_get("scope")?,
            status: row.try_get("status")?,
            confidence: row.try_get("confidence")?,
            tags: tags_from_json(tags),
            proof_count: None,
            source_entry_ids: row
                .try_get::<Option<Uuid>, _>("source_entry_id")?
                .into_iter()
                .collect(),
            source_entry_versions: Vec::new(),
            last_refreshed_at: None,
            last_memory_seen_at: None,
            is_fresh: None,
            updated_at: row.try_get("updated_at")?,
        });
    }
    Ok(hits)
}

async fn observation_hits(
    pool: &PgPool,
    organization_id: Uuid,
    req: &RecallRequest,
    visibility: &RecallVisibility,
    limit: i64,
) -> anyhow::Result<Vec<RecallCitation>> {
    let accessible: Vec<Uuid> = visibility.accessible.iter().copied().collect();
    let query = req.query.trim();
    let tokens = query_tokens(query);
    let clause = visibility_clause("o");
    let sql = format!(
        "SELECT id, scope, project_id, observation_key, statement, fact_type, proof_count,
                source_entry_ids, source_entry_versions, stale, version, updated_at, score
         FROM (
             SELECT o.id, o.scope, o.project_id, o.observation_key, o.statement, o.fact_type,
                    o.proof_count, o.source_entry_ids, o.source_entry_versions, o.stale,
                    (1 + jsonb_array_length(o.history)) AS version,
                    o.updated_at,
                    (
                        CASE WHEN btrim($7) = '' THEN 0.0::float8
                             ELSE ts_rank_cd(o.search_tsv, plainto_tsquery('english', $7))::float8
                        END * 25.0
                        + CASE WHEN cardinality($8::text[]) > 0 THEN (
                            SELECT COUNT(*)::float8 FROM unnest($8::text[]) AS tok
                            WHERE o.statement ILIKE '%' || tok || '%'
                               OR o.observation_key ILIKE '%' || tok || '%'
                          ) ELSE 0.0 END * 4.0
                        + LEAST(o.proof_count, 20)::float8 * 1.5
                        + CASE o.scope
                            WHEN 'agent' THEN 4.0
                            WHEN 'team' THEN 3.0
                            WHEN 'project' THEN 2.0
                            WHEN 'owner' THEN 1.0
                            ELSE 0.0 END
                        + CASE WHEN $2::uuid IS NOT NULL AND o.project_id = $2 THEN 8.0 ELSE 0.0 END
                        + GREATEST(
                            0.0,
                            1.0 - (EXTRACT(EPOCH FROM (now() - o.updated_at)) / 86400.0 / 90.0)
                          ) * 3.0
                    )::float8 AS score
             FROM brain_observations o
             WHERE o.organization_id = $1
               AND {clause}
               AND (cardinality($6::text[]) = 0 OR o.fact_type = ANY($6::text[]))
               AND ($9 OR NOT o.stale)
         ) ranked
         ORDER BY score DESC, updated_at DESC, id
         LIMIT $10"
    );
    let rows = sqlx::query(&sql)
        .bind(organization_id)
        .bind(req.project_id)
        .bind(req.agent_id)
        .bind(visibility.privileged)
        .bind(&accessible)
        .bind(&req.fact_types)
        .bind(query)
        .bind(&tokens)
        .bind(req.include_stale)
        .bind(limit)
        .fetch_all(pool)
        .await?;
    let mut hits = Vec::with_capacity(rows.len());
    for row in rows {
        let tags: Vec<String> = Vec::new();
        let source_entry_ids: Vec<Uuid> = row.try_get("source_entry_ids")?;
        let source_entry_versions: Vec<i32> = row.try_get("source_entry_versions")?;
        let statement: String = row.try_get("statement")?;
        let key: String = row.try_get("observation_key")?;
        hits.push(RecallCitation {
            id: row.try_get("id")?,
            source: "observation".to_string(),
            title: key,
            content: statement,
            score: row.try_get("score")?,
            version: row.try_get("version")?,
            stale: row.try_get("stale")?,
            memory_type: None,
            fact_type: row.try_get("fact_type")?,
            project_id: row.try_get("project_id")?,
            vertical_id: None,
            scope: row.try_get("scope")?,
            status: Some("active".to_string()),
            confidence: None,
            tags,
            proof_count: Some(row.try_get("proof_count")?),
            source_entry_ids,
            source_entry_versions,
            last_refreshed_at: None,
            last_memory_seen_at: None,
            is_fresh: Some(!row.try_get::<bool, _>("stale")?),
            updated_at: row.try_get("updated_at")?,
        });
    }
    Ok(hits)
}

#[allow(clippy::too_many_arguments)]
async fn mental_model_hits(
    pool: &PgPool,
    organization_id: Uuid,
    req: &RecallRequest,
    visibility: &RecallVisibility,
    watermark: Option<DateTime<Utc>>,
    limit: i64,
) -> anyhow::Result<Vec<RecallCitation>> {
    let accessible: Vec<Uuid> = visibility.accessible.iter().copied().collect();
    let query = req.query.trim();
    let tokens = query_tokens(query);
    let clause = visibility_clause("m");
    let sql = format!(
        "SELECT id, scope, project_id, name, content, tags, status, version,
                source_observation_ids, last_refreshed_at, last_memory_seen_at, updated_at, score
         FROM (
             SELECT m.id, m.scope, m.project_id, m.name, m.content, m.tags, m.status, m.version,
                    m.source_observation_ids, m.last_refreshed_at, m.last_memory_seen_at,
                    m.updated_at,
                    (
                        CASE WHEN btrim($7) = '' THEN 0.0::float8
                             ELSE ts_rank_cd(m.search_tsv, plainto_tsquery('english', $7))::float8
                        END * 25.0
                        + CASE WHEN cardinality($8::text[]) > 0 THEN (
                            SELECT COUNT(*)::float8 FROM unnest($8::text[]) AS tok
                            WHERE m.name ILIKE '%' || tok || '%'
                               OR m.content ILIKE '%' || tok || '%'
                               OR m.source_query ILIKE '%' || tok || '%'
                          ) ELSE 0.0 END * 4.0
                        + CASE m.status WHEN 'active' THEN 5.0 ELSE 0.0 END
                        + CASE WHEN $10::timestamptz IS NULL
                                    OR (m.last_memory_seen_at IS NOT NULL
                                        AND m.last_memory_seen_at >= $10::timestamptz)
                               THEN 6.0 ELSE 0.0 END
                        + CASE m.scope
                            WHEN 'agent' THEN 4.0
                            WHEN 'team' THEN 3.0
                            WHEN 'project' THEN 2.0
                            WHEN 'owner' THEN 1.0
                            ELSE 0.0 END
                        + CASE WHEN $2::uuid IS NOT NULL AND m.project_id = $2 THEN 8.0 ELSE 0.0 END
                        + GREATEST(
                            0.0,
                            1.0 - (EXTRACT(EPOCH FROM (now() - m.last_refreshed_at)) / 86400.0 / 90.0)
                          ) * 3.0
                    )::float8 AS score
             FROM brain_mental_models m
             WHERE m.organization_id = $1
               AND (m.status = 'active' OR ($9 AND m.status = 'stale'))
               AND ($9 OR ($10::timestamptz IS NULL
                           OR (m.last_memory_seen_at IS NOT NULL
                               AND m.last_memory_seen_at >= $10::timestamptz)))
               AND {clause}
               AND (cardinality($6::text[]) = 0 OR m.tags ?| $6::text[])
         ) ranked
         ORDER BY score DESC, updated_at DESC, id
         LIMIT $11"
    );
    let rows = sqlx::query(&sql)
        .bind(organization_id)
        .bind(req.project_id)
        .bind(req.agent_id)
        .bind(visibility.privileged)
        .bind(&accessible)
        .bind(&req.tags)
        .bind(query)
        .bind(&tokens)
        .bind(req.include_stale)
        .bind(watermark)
        .bind(limit)
        .fetch_all(pool)
        .await?;
    let mut hits = Vec::with_capacity(rows.len());
    for row in rows {
        let last_memory_seen_at: Option<DateTime<Utc>> = row.try_get("last_memory_seen_at")?;
        let status: String = row.try_get("status")?;
        let source_observation_ids: Vec<Uuid> = row.try_get("source_observation_ids")?;
        let tags: Value = row.try_get("tags")?;
        hits.push(RecallCitation {
            id: row.try_get("id")?,
            source: "mental_model".to_string(),
            title: row.try_get("name")?,
            content: row.try_get("content")?,
            score: row.try_get("score")?,
            version: row.try_get("version")?,
            stale: status != "active" || !model_is_fresh(last_memory_seen_at, watermark),
            memory_type: None,
            fact_type: None,
            project_id: row.try_get("project_id")?,
            vertical_id: None,
            scope: row.try_get("scope")?,
            status: Some(status),
            confidence: None,
            tags: tags_from_json(tags),
            proof_count: None,
            source_entry_ids: source_observation_ids.clone(),
            source_entry_versions: Vec::new(),
            last_refreshed_at: Some(row.try_get("last_refreshed_at")?),
            last_memory_seen_at,
            is_fresh: Some(model_is_fresh(last_memory_seen_at, watermark)),
            updated_at: row.try_get("updated_at")?,
        });
    }
    Ok(hits)
}

/// Runs scoped SQL recall with `ts_rank_cd`, fallback tokens and bounded output.
pub async fn recall(
    pool: &PgPool,
    organization_id: Uuid,
    visibility: &RecallVisibility,
    request: &RecallRequest,
) -> anyhow::Result<RecallResponse> {
    let (limit, max_chars) = normalize_request(request);
    let mut hits: Vec<RecallCitation> = Vec::new();
    let watermark = memory_watermark(
        pool,
        organization_id,
        request.project_id,
        request.agent_id,
        visibility,
    )
    .await?;
    if request.include_memories {
        hits.extend(memory_hits(pool, organization_id, request, visibility, limit as i64).await?);
    }
    if request.include_observations {
        hits.extend(
            observation_hits(pool, organization_id, request, visibility, limit as i64).await?,
        );
    }
    if request.include_mental_models {
        hits.extend(
            mental_model_hits(
                pool,
                organization_id,
                request,
                visibility,
                watermark,
                limit as i64,
            )
            .await?,
        );
    }
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut citations = Vec::new();
    let mut used_chars = 0usize;
    let mut truncated = false;
    for mut hit in hits {
        if citations.len() >= limit {
            truncated = true;
            break;
        }
        let title_chars = hit.title.chars().count();
        if used_chars + title_chars + 1 >= max_chars {
            truncated = true;
            continue;
        }
        let remaining = max_chars - used_chars - title_chars - 1;
        let content_chars = hit.content.chars().count();
        if content_chars > remaining {
            truncated = true;
            if remaining < 16 {
                continue;
            }
            let keep = remaining.saturating_sub(1);
            hit.content = format!("{}…", hit.content.chars().take(keep).collect::<String>());
        }
        let content_chars = hit.content.chars().count();
        used_chars += title_chars + 1 + content_chars;
        citations.push(hit);
    }
    Ok(RecallResponse {
        query: request.query.trim().to_string(),
        project_id: request.project_id,
        citations,
        used_chars,
        max_chars,
        truncated,
    })
}

/// Compatibility adapter for existing Brain call sites: same visibility and scoring
/// semantics over SQL recall, ordered by score.
#[allow(clippy::too_many_arguments)]
pub async fn recall_memory_candidates(
    pool: &PgPool,
    organization_id: Uuid,
    project_id: Option<Uuid>,
    vertical_ids: &[String],
    query: &str,
    accessible: &HashSet<Uuid>,
    privileged: bool,
    limit: usize,
) -> anyhow::Result<Vec<MemoryCandidate>> {
    let request = RecallRequest {
        query: query.to_string(),
        project_id,
        vertical_ids: vertical_ids.to_vec(),
        limit: Some(limit),
        max_chars: Some(MAX_MAX_CHARS),
        include_memories: true,
        include_observations: false,
        include_mental_models: false,
        ..RecallRequest::default()
    };
    let visibility = RecallVisibility {
        privileged,
        accessible: accessible.clone(),
    };
    let response = recall(pool, organization_id, &visibility, &request).await?;
    Ok(response
        .citations
        .into_iter()
        .filter(|citation| citation.source == "memory")
        .map(|citation| MemoryCandidate {
            id: citation.id,
            memory_type: citation
                .memory_type
                .unwrap_or_else(|| "operational_knowledge".to_string()),
            title: citation.title,
            content: citation.content,
            status: citation.status.unwrap_or_else(|| "active".to_string()),
            project_id: citation.project_id,
            vertical_id: citation.vertical_id,
            confidence: citation.confidence.unwrap_or(0.0),
            version: citation.version,
            updated_at: citation.updated_at,
        })
        .collect())
}

pub fn router() -> Router<AppState> {
    Router::new().route("/api/v1/memory/recall", post(recall_memory))
}

#[utoipa::path(
    post,
    path = "/api/v1/memory/recall",
    tag = "brain",
    request_body = RecallRequest,
    responses(
        (status = 200, description = "Scoped memory recall with citations", body = RecallResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 422, description = "Invalid recall filter", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn recall_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut request): Json<RecallRequest>,
) -> Result<Json<RecallResponse>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    if request.query.chars().count() > 4_000 {
        return Err(ApiError::validation(
            "Recall query must be at most 4000 characters.",
        ));
    }
    if let Some(fact_type) = request
        .fact_types
        .iter()
        .find(|value| !matches!(value.as_str(), "world" | "experience"))
    {
        return Err(ApiError::validation(format!(
            "Unknown factType {fact_type}; use world or experience."
        )));
    }
    if request.memory_types.len() > 24
        || request.vertical_ids.len() > 24
        || request.tags.len() > 40
        || request.fact_types.len() > 2
    {
        return Err(ApiError::validation("Too many recall filters."));
    }
    request
        .memory_types
        .retain(|value| !value.trim().is_empty());
    request
        .vertical_ids
        .retain(|value| !value.trim().is_empty());
    request.tags.retain(|value| !value.trim().is_empty());
    if let Some(project_id) = request.project_id {
        guards::ensure_project_access(&state, &headers, project_id).await?;
        if !can_access_project_id(&state, &context, Some(project_id)).await {
            return Err(ApiError::forbidden(
                "Access denied: you are not assigned to this project",
            ));
        }
    }
    if let Some(agent_id) = request.agent_id {
        guards::ensure_agent_access(&state, &headers, agent_id).await?;
        let agent_project: Option<Uuid> = sqlx::query_scalar(
            "SELECT project_id FROM agent_registrations WHERE id = $1 AND organization_id = $2",
        )
        .bind(agent_id)
        .bind(context.organization.id)
        .fetch_optional(&state.db)
        .await
        .map_err(ApiError::internal)?
        .flatten();
        if let Some(project_id) = agent_project {
            if !can_access_project_id(&state, &context, Some(project_id)).await {
                return Err(ApiError::forbidden(
                    "Access denied: you are not assigned to this project",
                ));
            }
        }
    }
    let accessible = crate::brain::plans::accessible_project_ids(&state, &context).await;
    let privileged = matches!(
        context.role,
        crate::auth::Role::Owner | crate::auth::Role::Admin
    );
    let visibility = RecallVisibility {
        privileged,
        accessible,
    };
    let response = recall(&state.db, context.organization.id, &visibility, &request)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(response))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn freshness_compares_watermarks() {
        let earlier = DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
            .expect("timestamp")
            .with_timezone(&Utc);
        let later = DateTime::parse_from_rfc3339("2026-01-02T00:00:00Z")
            .expect("timestamp")
            .with_timezone(&Utc);
        assert!(model_is_fresh(Some(later), Some(earlier)));
        assert!(!model_is_fresh(Some(earlier), Some(later)));
        assert!(!model_is_fresh(None, Some(later)));
        assert!(model_is_fresh(None, None));
    }

    #[test]
    fn tokens_keep_short_filters_and_drop_punctuation() {
        let tokens = query_tokens("the PostgreSQL, migration! a b");
        assert!(tokens.contains(&"postgresql".to_string()));
        assert!(tokens.contains(&"migration".to_string()));
        assert!(tokens.contains(&"the".to_string()));
        assert!(!tokens.contains(&"a".to_string()));
    }
}
