//! Deterministic Hindsight-inspired Brain layers: consolidated observations, versioned
//! mental models and the reflect flow. No model call is required; a configured model
//! route is optional and every answer is citation-checked against retrieved evidence.

use std::collections::HashSet;
use std::sync::OnceLock;

use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{PgPool, Transaction};
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::{
    api::guards,
    auth::{AuthContext, Role},
    brain::{
        model_routes::{
            load_routes_for_pool, select_model_route, ModelRouteCriteria, ModelRouteRecord,
        },
        recall::{
            memory_watermark, model_is_fresh, recall, visibility_clause, RecallCitation,
            RecallRequest, RecallResponse, RecallVisibility,
        },
        scoped::{BrainScopeTarget, HumanMemoryRow, HUMAN_MEMORY_COLUMNS},
    },
    error::ApiError,
    governance::can_access_project_id,
    state::AppState,
};

const DEFAULT_MODEL_CHARS: usize = 4_000;
const MAX_MODEL_CHARS: usize = 20_000;
const OBSERVATION_COLUMNS: &str = "id, organization_id, scope, owner_user_id, team_id, \
    project_id, agent_id, observation_key, statement, fact_type, proof_count, \
    source_entry_ids, source_entry_versions, stale, history, created_at, updated_at";
const MENTAL_MODEL_COLUMNS: &str = "id, organization_id, scope, owner_user_id, team_id, \
    project_id, agent_id, name, source_query, content, structured, tags, status, version, \
    source_observation_ids, last_refreshed_at, last_memory_seen_at, created_by, created_at, \
    updated_at";

// ---------------------------------------------------------------------------
// Observations and deterministic consolidation
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, sqlx::FromRow)]
pub struct BrainObservation {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub scope: String,
    #[serde(rename = "ownerUserId", skip_serializing_if = "Option::is_none")]
    pub owner_user_id: Option<Uuid>,
    #[serde(rename = "teamId", skip_serializing_if = "Option::is_none")]
    pub team_id: Option<Uuid>,
    #[serde(rename = "projectId", skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    #[serde(rename = "agentId", skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<Uuid>,
    #[serde(rename = "observationKey")]
    pub observation_key: String,
    pub statement: String,
    #[serde(rename = "factType")]
    pub fact_type: String,
    #[serde(rename = "proofCount")]
    pub proof_count: i32,
    #[serde(rename = "sourceEntryIds")]
    pub source_entry_ids: Vec<Uuid>,
    #[serde(rename = "sourceEntryVersions")]
    pub source_entry_versions: Vec<i32>,
    pub stale: bool,
    pub history: Value,
    #[serde(rename = "createdAt")]
    pub created_at: DateTime<Utc>,
    #[serde(rename = "updatedAt")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
enum RetainOutcome {
    Created(BrainObservation),
    Updated(BrainObservation),
    Unchanged(BrainObservation),
}

fn normalize_text(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    if max <= 1 {
        return text.chars().take(max).collect();
    }
    format!("{}…", text.chars().take(max - 1).collect::<String>())
}

/// Deterministic observation key: memory type plus normalized title words.
pub fn normalize_observation_key(memory_type: &str, title: &str) -> String {
    let words: Vec<String> = title
        .to_lowercase()
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_string)
        .collect();
    let base = if words.is_empty() {
        "untitled".to_string()
    } else {
        words.join("-")
    };
    let kind = {
        let trimmed = memory_type.trim().to_lowercase();
        if trimmed.is_empty() {
            "memory".to_string()
        } else {
            trimmed
        }
    };
    truncate_chars(&format!("{kind}:{base}"), 140)
}

fn entry_memory_type(entry: &HumanMemoryRow) -> String {
    entry
        .memory_type
        .clone()
        .unwrap_or_else(|| crate::brain::memory::reverse_kind(&entry.kind).to_string())
}

fn observation_statement(entry: &HumanMemoryRow) -> String {
    let title = entry.title.trim();
    let content = entry
        .content
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    truncate_chars(&format!("{title}: {content}"), 2_000)
}

async fn retain_entry_in_tx(
    tx: &mut Transaction<'_, sqlx::Postgres>,
    entry: &HumanMemoryRow,
) -> anyhow::Result<RetainOutcome> {
    let memory_type = entry_memory_type(entry);
    let observation_key = normalize_observation_key(&memory_type, &entry.title);
    let statement = observation_statement(entry);
    let norm_statement = normalize_text(&statement);
    let now = Utc::now();
    let existing = sqlx::query_as::<_, BrainObservation>(&format!(
        "SELECT {OBSERVATION_COLUMNS} FROM brain_observations \
         WHERE organization_id = $1 AND scope = $2 \
           AND owner_user_id IS NOT DISTINCT FROM $3 \
           AND team_id IS NOT DISTINCT FROM $4 \
           AND project_id IS NOT DISTINCT FROM $5 \
           AND agent_id IS NOT DISTINCT FROM $6 \
           AND observation_key = $7 AND NOT stale \
         FOR UPDATE"
    ))
    .bind(entry.organization_id)
    .bind(&entry.scope)
    .bind(entry.owner_user_id)
    .bind(entry.team_id)
    .bind(entry.project_id)
    .bind(entry.agent_id)
    .bind(&observation_key)
    .fetch_optional(&mut **tx)
    .await?;

    let Some(existing) = existing else {
        let id = Uuid::new_v4();
        let observation = sqlx::query_as::<_, BrainObservation>(&format!(
            "INSERT INTO brain_observations \
                (id, organization_id, scope, owner_user_id, team_id, project_id, agent_id, \
                 observation_key, statement, fact_type, proof_count, source_entry_ids, \
                 source_entry_versions, stale, history, created_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, $12, false, \
                     '[]'::jsonb, $13, $13) \
             RETURNING {OBSERVATION_COLUMNS}"
        ))
        .bind(id)
        .bind(entry.organization_id)
        .bind(&entry.scope)
        .bind(entry.owner_user_id)
        .bind(entry.team_id)
        .bind(entry.project_id)
        .bind(entry.agent_id)
        .bind(&observation_key)
        .bind(&statement)
        .bind(&entry.fact_type)
        .bind(vec![entry.id])
        .bind(vec![entry.version])
        .bind(now)
        .fetch_one(&mut **tx)
        .await?;
        return Ok(RetainOutcome::Created(observation));
    };

    let same_statement = normalize_text(&existing.statement) == norm_statement
        && existing.fact_type == entry.fact_type;
    let mut source_entry_ids = existing.source_entry_ids.clone();
    let mut source_entry_versions = existing.source_entry_versions.clone();
    if source_entry_versions.len() != source_entry_ids.len() {
        source_entry_versions.resize(source_entry_ids.len(), 1);
    }
    let position = source_entry_ids.iter().position(|id| *id == entry.id);
    if same_statement {
        if let Some(index) = position {
            if source_entry_versions[index] == entry.version {
                return Ok(RetainOutcome::Unchanged(existing));
            }
            source_entry_versions[index] = entry.version;
        } else {
            source_entry_ids.push(entry.id);
            source_entry_versions.push(entry.version);
        }
        let proof_count = if position.is_some() {
            existing.proof_count
        } else {
            existing.proof_count.saturating_add(1)
        };
        let updated = sqlx::query_as::<_, BrainObservation>(&format!(
            "UPDATE brain_observations \
             SET proof_count = $1, source_entry_ids = $2, source_entry_versions = $3, \
                 updated_at = $4 \
             WHERE id = $5 \
             RETURNING {OBSERVATION_COLUMNS}"
        ))
        .bind(proof_count)
        .bind(&source_entry_ids)
        .bind(&source_entry_versions)
        .bind(now)
        .bind(existing.id)
        .fetch_one(&mut **tx)
        .await?;
        return Ok(RetainOutcome::Updated(updated));
    }

    // A different statement for the same key is a contradiction: preserve the old
    // observation in history and start the active statement from the new entry.
    let history_item = json!({
        "statement": existing.statement,
        "fact_type": existing.fact_type,
        "proof_count": existing.proof_count,
        "source_entry_ids": existing.source_entry_ids,
        "source_entry_versions": existing.source_entry_versions,
        "reason": "superseded",
        "superseded_by_entry_id": entry.id,
        "superseded_by_version": entry.version,
        "recorded_at": now,
    });
    let mut history_items = match existing.history {
        Value::Array(items) => items,
        _ => Vec::new(),
    };
    history_items.push(history_item);
    let history = Value::Array(history_items);
    let updated = sqlx::query_as::<_, BrainObservation>(&format!(
        "UPDATE brain_observations \
         SET statement = $1, fact_type = $2, proof_count = 1, \
             source_entry_ids = $3, source_entry_versions = $4, \
             history = $5, stale = false, updated_at = $6 \
         WHERE id = $7 \
         RETURNING {OBSERVATION_COLUMNS}"
    ))
    .bind(&statement)
    .bind(&entry.fact_type)
    .bind(vec![entry.id])
    .bind(vec![entry.version])
    .bind(&history)
    .bind(now)
    .bind(existing.id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(RetainOutcome::Updated(updated))
}

/// Retains one active memory entry into its deterministic observation.
pub async fn retain_entry(
    pool: &PgPool,
    organization_id: Uuid,
    entry_id: Uuid,
) -> anyhow::Result<Option<BrainObservation>> {
    let row = sqlx::query_as::<_, HumanMemoryRow>(&format!(
        "SELECT {HUMAN_MEMORY_COLUMNS} FROM scoped_brain_entries \
         WHERE organization_id = $1 AND id = $2 AND status <> 'draft'"
    ))
    .bind(organization_id)
    .bind(entry_id)
    .fetch_optional(pool)
    .await?;
    let Some(entry) = row else {
        return Ok(None);
    };
    if entry.status != "active" {
        return Ok(None);
    }
    let mut tx = pool.begin().await?;
    let outcome = retain_entry_in_tx(&mut tx, &entry).await?;
    tx.commit().await?;
    Ok(Some(match outcome {
        RetainOutcome::Created(observation)
        | RetainOutcome::Updated(observation)
        | RetainOutcome::Unchanged(observation) => observation,
    }))
}

#[derive(Debug, Default, Serialize, Deserialize, ToSchema)]
pub struct ConsolidateResponse {
    #[serde(rename = "entriesScanned")]
    pub entries_scanned: usize,
    pub created: usize,
    pub updated: usize,
    #[serde(rename = "staleMarked")]
    pub stale_marked: usize,
}

/// Consolidates every active entry in the organization and marks observations whose
/// active sources disappeared as stale.
pub async fn consolidate_organization(
    pool: &PgPool,
    organization_id: Uuid,
) -> anyhow::Result<ConsolidateResponse> {
    let rows = sqlx::query_as::<_, HumanMemoryRow>(&format!(
        "SELECT {HUMAN_MEMORY_COLUMNS} FROM scoped_brain_entries \
         WHERE organization_id = $1 AND status = 'active' \
         ORDER BY updated_at ASC, id ASC"
    ))
    .bind(organization_id)
    .fetch_all(pool)
    .await?;
    let mut response = ConsolidateResponse {
        entries_scanned: rows.len(),
        ..ConsolidateResponse::default()
    };
    let mut tx = pool.begin().await?;
    for entry in &rows {
        match retain_entry_in_tx(&mut tx, entry).await? {
            RetainOutcome::Created(_) => response.created += 1,
            RetainOutcome::Updated(_) => response.updated += 1,
            RetainOutcome::Unchanged(_) => {}
        }
    }
    let stale_rows = sqlx::query(
        "UPDATE brain_observations o \
         SET stale = true, updated_at = now(), \
             history = o.history || jsonb_build_array(jsonb_build_object( \
                 'statement', o.statement, 'fact_type', o.fact_type, \
                 'proof_count', o.proof_count, 'source_entry_ids', o.source_entry_ids, \
                 'source_entry_versions', o.source_entry_versions, \
                 'reason', 'sources_inactive', 'recorded_at', now())) \
         WHERE o.organization_id = $1 AND NOT o.stale \
           AND NOT EXISTS ( \
               SELECT 1 FROM scoped_brain_entries e \
               WHERE e.organization_id = $1 AND e.status = 'active' \
                 AND e.id = ANY(o.source_entry_ids) \
           )",
    )
    .bind(organization_id)
    .execute(&mut *tx)
    .await?;
    response.stale_marked = stale_rows.rows_affected() as usize;
    tx.commit().await?;
    Ok(response)
}

#[derive(Debug, Deserialize, IntoParams, ToSchema)]
pub struct ObservationQuery {
    #[serde(rename = "projectId")]
    pub project_id: Option<Uuid>,
    #[serde(rename = "agentId")]
    pub agent_id: Option<Uuid>,
    #[serde(rename = "includeStale")]
    pub include_stale: Option<bool>,
    pub key: Option<String>,
}

pub async fn list_observations_in_scope(
    pool: &PgPool,
    organization_id: Uuid,
    visibility: &RecallVisibility,
    project_id: Option<Uuid>,
    agent_id: Option<Uuid>,
    include_stale: bool,
    key: Option<&str>,
) -> anyhow::Result<Vec<BrainObservation>> {
    let accessible: Vec<Uuid> = visibility.accessible.iter().copied().collect();
    let clause = visibility_clause("o");
    let sql = format!(
        "SELECT {OBSERVATION_COLUMNS} FROM brain_observations o \
         WHERE o.organization_id = $1 AND {clause} \
           AND ($6 OR NOT o.stale) \
           AND ($7::text IS NULL OR o.observation_key = $7) \
         ORDER BY o.updated_at DESC, o.id DESC LIMIT 500"
    );
    sqlx::query_as::<_, BrainObservation>(&sql)
        .bind(organization_id)
        .bind(project_id)
        .bind(agent_id)
        .bind(visibility.privileged)
        .bind(&accessible)
        .bind(include_stale)
        .bind(key)
        .fetch_all(pool)
        .await
        .map_err(Into::into)
}

// ---------------------------------------------------------------------------
// Mental models
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct BrainMentalModel {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub scope: String,
    #[serde(rename = "ownerUserId", skip_serializing_if = "Option::is_none")]
    pub owner_user_id: Option<Uuid>,
    #[serde(rename = "teamId", skip_serializing_if = "Option::is_none")]
    pub team_id: Option<Uuid>,
    #[serde(rename = "projectId", skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    #[serde(rename = "agentId", skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<Uuid>,
    pub name: String,
    #[serde(rename = "sourceQuery")]
    pub source_query: String,
    pub content: String,
    pub structured: Value,
    pub tags: Vec<String>,
    pub status: String,
    pub version: i32,
    #[serde(rename = "sourceObservationIds")]
    pub source_observation_ids: Vec<Uuid>,
    #[serde(rename = "lastRefreshedAt")]
    pub last_refreshed_at: DateTime<Utc>,
    #[serde(rename = "lastMemorySeenAt", skip_serializing_if = "Option::is_none")]
    pub last_memory_seen_at: Option<DateTime<Utc>>,
    #[serde(rename = "createdBy", skip_serializing_if = "Option::is_none")]
    pub created_by: Option<Uuid>,
    #[serde(rename = "createdAt")]
    pub created_at: DateTime<Utc>,
    #[serde(rename = "updatedAt")]
    pub updated_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow)]
struct MentalModelRow {
    id: Uuid,
    organization_id: Uuid,
    scope: String,
    owner_user_id: Option<Uuid>,
    team_id: Option<Uuid>,
    project_id: Option<Uuid>,
    agent_id: Option<Uuid>,
    name: String,
    source_query: String,
    content: String,
    structured: Value,
    tags: Value,
    status: String,
    version: i32,
    source_observation_ids: Vec<Uuid>,
    last_refreshed_at: DateTime<Utc>,
    last_memory_seen_at: Option<DateTime<Utc>>,
    created_by: Option<Uuid>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

impl From<MentalModelRow> for BrainMentalModel {
    fn from(row: MentalModelRow) -> Self {
        BrainMentalModel {
            id: row.id,
            organization_id: row.organization_id,
            scope: row.scope,
            owner_user_id: row.owner_user_id,
            team_id: row.team_id,
            project_id: row.project_id,
            agent_id: row.agent_id,
            name: row.name,
            source_query: row.source_query,
            content: row.content,
            structured: row.structured,
            tags: serde_json::from_value(row.tags).unwrap_or_default(),
            status: row.status,
            version: row.version,
            source_observation_ids: row.source_observation_ids,
            last_refreshed_at: row.last_refreshed_at,
            last_memory_seen_at: row.last_memory_seen_at,
            created_by: row.created_by,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct BrainMentalModelVersion {
    #[serde(rename = "modelId")]
    pub model_id: Uuid,
    pub version: i32,
    pub content: String,
    pub structured: Value,
    pub tags: Vec<String>,
    pub status: String,
    #[serde(rename = "sourceObservationIds")]
    pub source_observation_ids: Vec<Uuid>,
    #[serde(rename = "lastRefreshedAt")]
    pub last_refreshed_at: DateTime<Utc>,
    #[serde(rename = "lastMemorySeenAt", skip_serializing_if = "Option::is_none")]
    pub last_memory_seen_at: Option<DateTime<Utc>>,
    #[serde(rename = "createdBy", skip_serializing_if = "Option::is_none")]
    pub created_by: Option<Uuid>,
    #[serde(rename = "createdAt")]
    pub created_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow)]
struct MentalModelVersionRow {
    model_id: Uuid,
    version: i32,
    content: String,
    structured: Value,
    tags: Value,
    status: String,
    source_observation_ids: Vec<Uuid>,
    last_refreshed_at: DateTime<Utc>,
    last_memory_seen_at: Option<DateTime<Utc>>,
    created_by: Option<Uuid>,
    created_at: DateTime<Utc>,
}

impl From<MentalModelVersionRow> for BrainMentalModelVersion {
    fn from(row: MentalModelVersionRow) -> Self {
        BrainMentalModelVersion {
            model_id: row.model_id,
            version: row.version,
            content: row.content,
            structured: row.structured,
            tags: serde_json::from_value(row.tags).unwrap_or_default(),
            status: row.status,
            source_observation_ids: row.source_observation_ids,
            last_refreshed_at: row.last_refreshed_at,
            last_memory_seen_at: row.last_memory_seen_at,
            created_by: row.created_by,
            created_at: row.created_at,
        }
    }
}

struct ScopeContext {
    project_id: Option<Uuid>,
    agent_id: Option<Uuid>,
    visibility: RecallVisibility,
}

async fn context_for_project(
    _pool: &PgPool,
    project_id: Option<Uuid>,
    agent_id: Option<Uuid>,
) -> anyhow::Result<ScopeContext> {
    let mut accessible = HashSet::new();
    if let Some(pid) = project_id {
        accessible.insert(pid);
    }
    Ok(ScopeContext {
        project_id,
        agent_id,
        visibility: RecallVisibility {
            privileged: false,
            accessible,
        },
    })
}

async fn context_for_target(
    pool: &PgPool,
    target: &BrainScopeTarget,
) -> anyhow::Result<ScopeContext> {
    match target.scope.as_str() {
        "organization" => Ok(ScopeContext {
            project_id: None,
            agent_id: None,
            visibility: RecallVisibility {
                privileged: true,
                accessible: HashSet::new(),
            },
        }),
        "owner" => Ok(ScopeContext {
            project_id: None,
            agent_id: None,
            visibility: RecallVisibility {
                privileged: false,
                accessible: HashSet::new(),
            },
        }),
        "project" => context_for_project(pool, target.project_id, None).await,
        "team" => {
            let project_id: Option<Uuid> =
                sqlx::query_scalar("SELECT project_id FROM project_teams WHERE id = $1")
                    .bind(target.team_id)
                    .fetch_optional(pool)
                    .await?;
            context_for_project(pool, project_id, None).await
        }
        "agent" => {
            let project_id: Option<Uuid> =
                sqlx::query_scalar("SELECT project_id FROM agent_registrations WHERE id = $1")
                    .bind(target.agent_id)
                    .fetch_optional(pool)
                    .await?
                    .flatten();
            context_for_project(pool, project_id, target.agent_id).await
        }
        _ => context_for_project(pool, None, None).await,
    }
}

async fn context_for_model(
    pool: &PgPool,
    model: &BrainMentalModel,
) -> anyhow::Result<ScopeContext> {
    let target = BrainScopeTarget {
        scope: model.scope.clone(),
        owner_user_id: model.owner_user_id,
        team_id: model.team_id,
        project_id: model.project_id,
        agent_id: model.agent_id,
    };
    context_for_target(pool, &target).await
}

async fn load_model(
    pool: &PgPool,
    organization_id: Uuid,
    model_id: Uuid,
) -> anyhow::Result<Option<BrainMentalModel>> {
    let row = sqlx::query_as::<_, MentalModelRow>(&format!(
        "SELECT {MENTAL_MODEL_COLUMNS} FROM brain_mental_models \
         WHERE organization_id = $1 AND id = $2"
    ))
    .bind(organization_id)
    .bind(model_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(Into::into))
}

async fn load_model_for_update(
    tx: &mut Transaction<'_, sqlx::Postgres>,
    organization_id: Uuid,
    model_id: Uuid,
) -> anyhow::Result<Option<BrainMentalModel>> {
    let row = sqlx::query_as::<_, MentalModelRow>(&format!(
        "SELECT {MENTAL_MODEL_COLUMNS} FROM brain_mental_models \
         WHERE organization_id = $1 AND id = $2 FOR UPDATE"
    ))
    .bind(organization_id)
    .bind(model_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(Into::into))
}

async fn insert_version_row(
    tx: &mut Transaction<'_, sqlx::Postgres>,
    model: &BrainMentalModel,
) -> anyhow::Result<()> {
    sqlx::query(
        "INSERT INTO brain_mental_model_versions \
            (model_id, version, content, structured, tags, status, source_observation_ids, \
             last_refreshed_at, last_memory_seen_at, created_by, created_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
    )
    .bind(model.id)
    .bind(model.version)
    .bind(&model.content)
    .bind(&model.structured)
    .bind(serde_json::to_value(&model.tags)?)
    .bind(&model.status)
    .bind(&model.source_observation_ids)
    .bind(model.last_refreshed_at)
    .bind(model.last_memory_seen_at)
    .bind(model.created_by)
    .bind(model.created_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Observations first, then raw memories, within the character budget.
async fn recall_scope_evidence(
    pool: &PgPool,
    organization_id: Uuid,
    context: &ScopeContext,
    query: &str,
    max_chars: usize,
) -> anyhow::Result<(Vec<RecallCitation>, RecallResponse)> {
    let max_chars = max_chars.clamp(200, MAX_MODEL_CHARS);
    let obs_budget = (max_chars / 2).clamp(200, max_chars);
    let observations = recall(
        pool,
        organization_id,
        &context.visibility,
        &RecallRequest {
            query: query.to_string(),
            project_id: context.project_id,
            agent_id: context.agent_id,
            limit: Some(20),
            max_chars: Some(obs_budget),
            include_memories: false,
            include_observations: true,
            include_mental_models: false,
            include_stale: false,
            ..RecallRequest::default()
        },
    )
    .await?;
    let remaining = max_chars.saturating_sub(observations.used_chars).max(200);
    let memories = recall(
        pool,
        organization_id,
        &context.visibility,
        &RecallRequest {
            query: query.to_string(),
            project_id: context.project_id,
            agent_id: context.agent_id,
            limit: Some(20),
            max_chars: Some(remaining),
            include_memories: true,
            include_observations: false,
            include_mental_models: false,
            include_stale: false,
            ..RecallRequest::default()
        },
    )
    .await?;
    let mut citations = observations.citations;
    citations.extend(memories.citations);
    let response = RecallResponse {
        query: query.trim().to_string(),
        project_id: context.project_id,
        citations: citations.clone(),
        used_chars: observations.used_chars + memories.used_chars,
        max_chars,
        truncated: observations.truncated || memories.truncated,
    };
    Ok((citations, response))
}

fn build_evidence_bundle(title: &str, citations: &[RecallCitation], max_chars: usize) -> String {
    let mut out = format!("# {}\n", title.trim());
    let observations: Vec<&RecallCitation> = citations
        .iter()
        .filter(|citation| citation.source == "observation")
        .collect();
    let memories: Vec<&RecallCitation> = citations
        .iter()
        .filter(|citation| citation.source == "memory")
        .collect();
    if !observations.is_empty() {
        out.push_str("\n## Observations\n");
        for citation in &observations {
            let suffix = citation
                .proof_count
                .map(|count| format!(" (proofs: {count})"))
                .unwrap_or_default();
            out.push_str(&format!(
                "- {} [observation:{}]{}\n",
                citation.content.trim(),
                citation.id,
                suffix
            ));
        }
    }
    if !memories.is_empty() {
        out.push_str("\n## Memories\n");
        for citation in &memories {
            out.push_str(&format!(
                "- {} [memory:{}]: {}\n",
                citation.title.trim(),
                citation.id,
                citation.content.trim()
            ));
        }
    }
    if observations.is_empty() && memories.is_empty() {
        out.push_str("\nNo stored evidence matched this request.\n");
    }
    truncate_chars(out.trim_end(), max_chars)
}

fn structured_evidence(
    query: &str,
    citations: &[RecallCitation],
    watermark: Option<DateTime<Utc>>,
    generated_by: &str,
) -> Value {
    let observation_ids: Vec<Uuid> = citations
        .iter()
        .filter(|citation| citation.source == "observation")
        .map(|citation| citation.id)
        .collect();
    let memory_ids: Vec<Uuid> = citations
        .iter()
        .filter(|citation| citation.source == "memory")
        .map(|citation| citation.id)
        .collect();
    json!({
        "query": query,
        "observationIds": observation_ids,
        "memoryIds": memory_ids,
        "citations": citations,
        "watermark": watermark,
        "generatedBy": generated_by,
    })
}

#[allow(clippy::too_many_arguments)]
async fn create_model_row(
    pool: &PgPool,
    organization_id: Uuid,
    target: &BrainScopeTarget,
    name: &str,
    source_query: &str,
    content: &str,
    structured: Value,
    tags: &[String],
    status: &str,
    source_observation_ids: &[Uuid],
    last_memory_seen_at: Option<DateTime<Utc>>,
    created_by: Option<Uuid>,
) -> anyhow::Result<BrainMentalModel> {
    let now = Utc::now();
    let id = Uuid::new_v4();
    let model = BrainMentalModel {
        id,
        organization_id,
        scope: target.scope.clone(),
        owner_user_id: target.owner_user_id,
        team_id: target.team_id,
        project_id: target.project_id,
        agent_id: target.agent_id,
        name: truncate_chars(name.trim(), 120),
        source_query: source_query.trim().to_string(),
        content: content.to_string(),
        structured,
        tags: tags.to_vec(),
        status: status.to_string(),
        version: 1,
        source_observation_ids: source_observation_ids.to_vec(),
        last_refreshed_at: now,
        last_memory_seen_at,
        created_by,
        created_at: now,
        updated_at: now,
    };
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO brain_mental_models \
            (id, organization_id, scope, owner_user_id, team_id, project_id, agent_id, \
             name, source_query, content, structured, tags, status, version, \
             source_observation_ids, last_refreshed_at, last_memory_seen_at, created_by, \
             created_at, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1, $14, $15, $16, $17, $18, $19)",
    )
    .bind(model.id)
    .bind(model.organization_id)
    .bind(&model.scope)
    .bind(model.owner_user_id)
    .bind(model.team_id)
    .bind(model.project_id)
    .bind(model.agent_id)
    .bind(&model.name)
    .bind(&model.source_query)
    .bind(&model.content)
    .bind(&model.structured)
    .bind(serde_json::to_value(&model.tags)?)
    .bind(&model.status)
    .bind(&model.source_observation_ids)
    .bind(model.last_refreshed_at)
    .bind(model.last_memory_seen_at)
    .bind(model.created_by)
    .bind(model.created_at)
    .bind(model.updated_at)
    .execute(&mut *tx)
    .await?;
    insert_version_row(&mut tx, &model).await?;
    tx.commit().await?;
    Ok(model)
}

#[allow(clippy::too_many_arguments)]
async fn update_model_row(
    pool: &PgPool,
    organization_id: Uuid,
    model_id: Uuid,
    name: Option<&str>,
    content: &str,
    structured: Value,
    tags: Option<&[String]>,
    status: &str,
    source_observation_ids: &[Uuid],
    last_memory_seen_at: Option<DateTime<Utc>>,
) -> anyhow::Result<Option<BrainMentalModel>> {
    let now = Utc::now();
    let mut tx = pool.begin().await?;
    let Some(current) = load_model_for_update(&mut tx, organization_id, model_id).await? else {
        tx.rollback().await?;
        return Ok(None);
    };
    let next_version = current.version.checked_add(1).unwrap_or(current.version);
    let next_name = name
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| truncate_chars(value, 120))
        .unwrap_or_else(|| current.name.clone());
    let next_tags = tags
        .map(|values| values.to_vec())
        .unwrap_or_else(|| current.tags.clone());
    let updated = BrainMentalModel {
        name: next_name,
        content: content.to_string(),
        structured,
        tags: next_tags,
        status: status.to_string(),
        version: next_version,
        source_observation_ids: source_observation_ids.to_vec(),
        last_refreshed_at: now,
        last_memory_seen_at,
        updated_at: now,
        ..current
    };
    sqlx::query(
        "UPDATE brain_mental_models \
         SET name = $1, content = $2, structured = $3, tags = $4, status = $5, version = $6, \
             source_observation_ids = $7, last_refreshed_at = $8, last_memory_seen_at = $9, \
             updated_at = $10 \
         WHERE organization_id = $11 AND id = $12",
    )
    .bind(&updated.name)
    .bind(&updated.content)
    .bind(&updated.structured)
    .bind(serde_json::to_value(&updated.tags)?)
    .bind(&updated.status)
    .bind(updated.version)
    .bind(&updated.source_observation_ids)
    .bind(updated.last_refreshed_at)
    .bind(updated.last_memory_seen_at)
    .bind(updated.updated_at)
    .bind(organization_id)
    .bind(model_id)
    .execute(&mut *tx)
    .await?;
    insert_version_row(&mut tx, &updated).await?;
    tx.commit().await?;
    Ok(Some(updated))
}

async fn list_model_versions(
    pool: &PgPool,
    organization_id: Uuid,
    model_id: Uuid,
) -> anyhow::Result<Vec<BrainMentalModelVersion>> {
    let rows = sqlx::query_as::<_, MentalModelVersionRow>(
        "SELECT v.model_id, v.version, v.content, v.structured, v.tags, v.status, \
                v.source_observation_ids, v.last_refreshed_at, v.last_memory_seen_at, \
                v.created_by, v.created_at \
         FROM brain_mental_model_versions v \
         JOIN brain_mental_models m ON m.id = v.model_id \
         WHERE m.organization_id = $1 AND m.id = $2 \
         ORDER BY v.version DESC",
    )
    .bind(organization_id)
    .bind(model_id)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(Into::into).collect())
}

async fn list_models_in_scope(
    pool: &PgPool,
    organization_id: Uuid,
    visibility: &RecallVisibility,
    project_id: Option<Uuid>,
    agent_id: Option<Uuid>,
    include_stale: bool,
    needle: Option<&str>,
) -> anyhow::Result<Vec<BrainMentalModel>> {
    let accessible: Vec<Uuid> = visibility.accessible.iter().copied().collect();
    let clause = visibility_clause("m");
    let pattern = format!("%{}%", needle.unwrap_or("").trim());
    let sql = format!(
        "SELECT {MENTAL_MODEL_COLUMNS} FROM brain_mental_models m \
         WHERE m.organization_id = $1 AND {clause} \
           AND m.status <> 'archived' \
           AND ($6 OR m.status = 'active') \
           AND ($7 = '%%' OR m.name ILIKE $7 OR m.content ILIKE $7 \
                OR m.source_query ILIKE $7) \
         ORDER BY m.updated_at DESC, m.id DESC LIMIT 500"
    );
    let rows = sqlx::query_as::<_, MentalModelRow>(&sql)
        .bind(organization_id)
        .bind(project_id)
        .bind(agent_id)
        .bind(visibility.privileged)
        .bind(&accessible)
        .bind(include_stale)
        .bind(&pattern)
        .fetch_all(pool)
        .await?;
    Ok(rows.into_iter().map(Into::into).collect())
}

async fn find_models_by_query(
    pool: &PgPool,
    organization_id: Uuid,
    visibility: &RecallVisibility,
    project_id: Option<Uuid>,
    agent_id: Option<Uuid>,
    query: &str,
) -> anyhow::Result<Vec<BrainMentalModel>> {
    let accessible: Vec<Uuid> = visibility.accessible.iter().copied().collect();
    let clause = visibility_clause("m");
    let sql = format!(
        "SELECT {MENTAL_MODEL_COLUMNS} FROM brain_mental_models m \
         WHERE m.organization_id = $1 AND {clause} \
           AND m.status IN ('active', 'stale') \
           AND (lower(btrim(m.source_query)) = lower(btrim($6)) \
                OR lower(btrim(m.name)) = lower(btrim($6))) \
         ORDER BY CASE m.status WHEN 'active' THEN 0 ELSE 1 END, \
                  m.last_refreshed_at DESC, m.id DESC \
         LIMIT 10"
    );
    let rows = sqlx::query_as::<_, MentalModelRow>(&sql)
        .bind(organization_id)
        .bind(project_id)
        .bind(agent_id)
        .bind(visibility.privileged)
        .bind(&accessible)
        .bind(query)
        .fetch_all(pool)
        .await?;
    Ok(rows.into_iter().map(Into::into).collect())
}

fn citations_from_model_structured(model: &BrainMentalModel) -> Vec<RecallCitation> {
    model
        .structured
        .get("citations")
        .cloned()
        .and_then(|value| serde_json::from_value::<Vec<RecallCitation>>(value).ok())
        .unwrap_or_default()
}

async fn refresh_model_with(
    pool: &PgPool,
    organization_id: Uuid,
    model_id: Uuid,
    force: bool,
) -> anyhow::Result<Option<(BrainMentalModel, bool, Option<DateTime<Utc>>)>> {
    let Some(model) = load_model(pool, organization_id, model_id).await? else {
        return Ok(None);
    };
    if model.status == "archived" {
        anyhow::bail!("Archived mental model cannot be refreshed.");
    }
    let context = context_for_model(pool, &model).await?;
    let watermark = memory_watermark(
        pool,
        organization_id,
        context.project_id,
        context.agent_id,
        &context.visibility,
    )
    .await?;
    if !force && model.status == "active" && model_is_fresh(model.last_memory_seen_at, watermark) {
        return Ok(Some((model, false, watermark)));
    }
    let query = if model.source_query.trim().is_empty() {
        model.name.clone()
    } else {
        model.source_query.clone()
    };
    let (citations, _) =
        recall_scope_evidence(pool, organization_id, &context, &query, DEFAULT_MODEL_CHARS).await?;
    let bundle = build_evidence_bundle(
        &format!("Mental model: {}", model.name),
        &citations,
        DEFAULT_MODEL_CHARS,
    );
    let structured = structured_evidence(&query, &citations, watermark, "deterministic_refresh");
    let observation_ids: Vec<Uuid> = citations
        .iter()
        .filter(|citation| citation.source == "observation")
        .map(|citation| citation.id)
        .collect();
    let updated = update_model_row(
        pool,
        organization_id,
        model_id,
        None,
        &bundle,
        structured,
        None,
        "active",
        &observation_ids,
        watermark,
    )
    .await?
    .expect("model exists after load");
    Ok(Some((updated, true, watermark)))
}

// ---------------------------------------------------------------------------
// Reflect: citations, optional model route and deterministic fallback
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ReflectSaveAs {
    #[serde(default)]
    pub id: Option<Uuid>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ReflectRequest {
    pub query: String,
    #[serde(rename = "projectId", default)]
    pub project_id: Option<Uuid>,
    #[serde(rename = "agentId", default)]
    pub agent_id: Option<Uuid>,
    #[serde(rename = "maxChars", default)]
    pub max_chars: Option<usize>,
    #[serde(rename = "mentalModelId", default)]
    pub mental_model_id: Option<Uuid>,
    #[serde(rename = "saveAs", default)]
    pub save_as: Option<ReflectSaveAs>,
    #[serde(rename = "useModelRoute", default = "default_true")]
    pub use_model_route: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ReflectResponse {
    pub answer: String,
    pub query: String,
    pub citations: Vec<RecallCitation>,
    #[serde(rename = "mentalModel", skip_serializing_if = "Option::is_none")]
    pub mental_model: Option<BrainMentalModel>,
    #[serde(rename = "usedModelRoute")]
    pub used_model_route: bool,
    #[serde(rename = "fallbackReason", skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(rename = "freshShortCircuit")]
    pub fresh_short_circuit: bool,
    pub refreshed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub watermark: Option<DateTime<Utc>>,
}

fn default_true() -> bool {
    true
}

fn uuid_regex() -> &'static Regex {
    static UUID_RE: OnceLock<Regex> = OnceLock::new();
    UUID_RE.get_or_init(|| {
        Regex::new(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
            .expect("uuid regex")
    })
}

/// Accepts a model answer only when every cited id is one of the retrieved citations.
pub fn validate_cited_answer(
    answer: &str,
    citations: &[RecallCitation],
) -> Result<Vec<RecallCitation>, String> {
    let trimmed = answer.trim();
    if trimmed.is_empty() {
        return Err("The model route returned an empty answer.".to_string());
    }
    let mut cited_ids: Vec<Uuid> = Vec::new();
    let bytes = trimmed.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'[' {
            let rest = &trimmed[index + 1..];
            if let Some(end) = rest.find(']') {
                let segment = rest[..end].trim();
                if let Some((source, id_text)) = segment.split_once(':') {
                    let source = source.trim().to_lowercase();
                    if matches!(
                        source.as_str(),
                        "observation" | "memory" | "mental_model" | "mental-model"
                    ) {
                        let normalized_source = if source == "mental-model" {
                            "mental_model"
                        } else {
                            source.as_str()
                        };
                        let id = Uuid::parse_str(id_text.trim()).map_err(|_| {
                            format!("The model answer cited an invalid id: {id_text}")
                        })?;
                        let Some(citation) = citations.iter().find(|citation| {
                            citation.id == id && citation.source == normalized_source
                        }) else {
                            return Err(format!(
                                "The model answer cited an id that was not retrieved: {id}"
                            ));
                        };
                        let _ = citation;
                        cited_ids.push(id);
                    }
                }
                index += 1 + end + 1;
                continue;
            }
        }
        index += 1;
    }
    for found in uuid_regex().find_iter(trimmed) {
        let Ok(id) = Uuid::parse_str(found.as_str()) else {
            continue;
        };
        if !citations.iter().any(|citation| citation.id == id) {
            return Err(format!(
                "The model answer mentioned an id that was not retrieved: {id}"
            ));
        }
        cited_ids.push(id);
    }
    if cited_ids.is_empty() {
        if citations.is_empty() {
            return Ok(Vec::new());
        }
        return Err("The model answer did not cite any retrieved evidence.".to_string());
    }
    cited_ids.sort();
    cited_ids.dedup();
    let mut selected: Vec<RecallCitation> = citations
        .iter()
        .filter(|citation| cited_ids.contains(&citation.id))
        .cloned()
        .collect();
    selected.sort_by(|a, b| {
        citations
            .iter()
            .position(|citation| citation.id == a.id)
            .cmp(&citations.iter().position(|citation| citation.id == b.id))
    });
    Ok(selected)
}

async fn call_model_endpoint(
    route: &ModelRouteRecord,
    system: &str,
    user: &str,
) -> Result<String, String> {
    let endpoint = route
        .endpoint_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "The selected model route has no endpoint URL.".to_string())?;
    let base = endpoint.trim_end_matches('/');
    let target = if base.ends_with("/v1/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/v1/chat/completions")
    };
    let (url, _) = crate::store_core::urls::validate_and_resolve_external_url(
        &target,
        crate::store_core::urls::allow_private_from_env(),
    )
    .await
    .map_err(|message| format!("Model route URL rejected: {message}"))?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?;
    let body = json!({
        "model": route.model_id,
        "temperature": 0,
        "max_tokens": 900,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
    });
    let response = client
        .post(url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|error| format!("Model route request failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Model route answered HTTP {}.",
            response.status().as_u16()
        ));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("Model route response failed: {error}"))?;
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("Model route response exceeded the 2 MiB cap.".to_string());
    }
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "Model route returned invalid JSON.".to_string())?;
    let content = value
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .or_else(|| value.pointer("/choices/0/text").and_then(Value::as_str))
        .or_else(|| value.get("content").and_then(Value::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty());
    match content {
        Some(text) => Ok(text.to_string()),
        None => Err("Model route response contained no answer text.".to_string()),
    }
}

async fn route_answer(
    pool: &PgPool,
    organization_id: Uuid,
    query: &str,
    citations: &[RecallCitation],
) -> Result<String, String> {
    let routes = load_routes_for_pool(pool, organization_id)
        .await
        .map_err(|error| format!("Model routes unavailable: {error}"))?;
    let criteria = ModelRouteCriteria {
        complexity: Some("low".to_string()),
        prefer_low_cost: true,
        ..ModelRouteCriteria::default()
    };
    let resolution = select_model_route(&routes, &criteria);
    let route = resolution
        .selected
        .ok_or_else(|| resolution.reason.clone())?;
    let system = "Answer the request using only the retrieved Brain evidence. \
                  Cite every claim with [observation:<uuid>] or [memory:<uuid>], \
                  using only ids present in the evidence. Never invent an id.";
    let mut evidence = String::new();
    for citation in citations {
        evidence.push_str(&format!(
            "- [{}:{}] (v{}, score {:.2}): {}\n",
            citation.source, citation.id, citation.version, citation.score, citation.content
        ));
    }
    let user = format!("Request: {query}\n\nEvidence:\n{evidence}");
    call_model_endpoint(&route, system, &user).await
}

#[allow(clippy::too_many_arguments)]
async fn save_reflect_model(
    pool: &PgPool,
    organization_id: Uuid,
    request: &ReflectRequest,
    existing_model_id: Option<Uuid>,
    answer: &str,
    structured: Value,
    citations: &[RecallCitation],
    watermark: Option<DateTime<Utc>>,
    actor_id: Uuid,
) -> anyhow::Result<Option<BrainMentalModel>> {
    let observation_ids: Vec<Uuid> = citations
        .iter()
        .filter(|citation| citation.source == "observation")
        .map(|citation| citation.id)
        .collect();
    let save_as = request.save_as.as_ref();
    let target_id = save_as.and_then(|save| save.id).or(existing_model_id);
    if let Some(model_id) = target_id {
        let tags = save_as
            .map(|save| save.tags.as_slice())
            .filter(|tags| !tags.is_empty());
        let name = save_as.and_then(|save| save.name.as_deref());
        return update_model_row(
            pool,
            organization_id,
            model_id,
            name,
            answer,
            structured,
            tags,
            "active",
            &observation_ids,
            watermark,
        )
        .await;
    }
    let Some(save_as) = save_as else {
        return Ok(None);
    };
    let target = if let Some(project_id) = request.project_id {
        BrainScopeTarget {
            scope: "project".to_string(),
            owner_user_id: None,
            team_id: None,
            project_id: Some(project_id),
            agent_id: None,
        }
    } else if let Some(agent_id) = request.agent_id {
        BrainScopeTarget {
            scope: "agent".to_string(),
            owner_user_id: None,
            team_id: None,
            project_id: None,
            agent_id: Some(agent_id),
        }
    } else {
        BrainScopeTarget {
            scope: "organization".to_string(),
            owner_user_id: None,
            team_id: None,
            project_id: None,
            agent_id: None,
        }
    };
    let name = save_as
        .name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| truncate_chars(&request.query, 80));
    // Saving under an existing name in the same scope creates the next version.
    let existing_by_name: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM brain_mental_models \
         WHERE organization_id = $1 AND scope = $2 \
           AND owner_user_id IS NOT DISTINCT FROM $3 \
           AND team_id IS NOT DISTINCT FROM $4 \
           AND project_id IS NOT DISTINCT FROM $5 \
           AND agent_id IS NOT DISTINCT FROM $6 \
           AND lower(btrim(name)) = lower(btrim($7)) AND status <> 'archived' \
         ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(organization_id)
    .bind(&target.scope)
    .bind(target.owner_user_id)
    .bind(target.team_id)
    .bind(target.project_id)
    .bind(target.agent_id)
    .bind(&name)
    .fetch_optional(pool)
    .await?;
    if let Some(model_id) = existing_by_name {
        return update_model_row(
            pool,
            organization_id,
            model_id,
            Some(&name),
            answer,
            structured,
            Some(&save_as.tags),
            "active",
            &observation_ids,
            watermark,
        )
        .await;
    }
    let model = create_model_row(
        pool,
        organization_id,
        &target,
        &name,
        &request.query,
        answer,
        structured,
        &save_as.tags,
        "active",
        &observation_ids,
        watermark,
        Some(actor_id),
    )
    .await?;
    Ok(Some(model))
}

/// Runs scope-bound reflect: fresh mental-model short-circuit, observations first then
/// memories, optional citation-validated model answer, deterministic fallback and save-as.
pub async fn reflect(
    pool: &PgPool,
    organization_id: Uuid,
    visibility: &RecallVisibility,
    actor_id: Uuid,
    request: &ReflectRequest,
) -> anyhow::Result<ReflectResponse> {
    let query = request.query.trim().to_string();
    let max_chars = request
        .max_chars
        .unwrap_or(DEFAULT_MODEL_CHARS)
        .clamp(200, MAX_MODEL_CHARS);
    let watermark = memory_watermark(
        pool,
        organization_id,
        request.project_id,
        request.agent_id,
        visibility,
    )
    .await?;

    let selected_model: Option<BrainMentalModel> = if let Some(model_id) = request.mental_model_id {
        load_model(pool, organization_id, model_id).await?
    } else {
        let candidates = find_models_by_query(
            pool,
            organization_id,
            visibility,
            request.project_id,
            request.agent_id,
            &query,
        )
        .await?;
        candidates
            .iter()
            .find(|model| {
                model.status == "active" && model_is_fresh(model.last_memory_seen_at, watermark)
            })
            .cloned()
            .or_else(|| candidates.into_iter().next())
    };

    if let Some(model) = &selected_model {
        let fresh =
            model.status == "active" && model_is_fresh(model.last_memory_seen_at, watermark);
        if fresh {
            return Ok(ReflectResponse {
                answer: model.content.clone(),
                query,
                citations: citations_from_model_structured(model),
                mental_model: Some(model.clone()),
                used_model_route: false,
                fallback_reason: None,
                fresh_short_circuit: true,
                refreshed: false,
                watermark: Some(model.last_refreshed_at),
            });
        }
    }

    let context = ScopeContext {
        project_id: request.project_id,
        agent_id: request.agent_id,
        visibility: visibility.clone(),
    };
    let (citations, evidence) =
        recall_scope_evidence(pool, organization_id, &context, &query, max_chars).await?;
    let _ = evidence;
    let fallback_bundle =
        build_evidence_bundle(&format!("Mental model: {}", query), &citations, max_chars);
    let mut answer = fallback_bundle.clone();
    let mut cited = citations.clone();
    let mut used_model_route = false;
    let mut fallback_reason: Option<String> = None;
    if request.use_model_route && !citations.is_empty() {
        match route_answer(pool, organization_id, &query, &citations).await {
            Ok(route_text) => match validate_cited_answer(&route_text, &citations) {
                Ok(valid_citations) => {
                    answer = truncate_chars(&route_text, max_chars);
                    cited = valid_citations;
                    used_model_route = true;
                }
                Err(reason) => {
                    fallback_reason = Some(reason);
                }
            },
            Err(reason) => {
                fallback_reason = Some(reason);
            }
        }
    } else if citations.is_empty() {
        fallback_reason = Some(
            "No stored evidence matched the request; returned the deterministic evidence bundle."
                .to_string(),
        );
    } else {
        fallback_reason =
            Some("Model route disabled; returned the deterministic evidence bundle.".to_string());
    }

    let structured = structured_evidence(
        &query,
        &cited,
        watermark,
        if used_model_route {
            "model_route"
        } else {
            "deterministic_bundle"
        },
    );
    let update_existing_id = if request.save_as.is_none() {
        selected_model.as_ref().map(|model| model.id)
    } else {
        None
    };
    let saved = save_reflect_model(
        pool,
        organization_id,
        request,
        update_existing_id,
        &answer,
        structured,
        &cited,
        watermark,
        actor_id,
    )
    .await?;
    let refreshed = saved.is_some() && selected_model.is_some();
    Ok(ReflectResponse {
        answer,
        query,
        citations: cited,
        mental_model: saved,
        used_model_route,
        fallback_reason,
        fresh_short_circuit: false,
        refreshed,
        watermark,
    })
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/brain/observations", get(list_observations_handler))
        .route(
            "/api/v1/brain/observations/consolidate",
            post(consolidate_handler),
        )
        .route(
            "/api/v1/brain/mental-models",
            get(list_mental_models).post(create_mental_model),
        )
        .route(
            "/api/v1/brain/mental-models/{model_id}",
            get(get_mental_model),
        )
        .route(
            "/api/v1/brain/mental-models/{model_id}/versions",
            get(list_mental_model_versions),
        )
        .route(
            "/api/v1/brain/mental-models/{model_id}/refresh",
            post(refresh_mental_model_handler),
        )
        .route("/api/v1/brain/reflect", post(reflect_handler))
}

fn require_contributor(role: Role) -> Result<(), ApiError> {
    if matches!(role, Role::Owner | Role::Admin | Role::Member) {
        Ok(())
    } else {
        Err(ApiError::forbidden(
            "Viewer role cannot change Brain memory.",
        ))
    }
}

async fn current_scope_visibility(state: &AppState, context: &AuthContext) -> RecallVisibility {
    RecallVisibility {
        privileged: matches!(context.role, Role::Owner | Role::Admin),
        accessible: crate::brain::plans::accessible_project_ids(state, context).await,
    }
}

async fn ensure_agent_membership(
    state: &AppState,
    context: &AuthContext,
    agent_id: Uuid,
) -> Result<(), ApiError> {
    let row: Option<(Uuid, Option<Uuid>)> =
        sqlx::query_as("SELECT organization_id, project_id FROM agent_registrations WHERE id = $1")
            .bind(agent_id)
            .fetch_optional(&state.db)
            .await
            .map_err(ApiError::internal)?;
    let Some((organization_id, project_id)) = row else {
        return Err(ApiError::validation("Agent not found."));
    };
    if organization_id != context.organization.id {
        return Err(ApiError::validation("Agent not found."));
    }
    if let Some(project_id) = project_id {
        if !can_access_project_id(state, context, Some(project_id)).await {
            return Err(ApiError::forbidden(
                "Access denied: you are not assigned to this project",
            ));
        }
    }
    Ok(())
}

async fn ensure_target_membership(
    state: &AppState,
    context: &AuthContext,
    target: &BrainScopeTarget,
) -> Result<(), ApiError> {
    let project_id = match target.scope.as_str() {
        "project" => target.project_id,
        "team" => sqlx::query_scalar("SELECT project_id FROM project_teams WHERE id = $1")
            .bind(target.team_id)
            .fetch_optional(&state.db)
            .await
            .map_err(ApiError::internal)?,
        "agent" => sqlx::query_scalar("SELECT project_id FROM agent_registrations WHERE id = $1")
            .bind(target.agent_id)
            .fetch_optional(&state.db)
            .await
            .map_err(ApiError::internal)?
            .flatten(),
        _ => None,
    };
    if let Some(project_id) = project_id {
        if !can_access_project_id(state, context, Some(project_id)).await {
            return Err(ApiError::forbidden(
                "Access denied: you are not assigned to this project",
            ));
        }
    }
    Ok(())
}

async fn authorize_model_access(
    state: &AppState,
    headers: &HeaderMap,
    context: &AuthContext,
    model: &BrainMentalModel,
) -> Result<(), ApiError> {
    if model.organization_id != context.organization.id {
        return Err(ApiError::not_found("Mental model not found."));
    }
    match model.scope.as_str() {
        "project" => {
            let Some(project_id) = model.project_id else {
                return Err(ApiError::forbidden("Mental model scope is invalid."));
            };
            guards::ensure_project_access(state, headers, project_id).await?;
            if !can_access_project_id(state, context, Some(project_id)).await {
                return Err(ApiError::forbidden(
                    "Access denied: you are not assigned to this project",
                ));
            }
        }
        "team" => {
            let project_id: Option<Uuid> =
                sqlx::query_scalar("SELECT project_id FROM project_teams WHERE id = $1")
                    .bind(model.team_id)
                    .fetch_optional(&state.db)
                    .await
                    .map_err(ApiError::internal)?;
            if let Some(project_id) = project_id {
                if !can_access_project_id(state, context, Some(project_id)).await {
                    return Err(ApiError::forbidden(
                        "Access denied: you are not assigned to this project",
                    ));
                }
            }
        }
        "agent" => {
            let Some(agent_id) = model.agent_id else {
                return Err(ApiError::forbidden("Mental model scope is invalid."));
            };
            guards::ensure_agent_access(state, headers, agent_id).await?;
            ensure_agent_membership(state, context, agent_id).await?;
        }
        "owner" if context.role != Role::Owner || model.owner_user_id != Some(context.user.id) => {
            return Err(ApiError::forbidden(
                "Owner mental models are private to their creator.",
            ));
        }
        _ => {}
    }
    Ok(())
}

#[utoipa::path(
    get,
    path = "/api/v1/brain/observations",
    tag = "brain",
    params(ObservationQuery),
    responses(
        (status = 200, description = "Consolidated observations in the visible scope", body = Vec<BrainObservation>),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn list_observations_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ObservationQuery>,
) -> Result<Json<Vec<BrainObservation>>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    if let Some(project_id) = query.project_id {
        guards::ensure_project_access(&state, &headers, project_id).await?;
        if !can_access_project_id(&state, &context, Some(project_id)).await {
            return Err(ApiError::forbidden(
                "Access denied: you are not assigned to this project",
            ));
        }
    }
    if let Some(agent_id) = query.agent_id {
        guards::ensure_agent_access(&state, &headers, agent_id).await?;
        ensure_agent_membership(&state, &context, agent_id).await?;
    }
    let visibility = current_scope_visibility(&state, &context).await;
    let observations = list_observations_in_scope(
        &state.db,
        context.organization.id,
        &visibility,
        query.project_id,
        query.agent_id,
        query.include_stale.unwrap_or(false),
        query.key.as_deref(),
    )
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(observations))
}

#[derive(Debug, Default, Deserialize, ToSchema)]
pub struct ConsolidatePayload {
    #[serde(default, rename = "projectId")]
    pub project_id: Option<Uuid>,
}

#[utoipa::path(
    post,
    path = "/api/v1/brain/observations/consolidate",
    tag = "brain",
    request_body = ConsolidatePayload,
    responses(
        (status = 200, description = "Deterministic consolidation completed", body = ConsolidateResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn consolidate_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<ConsolidatePayload>,
) -> Result<Json<ConsolidateResponse>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    require_contributor(context.role)?;
    if let Some(project_id) = payload.project_id {
        guards::ensure_project_access(&state, &headers, project_id).await?;
        if !can_access_project_id(&state, &context, Some(project_id)).await {
            return Err(ApiError::forbidden(
                "Access denied: you are not assigned to this project",
            ));
        }
    }
    let response = consolidate_organization(&state.db, context.organization.id)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(response))
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreateMentalModelPayload {
    pub scope: String,
    #[serde(rename = "scopeId", default)]
    pub scope_id: Option<Uuid>,
    pub name: String,
    #[serde(rename = "sourceQuery", default)]
    pub source_query: String,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub structured: Option<Value>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(rename = "sourceObservationIds", default)]
    pub source_observation_ids: Vec<Uuid>,
}

#[utoipa::path(
    post,
    path = "/api/v1/brain/mental-models",
    tag = "brain",
    request_body = CreateMentalModelPayload,
    responses(
        (status = 200, description = "Mental model created", body = BrainMentalModel),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 422, description = "Invalid mental model", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn create_mental_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateMentalModelPayload>,
) -> Result<Json<BrainMentalModel>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    require_contributor(context.role)?;
    let name = payload.name.trim();
    if name.is_empty() || name.chars().count() > 120 {
        return Err(ApiError::validation(
            "Mental model name must contain 1 to 120 characters.",
        ));
    }
    if payload.tags.len() > 40 {
        return Err(ApiError::validation(
            "Mental models accept at most 40 tags.",
        ));
    }
    let target = super::scoped_api::authorize_target(
        &state,
        &headers,
        &context,
        &payload.scope,
        payload.scope_id,
    )
    .await?;
    ensure_target_membership(&state, &context, &target).await?;
    let context_scope = context_for_target(&state.db, &target)
        .await
        .map_err(ApiError::internal)?;
    let watermark = memory_watermark(
        &state.db,
        context.organization.id,
        context_scope.project_id,
        context_scope.agent_id,
        &context_scope.visibility,
    )
    .await
    .map_err(ApiError::internal)?;
    let source_query = if payload.source_query.trim().is_empty() {
        name.to_string()
    } else {
        payload.source_query.trim().to_string()
    };
    let (content, structured, source_observation_ids) = match payload.content {
        Some(content) if !content.trim().is_empty() => {
            let structured = payload
                .structured
                .unwrap_or_else(|| structured_evidence(&source_query, &[], watermark, "manual"));
            (content, structured, payload.source_observation_ids)
        }
        _ => {
            let (citations, _) = recall_scope_evidence(
                &state.db,
                context.organization.id,
                &context_scope,
                &source_query,
                DEFAULT_MODEL_CHARS,
            )
            .await
            .map_err(ApiError::internal)?;
            let content = build_evidence_bundle(
                &format!("Mental model: {name}"),
                &citations,
                DEFAULT_MODEL_CHARS,
            );
            let structured =
                structured_evidence(&source_query, &citations, watermark, "deterministic");
            let ids = citations
                .iter()
                .filter(|citation| citation.source == "observation")
                .map(|citation| citation.id)
                .collect();
            (content, structured, ids)
        }
    };
    let model = create_model_row(
        &state.db,
        context.organization.id,
        &target,
        name,
        &source_query,
        &content,
        structured,
        &payload.tags,
        "active",
        &source_observation_ids,
        watermark,
        Some(context.user.id),
    )
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(model))
}

#[derive(Debug, Deserialize, IntoParams, ToSchema)]
pub struct MentalModelQuery {
    #[serde(rename = "projectId")]
    pub project_id: Option<Uuid>,
    #[serde(rename = "agentId")]
    pub agent_id: Option<Uuid>,
    #[serde(rename = "includeStale")]
    pub include_stale: Option<bool>,
    pub q: Option<String>,
}

#[utoipa::path(
    get,
    path = "/api/v1/brain/mental-models",
    tag = "brain",
    params(MentalModelQuery),
    responses(
        (status = 200, description = "Mental models in the visible scope", body = Vec<BrainMentalModel>),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn list_mental_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<MentalModelQuery>,
) -> Result<Json<Vec<BrainMentalModel>>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    if let Some(project_id) = query.project_id {
        guards::ensure_project_access(&state, &headers, project_id).await?;
        if !can_access_project_id(&state, &context, Some(project_id)).await {
            return Err(ApiError::forbidden(
                "Access denied: you are not assigned to this project",
            ));
        }
    }
    if let Some(agent_id) = query.agent_id {
        guards::ensure_agent_access(&state, &headers, agent_id).await?;
        ensure_agent_membership(&state, &context, agent_id).await?;
    }
    let visibility = current_scope_visibility(&state, &context).await;
    let models = list_models_in_scope(
        &state.db,
        context.organization.id,
        &visibility,
        query.project_id,
        query.agent_id,
        query.include_stale.unwrap_or(false),
        query.q.as_deref(),
    )
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(models))
}

#[utoipa::path(
    get,
    path = "/api/v1/brain/mental-models/{model_id}",
    tag = "brain",
    params(("model_id" = Uuid, Path, description = "Mental model identifier")),
    responses(
        (status = 200, description = "Mental model", body = BrainMentalModel),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn get_mental_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model_id): Path<Uuid>,
) -> Result<Json<BrainMentalModel>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let model = load_model(&state.db, context.organization.id, model_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("Mental model not found."))?;
    authorize_model_access(&state, &headers, &context, &model).await?;
    Ok(Json(model))
}

#[utoipa::path(
    get,
    path = "/api/v1/brain/mental-models/{model_id}/versions",
    tag = "brain",
    params(("model_id" = Uuid, Path, description = "Mental model identifier")),
    responses(
        (status = 200, description = "Immutable mental model history", body = Vec<BrainMentalModelVersion>),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn list_mental_model_versions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model_id): Path<Uuid>,
) -> Result<Json<Vec<BrainMentalModelVersion>>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let model = load_model(&state.db, context.organization.id, model_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("Mental model not found."))?;
    authorize_model_access(&state, &headers, &context, &model).await?;
    let versions = list_model_versions(&state.db, context.organization.id, model_id)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(versions))
}

#[derive(Debug, Default, Deserialize, ToSchema)]
pub struct RefreshPayload {
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct RefreshResponse {
    pub model: BrainMentalModel,
    pub refreshed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub watermark: Option<DateTime<Utc>>,
}

#[utoipa::path(
    post,
    path = "/api/v1/brain/mental-models/{model_id}/refresh",
    tag = "brain",
    params(("model_id" = Uuid, Path, description = "Mental model identifier")),
    request_body = RefreshPayload,
    responses(
        (status = 200, description = "Refreshed or unchanged mental model", body = RefreshResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "Not found", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn refresh_mental_model_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model_id): Path<Uuid>,
    Json(payload): Json<RefreshPayload>,
) -> Result<Json<RefreshResponse>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    require_contributor(context.role)?;
    let model = load_model(&state.db, context.organization.id, model_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("Mental model not found."))?;
    authorize_model_access(&state, &headers, &context, &model).await?;
    let (model, refreshed, watermark) =
        refresh_model_with(&state.db, context.organization.id, model_id, payload.force)
            .await
            .map_err(ApiError::from_store_error)?
            .ok_or_else(|| ApiError::not_found("Mental model not found."))?;
    Ok(Json(RefreshResponse {
        model,
        refreshed,
        watermark,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/brain/reflect",
    tag = "brain",
    request_body = ReflectRequest,
    responses(
        (status = 200, description = "Scope-bound reflection with citations", body = ReflectResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Forbidden", body = crate::api::auth::NodeErrorBody),
        (status = 422, description = "Invalid reflect request", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn reflect_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<ReflectRequest>,
) -> Result<Json<ReflectResponse>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    if request.query.trim().chars().count() < 2 {
        return Err(ApiError::validation(
            "Reflect query must contain at least 2 characters.",
        ));
    }
    if request.query.chars().count() > 4_000 {
        return Err(ApiError::validation(
            "Reflect query must be at most 4000 characters.",
        ));
    }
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
        ensure_agent_membership(&state, &context, agent_id).await?;
    }
    let mut model_ids = Vec::new();
    if let Some(model_id) = request.mental_model_id {
        model_ids.push(model_id);
    }
    if let Some(save_id) = request.save_as.as_ref().and_then(|save| save.id) {
        model_ids.push(save_id);
    }
    for model_id in model_ids {
        let model = load_model(&state.db, context.organization.id, model_id)
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(|| ApiError::not_found("Mental model not found."))?;
        authorize_model_access(&state, &headers, &context, &model).await?;
    }
    let visibility = current_scope_visibility(&state, &context).await;
    let response = reflect(
        &state.db,
        context.organization.id,
        &visibility,
        context.user.id,
        &request,
    )
    .await
    .map_err(ApiError::from_store_error)?;
    Ok(Json(response))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn citation(source: &str, id: Uuid) -> RecallCitation {
        RecallCitation {
            id,
            source: source.to_string(),
            title: "title".to_string(),
            content: "content".to_string(),
            score: 1.0,
            version: 1,
            stale: false,
            memory_type: None,
            fact_type: None,
            project_id: None,
            vertical_id: None,
            scope: Some("project".to_string()),
            status: Some("active".to_string()),
            confidence: None,
            tags: Vec::new(),
            proof_count: None,
            source_entry_ids: Vec::new(),
            source_entry_versions: Vec::new(),
            last_refreshed_at: None,
            last_memory_seen_at: None,
            is_fresh: None,
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn observation_key_is_normalized() {
        assert_eq!(
            normalize_observation_key("decision", "  Use PostgreSQL, please! "),
            "decision:use-postgresql-please"
        );
        assert_eq!(normalize_observation_key("", "!!!"), "memory:untitled");
    }

    #[test]
    fn citation_validation_rejects_unknown_ids_and_accepts_retrieved() {
        let known = Uuid::new_v4();
        let unknown = Uuid::new_v4();
        let citations = vec![citation("observation", known)];
        let good = format!("Use it [observation:{known}].");
        let selected = validate_cited_answer(&good, &citations).expect("valid");
        assert_eq!(selected.len(), 1);
        assert!(
            validate_cited_answer(&format!("Invented [observation:{unknown}]."), &citations)
                .is_err()
        );
        assert!(validate_cited_answer(&format!("Uncited uuid {unknown}."), &citations).is_err());
        assert!(validate_cited_answer("No citation at all.", &citations).is_err());
        let wrong_source = format!("Wrong prefix [memory:{known}].");
        assert!(validate_cited_answer(&wrong_source, &citations).is_err());
    }

    #[test]
    fn bundle_puts_observations_before_memories() {
        let observation = citation("observation", Uuid::new_v4());
        let mut memory = citation("memory", Uuid::new_v4());
        memory.title = "Memory title".to_string();
        let bundle = build_evidence_bundle("Mental model: test", &[observation, memory], 2_000);
        let obs_pos = bundle.find("## Observations").expect("observations");
        let mem_pos = bundle.find("## Memories").expect("memories");
        assert!(obs_pos < mem_pos);
    }
}

#[cfg(test)]
mod postgres_tests {
    use super::*;
    use crate::brain::scoped::{BrainScopeTarget, HumanMemoryDraft, ScopedBrainStore};
    use std::collections::HashSet;

    async fn pg_pool() -> Option<PgPool> {
        let Ok(url) = std::env::var("KEPLER_TEST_DATABASE_URL") else {
            eprintln!("KEPLER_TEST_DATABASE_URL is unset: skipping the PostgreSQL layer case");
            return None;
        };
        let pool = PgPool::connect(&url).await.expect("test database");
        sqlx::migrate!("../../migrations")
            .run(&pool)
            .await
            .expect("migrations");
        Some(pool)
    }

    async fn seed_org(pool: &PgPool, label: &str) -> (Uuid, Uuid, Uuid, Uuid) {
        let org = Uuid::new_v4();
        let user = Uuid::new_v4();
        let project = Uuid::new_v4();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(org)
            .bind(format!("{label}-{org}"))
            .execute(pool)
            .await
            .expect("organization");
        sqlx::query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'x')")
            .bind(user)
            .bind(format!("{user}@example.invalid"))
            .execute(pool)
            .await
            .expect("user");
        sqlx::query("INSERT INTO projects (id, name, organization_id) VALUES ($1, $2, $3)")
            .bind(project)
            .bind(format!("{label}-{project}"))
            .bind(org)
            .execute(pool)
            .await
            .expect("project");
        let team: Option<Uuid> =
            sqlx::query_scalar("SELECT id FROM project_teams WHERE project_id = $1")
                .bind(project)
                .fetch_optional(pool)
                .await
                .expect("team lookup");
        let team = match team {
            Some(team) => team,
            None => {
                let team = Uuid::new_v4();
                sqlx::query(
                    "INSERT INTO project_teams (id, organization_id, project_id) VALUES ($1, $2, $3)",
                )
                .bind(team)
                .bind(org)
                .bind(project)
                .execute(pool)
                .await
                .expect("team insert");
                team
            }
        };
        (org, user, project, team)
    }

    async fn seed_agent(pool: &PgPool, org: Uuid, project: Uuid) -> Uuid {
        let agent = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO agent_registrations \
                (id, organization_id, project_id, name, runtime, command) \
             VALUES ($1, $2, $3, $4, 'claude_code', 'true')",
        )
        .bind(agent)
        .bind(org)
        .bind(project)
        .bind(format!("agent-{agent}"))
        .execute(pool)
        .await
        .expect("agent");
        agent
    }

    fn target_project(project: Uuid) -> BrainScopeTarget {
        BrainScopeTarget {
            scope: "project".to_string(),
            owner_user_id: None,
            team_id: None,
            project_id: Some(project),
            agent_id: None,
        }
    }

    fn visibility_for(project: Uuid) -> RecallVisibility {
        RecallVisibility {
            privileged: false,
            accessible: HashSet::from([project]),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn seed_memory(
        pool: &PgPool,
        org: Uuid,
        target: &BrainScopeTarget,
        user: Uuid,
        memory_type: &str,
        title: &str,
        content: &str,
    ) -> Uuid {
        let row = ScopedBrainStore::new(pool.clone())
            .create_human_memory(
                org,
                target,
                HumanMemoryDraft {
                    kind: crate::brain::memory::kind_for_type(memory_type).to_string(),
                    memory_type: memory_type.to_string(),
                    title: title.to_string(),
                    content: content.to_string(),
                    repository_id: None,
                    vertical: None,
                    source: "test".to_string(),
                    author_name: "tester".to_string(),
                    confidence: 0.9,
                    evidence_refs: Vec::new(),
                    approved_decision: false,
                    fact_type: "world".to_string(),
                    actor_id: user,
                },
            )
            .await
            .expect("memory");
        row.id
    }

    #[tokio::test]
    async fn postgres_visibility_isolates_projects_and_organizations() {
        let Some(pool) = pg_pool().await else {
            return;
        };
        let (org, user, project, team) = seed_org(&pool, "recall-vis").await;
        let (other_org, other_user, other_project, _) = seed_org(&pool, "recall-other").await;
        let agent = seed_agent(&pool, org, project).await;
        let store = ScopedBrainStore::new(pool.clone());

        let project_memory = seed_memory(
            &pool,
            org,
            &target_project(project),
            user,
            "project_fact",
            "Visible project fact",
            "The project uses quasar routing.",
        )
        .await;
        let org_memory = {
            let row = store
                .create_human_memory(
                    org,
                    &BrainScopeTarget {
                        scope: "organization".to_string(),
                        owner_user_id: None,
                        team_id: None,
                        project_id: None,
                        agent_id: None,
                    },
                    HumanMemoryDraft {
                        kind: "context".to_string(),
                        memory_type: "operational_knowledge".to_string(),
                        title: "Visible org fact".to_string(),
                        content: "Organization guidance.".to_string(),
                        repository_id: None,
                        vertical: None,
                        source: "test".to_string(),
                        author_name: "tester".to_string(),
                        confidence: 0.9,
                        evidence_refs: Vec::new(),
                        approved_decision: false,
                        fact_type: "world".to_string(),
                        actor_id: user,
                    },
                )
                .await
                .expect("org memory");
            row.id
        };
        let owner_memory = {
            let row = store
                .create_human_memory(
                    org,
                    &BrainScopeTarget {
                        scope: "owner".to_string(),
                        owner_user_id: Some(user),
                        team_id: None,
                        project_id: None,
                        agent_id: None,
                    },
                    HumanMemoryDraft {
                        kind: "preference".to_string(),
                        memory_type: "user_preference".to_string(),
                        title: "Visible owner fact".to_string(),
                        content: "Owner preference.".to_string(),
                        repository_id: None,
                        vertical: None,
                        source: "test".to_string(),
                        author_name: "tester".to_string(),
                        confidence: 0.9,
                        evidence_refs: Vec::new(),
                        approved_decision: false,
                        fact_type: "experience".to_string(),
                        actor_id: user,
                    },
                )
                .await
                .expect("owner memory");
            row.id
        };
        let team_memory = {
            let row = store
                .create_human_memory(
                    org,
                    &BrainScopeTarget {
                        scope: "team".to_string(),
                        owner_user_id: None,
                        team_id: Some(team),
                        project_id: None,
                        agent_id: None,
                    },
                    HumanMemoryDraft {
                        kind: "standard".to_string(),
                        memory_type: "coding_convention".to_string(),
                        title: "Visible team fact".to_string(),
                        content: "Team convention.".to_string(),
                        repository_id: None,
                        vertical: None,
                        source: "test".to_string(),
                        author_name: "tester".to_string(),
                        confidence: 0.9,
                        evidence_refs: Vec::new(),
                        approved_decision: false,
                        fact_type: "world".to_string(),
                        actor_id: user,
                    },
                )
                .await
                .expect("team memory");
            row.id
        };
        let agent_memory = {
            let row = store
                .create_human_memory(
                    org,
                    &BrainScopeTarget {
                        scope: "agent".to_string(),
                        owner_user_id: None,
                        team_id: None,
                        project_id: None,
                        agent_id: Some(agent),
                    },
                    HumanMemoryDraft {
                        kind: "memory".to_string(),
                        memory_type: "agent".to_string(),
                        title: "Visible agent fact".to_string(),
                        content: "Agent memory.".to_string(),
                        repository_id: None,
                        vertical: None,
                        source: "test".to_string(),
                        author_name: "tester".to_string(),
                        confidence: 0.9,
                        evidence_refs: Vec::new(),
                        approved_decision: false,
                        fact_type: "experience".to_string(),
                        actor_id: user,
                    },
                )
                .await
                .expect("agent memory");
            row.id
        };
        let other_project_same_org = {
            let id = Uuid::new_v4();
            sqlx::query("INSERT INTO projects (id, name, organization_id) VALUES ($1, $2, $3)")
                .bind(id)
                .bind(format!("other-{id}"))
                .bind(org)
                .execute(&pool)
                .await
                .expect("second project");
            id
        };
        let secret_project = seed_memory(
            &pool,
            org,
            &target_project(other_project_same_org),
            user,
            "project_fact",
            "Secret second project",
            "Another project secret.",
        )
        .await;
        let secret_org_memory = seed_memory(
            &pool,
            other_org,
            &target_project(other_project),
            other_user,
            "project_fact",
            "Secret other org",
            "Foreign organization data.",
        )
        .await;
        let obs_visible = Uuid::new_v4();
        let obs_secret = Uuid::new_v4();
        for (id, pid, statement) in [
            (obs_visible, project, "Visible observation probe"),
            (
                obs_secret,
                other_project_same_org,
                "Secret observation probe",
            ),
        ] {
            sqlx::query(
                "INSERT INTO brain_observations \
                    (id, organization_id, scope, project_id, observation_key, statement) \
                 VALUES ($1, $2, 'project', $3, $4, $5)",
            )
            .bind(id)
            .bind(org)
            .bind(pid)
            .bind(format!("key-{id}"))
            .bind(statement)
            .execute(&pool)
            .await
            .expect("observation");
        }
        let model_visible = Uuid::new_v4();
        let model_secret = Uuid::new_v4();
        for (id, pid, name) in [
            (model_visible, project, "Visible mental model"),
            (model_secret, other_project_same_org, "Secret mental model"),
        ] {
            sqlx::query(
                "INSERT INTO brain_mental_models \
                    (id, organization_id, scope, project_id, name, source_query, content, \
                     last_memory_seen_at) \
                 VALUES ($1, $2, 'project', $3, $4, 'query', 'body', now())",
            )
            .bind(id)
            .bind(org)
            .bind(pid)
            .bind(name)
            .execute(&pool)
            .await
            .expect("model");
        }

        let response = recall(
            &pool,
            org,
            &visibility_for(project),
            &RecallRequest {
                query: String::new(),
                project_id: Some(project),
                agent_id: Some(agent),
                limit: Some(50),
                max_chars: Some(20_000),
                include_memories: true,
                include_observations: true,
                include_mental_models: true,
                ..RecallRequest::default()
            },
        )
        .await
        .expect("recall");
        let ids: Vec<Uuid> = response.citations.iter().map(|c| c.id).collect();
        for visible in [
            project_memory,
            org_memory,
            owner_memory,
            team_memory,
            agent_memory,
            obs_visible,
            model_visible,
        ] {
            assert!(ids.contains(&visible), "visible id missing: {visible}");
        }
        for secret in [secret_project, secret_org_memory, obs_secret, model_secret] {
            assert!(!ids.contains(&secret), "secret id leaked: {secret}");
        }
    }

    #[tokio::test]
    async fn postgres_fts_finds_one_row_beyond_the_in_memory_limit() {
        let Some(pool) = pg_pool().await else {
            return;
        };
        let (org, user, project, _) = seed_org(&pool, "recall-fts").await;
        let rare_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO scoped_brain_entries \
                (id, organization_id, scope, project_id, kind, title, content, status, version, \
                 created_by, updated_by, created_at, updated_at) \
             VALUES ($1, $2, 'project', $3, 'context', 'Quasaring migration', \
                     'quasarite unique production fact', 'active', 1, $4, $4, \
                     now() - interval '2 hours', now() - interval '2 hours')",
        )
        .bind(rare_id)
        .bind(org)
        .bind(project)
        .bind(user)
        .execute(&pool)
        .await
        .expect("rare row");
        sqlx::query(
            "INSERT INTO scoped_brain_entries \
                (id, organization_id, scope, project_id, kind, title, content, status, version, \
                 created_by, updated_by, created_at, updated_at) \
             SELECT gen_random_uuid(), $1, 'project', $2, 'context', 'filler ' || g, \
                    'ordinary filler text number ' || g, 'active', 1, $3, $3, \
                    now() + (g || ' seconds')::interval, now() + (g || ' seconds')::interval \
             FROM generate_series(1, 550) AS g",
        )
        .bind(org)
        .bind(project)
        .bind(user)
        .execute(&pool)
        .await
        .expect("filler rows");
        let store = ScopedBrainStore::new(pool.clone());
        let listed = store.list_human_memories(org, false).await.expect("list");
        assert_eq!(listed.len(), 500);
        assert!(listed.iter().all(|row| row.id != rare_id));

        let response = recall(
            &pool,
            org,
            &visibility_for(project),
            &RecallRequest {
                query: "quasarite".to_string(),
                project_id: Some(project),
                limit: Some(5),
                max_chars: Some(4_000),
                include_memories: true,
                include_observations: false,
                include_mental_models: false,
                ..RecallRequest::default()
            },
        )
        .await
        .expect("recall");
        assert_eq!(response.citations.first().map(|c| c.id), Some(rare_id));
        let candidates = crate::brain::recall::recall_memory_candidates(
            &pool,
            org,
            Some(project),
            &[],
            "quasarite",
            &visibility_for(project).accessible,
            false,
            5,
        )
        .await
        .expect("candidates");
        assert_eq!(candidates.first().map(|c| c.id), Some(rare_id));
    }

    #[tokio::test]
    async fn postgres_recall_respects_the_character_budget_and_returns_citations() {
        let Some(pool) = pg_pool().await else {
            return;
        };
        let (org, user, project, _) = seed_org(&pool, "recall-budget").await;
        for index in 0..6 {
            seed_memory(
                &pool,
                org,
                &target_project(project),
                user,
                "project_fact",
                &format!("Budget memory {index}"),
                &format!("budgetword {}", "x".repeat(450)),
            )
            .await;
        }
        let response = recall(
            &pool,
            org,
            &visibility_for(project),
            &RecallRequest {
                query: "budgetword".to_string(),
                project_id: Some(project),
                limit: Some(10),
                max_chars: Some(650),
                include_memories: true,
                include_observations: false,
                include_mental_models: false,
                ..RecallRequest::default()
            },
        )
        .await
        .expect("recall");
        assert!(!response.citations.is_empty());
        assert!(response.used_chars <= 650);
        assert_eq!(response.max_chars, 650);
        let recounted: usize = response
            .citations
            .iter()
            .map(|c| c.title.chars().count() + 1 + c.content.chars().count())
            .sum();
        assert_eq!(recounted, response.used_chars);
        assert!(response.truncated);
        assert!(response.citations.iter().any(|c| c.content.ends_with('…')));
        assert!(response
            .citations
            .iter()
            .all(|c| c.source == "memory" && c.version >= 1 && !c.stale && c.score >= 0.0));
        assert!(response
            .citations
            .windows(2)
            .all(|pair| pair[0].score >= pair[1].score));
    }

    #[tokio::test]
    async fn postgres_replay_idempotency_proof_count_and_supersede_history() {
        let Some(pool) = pg_pool().await else {
            return;
        };
        let (org, user, project, _) = seed_org(&pool, "retain").await;
        let target = target_project(project);
        let first = seed_memory(
            &pool,
            org,
            &target,
            user,
            "project_fact",
            "Cache policy",
            "Use Redis for sessions",
        )
        .await;
        let replay = seed_memory(
            &pool,
            org,
            &target,
            user,
            "project_fact",
            "Cache policy",
            "Use Redis for sessions",
        )
        .await;
        assert_eq!(first, replay);
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM scoped_brain_entries WHERE organization_id = $1 AND title = 'Cache policy'",
        )
        .bind(org)
        .fetch_one(&pool)
        .await
        .expect("count");
        assert_eq!(count, 1);
        let first_hash: Option<String> =
            sqlx::query_scalar("SELECT content_hash FROM scoped_brain_entries WHERE id = $1")
                .bind(first)
                .fetch_one(&pool)
                .await
                .expect("hash");
        assert!(first_hash.is_some());

        let observation = retain_entry(&pool, org, first)
            .await
            .expect("retain")
            .expect("observation");
        assert_eq!(observation.proof_count, 1);
        assert_eq!(observation.source_entry_ids, vec![first]);
        let observation = retain_entry(&pool, org, first)
            .await
            .expect("retain replay")
            .expect("observation");
        assert_eq!(observation.proof_count, 1);
        assert_eq!(observation.source_entry_ids.len(), 1);

        // A second active entry supporting the same statement raises the proof count.
        let second = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO scoped_brain_entries \
                (id, organization_id, scope, project_id, kind, memory_type, title, content, \
                 status, version, created_by, updated_by, created_at, updated_at) \
             VALUES ($1, $2, 'project', $3, 'context', 'project_fact', 'Cache policy', \
                     'Use Redis for sessions', 'active', 1, $4, $4, now(), now())",
        )
        .bind(second)
        .bind(org)
        .bind(project)
        .bind(user)
        .execute(&pool)
        .await
        .expect("second source");
        let observation = retain_entry(&pool, org, second)
            .await
            .expect("retain second")
            .expect("observation");
        assert_eq!(observation.proof_count, 2);
        assert_eq!(observation.source_entry_ids.len(), 2);

        // A contradiction keeps the old statement in history and resets proof count.
        let contradiction = seed_memory(
            &pool,
            org,
            &target,
            user,
            "project_fact",
            "Cache policy",
            "Use Memcached for sessions instead",
        )
        .await;
        let observation = retain_entry(&pool, org, contradiction)
            .await
            .expect("retain contradiction")
            .expect("observation");
        assert_eq!(observation.proof_count, 1);
        assert_eq!(observation.source_entry_ids, vec![contradiction]);
        let history = observation.history.as_array().expect("history array");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["reason"], "superseded");
        assert!(history[0]["statement"]
            .as_str()
            .expect("statement")
            .contains("Use Redis for sessions"));
        assert_eq!(history[0]["proof_count"], 2);
        let observation = retain_entry(&pool, org, contradiction)
            .await
            .expect("replay contradiction")
            .expect("observation");
        assert_eq!(observation.proof_count, 1);
        assert_eq!(observation.history.as_array().map(Vec::len), Some(1));

        let listed = list_observations_in_scope(
            &pool,
            org,
            &visibility_for(project),
            Some(project),
            None,
            true,
            Some(&observation.observation_key),
        )
        .await
        .expect("list observations");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].history.as_array().map(Vec::len), Some(1));
        let recalled = recall(
            &pool,
            org,
            &visibility_for(project),
            &RecallRequest {
                query: "Memcached sessions".to_string(),
                project_id: Some(project),
                include_memories: false,
                include_observations: true,
                include_mental_models: false,
                ..RecallRequest::default()
            },
        )
        .await
        .expect("recall observation");
        assert_eq!(recalled.citations[0].version, 2);

        // Archiving every active source marks the observation stale with history.
        for id in [first, second, contradiction] {
            sqlx::query("UPDATE scoped_brain_entries SET status = 'archived' WHERE id = $1")
                .bind(id)
                .execute(&pool)
                .await
                .expect("archive");
        }
        let summary = consolidate_organization(&pool, org)
            .await
            .expect("consolidate");
        assert_eq!(summary.entries_scanned, 0);
        assert_eq!(summary.stale_marked, 1);
        let listed = list_observations_in_scope(
            &pool,
            org,
            &visibility_for(project),
            Some(project),
            None,
            true,
            Some(&observation.observation_key),
        )
        .await
        .expect("list stale");
        assert!(listed[0].stale);
        assert_eq!(listed[0].history.as_array().map(Vec::len), Some(2));
        assert_eq!(listed[0].history[1]["reason"], "sources_inactive");
    }

    #[tokio::test]
    async fn postgres_mental_model_refresh_delta_and_prompt_freshness() {
        let Some(pool) = pg_pool().await else {
            return;
        };
        let (org, user, project, _) = seed_org(&pool, "model").await;
        let target = target_project(project);
        let first = seed_memory(
            &pool,
            org,
            &target,
            user,
            "project_fact",
            "Alpha finding",
            "Alpha beacon runs in the worker",
        )
        .await;
        retain_entry(&pool, org, first).await.expect("retain");
        let visibility = visibility_for(project);
        let watermark1 = memory_watermark(&pool, org, Some(project), None, &visibility)
            .await
            .expect("watermark")
            .expect("watermark exists");
        let model = create_model_row(
            &pool,
            org,
            &target,
            "Architecture model",
            "alpha beacon",
            "old snapshot",
            json!({"citations": []}),
            &[],
            "active",
            &[],
            Some(watermark1),
            Some(user),
        )
        .await
        .expect("model");
        let (same, refreshed, _) = refresh_model_with(&pool, org, model.id, false)
            .await
            .expect("refresh")
            .expect("model");
        assert!(!refreshed);
        assert_eq!(same.version, 1);
        assert_eq!(same.content, "old snapshot");
        assert_eq!(
            same.last_refreshed_at.timestamp_micros(),
            model.last_refreshed_at.timestamp_micros()
        );

        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        let second = seed_memory(
            &pool,
            org,
            &target,
            user,
            "project_fact",
            "Beta finding",
            "Beta beacon changed the queue",
        )
        .await;
        retain_entry(&pool, org, second).await.expect("retain");
        let text = crate::brain::prompt::load(&pool, project, None)
            .await
            .expect("prompt notes");
        assert!(!text.contains("Architecture model"));

        let (updated, refreshed, watermark2) = refresh_model_with(&pool, org, model.id, false)
            .await
            .expect("refresh delta")
            .expect("model");
        assert!(refreshed);
        assert_eq!(updated.version, 2);
        assert!(updated.last_memory_seen_at >= watermark2);
        assert!(updated.content.contains("Alpha finding"));
        assert!(updated.content.contains("Beta finding"));
        let versions = list_model_versions(&pool, org, model.id)
            .await
            .expect("versions");
        assert_eq!(versions.len(), 2);
        assert_eq!(versions[0].version, 2);
        assert_eq!(versions[1].content, "old snapshot");
        let text = crate::brain::prompt::load(&pool, project, None)
            .await
            .expect("prompt notes");
        assert!(text.contains("Architecture model"));
        assert!(text.contains("mental model · fresh · v2"));
        let (same, refreshed, _) = refresh_model_with(&pool, org, model.id, false)
            .await
            .expect("refresh no change")
            .expect("model");
        assert!(!refreshed);
        assert_eq!(same.version, 2);
        let stale = create_model_row(
            &pool,
            org,
            &target,
            "Stale status model",
            "gamma",
            "stale snapshot",
            json!({"citations": []}),
            &[],
            "stale",
            &[],
            Some(watermark2.unwrap_or(watermark1)),
            Some(user),
        )
        .await
        .expect("stale model");
        assert_eq!(stale.status, "stale");
        let text = crate::brain::prompt::load(&pool, project, None)
            .await
            .expect("prompt notes");
        assert!(!text.contains("Stale status model"));
    }

    #[tokio::test]
    async fn postgres_reflect_falls_back_saves_and_short_circuits_fresh_models() {
        let Some(pool) = pg_pool().await else {
            return;
        };
        let (org, user, project, _) = seed_org(&pool, "reflect").await;
        let target = target_project(project);
        let memory = seed_memory(
            &pool,
            org,
            &target,
            user,
            "engineering_decision",
            "Deploy rule",
            "Use blue green deployment for the shop",
        )
        .await;
        let observation = retain_entry(&pool, org, memory)
            .await
            .expect("retain")
            .expect("observation");
        let visibility = visibility_for(project);
        let request = ReflectRequest {
            query: "blue green deployment".to_string(),
            project_id: Some(project),
            agent_id: None,
            max_chars: Some(1_200),
            mental_model_id: None,
            save_as: None,
            use_model_route: true,
        };
        let first = reflect(&pool, org, &visibility, user, &request)
            .await
            .expect("reflect");
        assert!(!first.fresh_short_circuit);
        assert!(!first.used_model_route);
        assert!(first.fallback_reason.is_some());
        assert!(first
            .answer
            .contains(&format!("[observation:{}]", observation.id)));
        assert!(first.citations.iter().any(|c| c.id == memory));
        let obs_pos = first.answer.find("## Observations").expect("obs");
        let mem_pos = first.answer.find("## Memories").expect("mem");
        assert!(obs_pos < mem_pos);

        let save_request = ReflectRequest {
            save_as: Some(ReflectSaveAs {
                id: None,
                name: Some("Deploy mental model".to_string()),
                tags: vec!["deploy".to_string()],
            }),
            ..request.clone()
        };
        let saved = reflect(&pool, org, &visibility, user, &save_request)
            .await
            .expect("reflect save");
        let model = saved.mental_model.expect("saved model");
        assert_eq!(model.name, "Deploy mental model");
        assert_eq!(model.version, 1);
        assert_eq!(model.tags, vec!["deploy".to_string()]);

        let second = reflect(&pool, org, &visibility, user, &request)
            .await
            .expect("reflect fresh");
        assert!(second.fresh_short_circuit);
        assert!(!second.refreshed);
        assert_eq!(second.answer, model.content);
        assert_eq!(
            second.mental_model.as_ref().map(|m| (m.id, m.version)),
            Some((model.id, 1))
        );
        assert_eq!(second.citations.len(), saved.citations.len());

        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        let memory2 = seed_memory(
            &pool,
            org,
            &target,
            user,
            "engineering_decision",
            "Deploy follow-up",
            "Add canary checks before blue green cutover",
        )
        .await;
        retain_entry(&pool, org, memory2).await.expect("retain 2");
        let third = reflect(&pool, org, &visibility, user, &request)
            .await
            .expect("reflect delta");
        assert!(!third.fresh_short_circuit);
        assert!(third.refreshed);
        let refreshed_model = third.mental_model.expect("refreshed model");
        assert_eq!(refreshed_model.id, model.id);
        assert_eq!(refreshed_model.version, 2);
        let versions = list_model_versions(&pool, org, model.id)
            .await
            .expect("versions");
        assert_eq!(versions.len(), 2);
    }
}
