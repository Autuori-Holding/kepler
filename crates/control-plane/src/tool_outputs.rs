//! Tool outputs (context mode): full bounded worker, verify and review output stored in PostgreSQL,
//! retrieved in bounded chunks and searched with built-in full-text search. Prompts, retries and
//! evidence only receive a small preview plus the stable handle of the row.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use kepler_swarm_engine::{OutputRecord, OutputSink, OutputSinkFuture, StoredOutput};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{api::guards, audit::NewAudit, error::ApiError, state::AppState};

pub const DEFAULT_CHUNK_CHARS: usize = 16 * 1024;
pub const MAX_CHUNK_CHARS: usize = 64 * 1024;
pub const MAX_SEARCH_LIMIT: usize = 50;
pub const MAX_SEARCH_SNIPPET_CHARS: usize = 400;
const MAX_LABEL_CHARS: usize = 300;

const TOOL_OUTPUT_COLUMNS: &str = "id, handle, organization_id, project_id, run_id, task_id, \
    kind, label, bytes, total_bytes, sha256, truncated, created_at, accessed_at";

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/tool-outputs/search", get(search_tool_outputs))
        .route("/api/v1/tool-outputs/purge", post(purge_tool_outputs))
        .route("/api/v1/tool-outputs/{output_id}", get(get_tool_output))
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ToolOutputRecord {
    pub id: Uuid,
    pub handle: String,
    pub organization_id: Uuid,
    pub project_id: Option<Uuid>,
    pub run_id: Option<Uuid>,
    pub task_id: Option<Uuid>,
    pub kind: String,
    pub label: String,
    pub bytes: i64,
    pub total_bytes: i64,
    pub sha256: String,
    pub content: String,
    pub truncated: bool,
    pub created_at: DateTime<Utc>,
    pub accessed_at: DateTime<Utc>,
}

/// The internal write shape. Only the orchestrator and tests write tool outputs.
#[derive(Debug, Clone)]
pub struct NewToolOutput {
    pub organization_id: Uuid,
    pub project_id: Option<Uuid>,
    pub run_id: Option<Uuid>,
    pub task_id: Option<Uuid>,
    pub kind: String,
    pub label: String,
    pub content: String,
    pub total_bytes: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PurgeResult {
    pub deleted: u64,
    pub freed_bytes: i64,
}

#[derive(Clone)]
pub struct ToolOutputStore {
    pool: PgPool,
}

fn valid_kind(kind: &str) -> bool {
    matches!(kind, "worker" | "verify" | "review" | "other")
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        text.chars().take(max).collect()
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn new_handle() -> String {
    let simple = Uuid::new_v4().simple().to_string();
    format!("out_{}", &simple[..16])
}

fn escape_like(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out
}

fn clean_headline(snippet: &str) -> String {
    let plain = snippet.replace("<b>", "").replace("</b>", "");
    let collapsed = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&collapsed, MAX_SEARCH_SNIPPET_CHARS)
}

impl ToolOutputStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn create(&self, input: NewToolOutput) -> anyhow::Result<ToolOutputRecord> {
        if !valid_kind(&input.kind) {
            anyhow::bail!("invalid tool output kind: {}", input.kind);
        }
        let bytes = input.content.len() as i64;
        let total_bytes = (input.total_bytes.max(input.content.len() as u64)) as i64;
        let sha256 = sha256_hex(input.content.as_bytes());
        let label = truncate_chars(input.label.trim(), MAX_LABEL_CHARS);
        let handle = new_handle();
        let id = Uuid::new_v4();
        sqlx::query_as::<_, ToolOutputRecord>(&format!(
            "INSERT INTO tool_outputs \
                (id, handle, organization_id, project_id, run_id, task_id, kind, label, \
                 bytes, total_bytes, sha256, content, truncated) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) \
             RETURNING {TOOL_OUTPUT_COLUMNS}, content"
        ))
        .bind(id)
        .bind(&handle)
        .bind(input.organization_id)
        .bind(input.project_id)
        .bind(input.run_id)
        .bind(input.task_id)
        .bind(&input.kind)
        .bind(&label)
        .bind(bytes)
        .bind(total_bytes)
        .bind(&sha256)
        .bind(&input.content)
        .bind(input.truncated)
        .fetch_one(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Returns the full content scoped by organization. Used internally by review parsing.
    pub async fn full_content(
        &self,
        organization_id: Uuid,
        id_or_handle: &str,
    ) -> anyhow::Result<Option<String>> {
        let content: Option<String> = sqlx::query_scalar(
            "UPDATE tool_outputs SET accessed_at = now() \
             WHERE organization_id = $1 AND (id::text = $2 OR handle = $2) \
             RETURNING content",
        )
        .bind(organization_id)
        .bind(id_or_handle)
        .fetch_optional(&self.pool)
        .await?;
        Ok(content)
    }

    /// Fetches one bounded chunk and touches `accessed_at`. Offsets and limits are in characters.
    pub async fn get_chunk(
        &self,
        organization_id: Uuid,
        id_or_handle: &str,
        project_id: Option<Uuid>,
        run_id: Option<Uuid>,
        offset: usize,
        limit: usize,
    ) -> anyhow::Result<Option<ToolOutputChunkRow>> {
        let start = i32::try_from(offset.min(i32::MAX as usize - 1))
            .unwrap_or(i32::MAX - 1)
            .saturating_add(1);
        let count = i32::try_from(limit.min(i32::MAX as usize)).unwrap_or(i32::MAX);
        let row = sqlx::query_as::<_, ToolOutputChunkRow>(
            "UPDATE tool_outputs SET accessed_at = now() \
             WHERE organization_id = $1 \
               AND (id::text = $2 OR handle = $2) \
               AND ($3::uuid IS NULL OR project_id = $3) \
               AND ($4::uuid IS NULL OR run_id = $4) \
             RETURNING id, handle, organization_id, project_id, run_id, task_id, kind, label, \
               bytes, total_bytes, sha256, truncated, created_at, accessed_at, \
               char_length(content)::bigint AS total_chars, \
               substr(content, $5::integer, $6::integer) AS chunk",
        )
        .bind(organization_id)
        .bind(id_or_handle)
        .bind(project_id)
        .bind(run_id)
        .bind(start)
        .bind(count)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    pub async fn search(
        &self,
        organization_id: Uuid,
        project_id: Option<Uuid>,
        run_id: Option<Uuid>,
        kind: Option<&str>,
        query: &str,
        limit: usize,
    ) -> anyhow::Result<Vec<ToolOutputSearchRow>> {
        let query = query.trim();
        if query.is_empty() {
            anyhow::bail!("search query is empty");
        }
        if let Some(kind) = kind {
            if !valid_kind(kind) {
                anyhow::bail!("invalid tool output kind: {kind}");
            }
        }
        let pattern = format!("%{}%", escape_like(query));
        let limit = limit.clamp(1, MAX_SEARCH_LIMIT) as i64;
        let rows = sqlx::query_as::<_, ToolOutputSearchRow>(
            "WITH q AS (SELECT plainto_tsquery('simple', $2) AS tsq) \
             SELECT t.id, t.handle, t.organization_id, t.project_id, t.run_id, t.task_id, \
               t.kind, t.label, t.bytes, t.total_bytes, t.sha256, t.truncated, \
               t.created_at, t.accessed_at, \
               CASE \
                 WHEN numnode(q.tsq) > 0 AND t.search_vector @@ q.tsq \
                   THEN ts_headline('simple', t.content, q.tsq, 'MaxFragments=2,MaxWords=30,MinWords=8') \
                 ELSE substr(t.content, GREATEST(strpos(lower(t.content), lower($2)) - 80, 1), 480) \
               END AS snippet, \
               CASE WHEN numnode(q.tsq) > 0 \
                 THEN ts_rank_cd(t.search_vector, q.tsq)::double precision \
                 ELSE 0.0::double precision END AS rank \
             FROM tool_outputs t, q \
             WHERE t.organization_id = $1 \
               AND ($3::uuid IS NULL OR t.project_id = $3) \
               AND ($4::uuid IS NULL OR t.run_id = $4) \
               AND ($5::text IS NULL OR t.kind = $5) \
               AND ( (numnode(q.tsq) > 0 AND t.search_vector @@ q.tsq) \
                     OR t.content ILIKE $6 ESCAPE '\\' ) \
             ORDER BY rank DESC, t.created_at DESC \
             LIMIT $7",
        )
        .bind(organization_id)
        .bind(query)
        .bind(project_id)
        .bind(run_id)
        .bind(kind)
        .bind(&pattern)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Explicit purge by age and/or size cap, scoped by organization. With neither criterion the
    /// whole organization bucket is removed.
    pub async fn purge(
        &self,
        organization_id: Uuid,
        older_than_days: Option<i64>,
        max_bytes: Option<i64>,
    ) -> anyhow::Result<PurgeResult> {
        if older_than_days.is_some_and(|days| days < 0) {
            anyhow::bail!("olderThanDays cannot be negative");
        }
        if max_bytes.is_some_and(|bytes| bytes < 0) {
            anyhow::bail!("maxBytes cannot be negative");
        }
        let mut tx = self.pool.begin().await?;
        let mut deleted: i64 = 0;
        let mut freed: i64 = 0;

        if older_than_days.is_none() && max_bytes.is_none() {
            let rows: Vec<i64> = sqlx::query_scalar(
                "DELETE FROM tool_outputs WHERE organization_id = $1 RETURNING bytes",
            )
            .bind(organization_id)
            .fetch_all(&mut *tx)
            .await?;
            for bytes in rows {
                deleted += 1;
                freed += bytes;
            }
        } else {
            if let Some(days) = older_than_days {
                let rows: Vec<i64> = sqlx::query_scalar(
                    "DELETE FROM tool_outputs \
                     WHERE organization_id = $1 AND created_at < now() - make_interval(days => $2) \
                     RETURNING bytes",
                )
                .bind(organization_id)
                .bind(days as i32)
                .fetch_all(&mut *tx)
                .await?;
                for bytes in rows {
                    deleted += 1;
                    freed += bytes;
                }
            }
            if let Some(cap) = max_bytes {
                let rows: Vec<i64> = sqlx::query_scalar(
                    "WITH ranked AS ( \
                        SELECT id, bytes, \
                          SUM(bytes) OVER (ORDER BY created_at DESC, id DESC) AS running \
                        FROM tool_outputs WHERE organization_id = $1 \
                     ), doomed AS ( \
                        SELECT id FROM ranked WHERE running > $2 \
                     ) \
                     DELETE FROM tool_outputs \
                     WHERE organization_id = $1 AND id IN (SELECT id FROM doomed) \
                     RETURNING bytes",
                )
                .bind(organization_id)
                .bind(cap)
                .fetch_all(&mut *tx)
                .await?;
                for bytes in rows {
                    deleted += 1;
                    freed += bytes;
                }
            }
        }
        tx.commit().await?;
        Ok(PurgeResult {
            deleted: deleted.max(0) as u64,
            freed_bytes: freed,
        })
    }
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ToolOutputChunkRow {
    pub id: Uuid,
    pub handle: String,
    pub organization_id: Uuid,
    pub project_id: Option<Uuid>,
    pub run_id: Option<Uuid>,
    pub task_id: Option<Uuid>,
    pub kind: String,
    pub label: String,
    pub bytes: i64,
    pub total_bytes: i64,
    pub sha256: String,
    pub truncated: bool,
    pub created_at: DateTime<Utc>,
    pub accessed_at: DateTime<Utc>,
    pub total_chars: i64,
    pub chunk: String,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ToolOutputSearchRow {
    pub id: Uuid,
    pub handle: String,
    pub organization_id: Uuid,
    pub project_id: Option<Uuid>,
    pub run_id: Option<Uuid>,
    pub task_id: Option<Uuid>,
    pub kind: String,
    pub label: String,
    pub bytes: i64,
    pub total_bytes: i64,
    pub sha256: String,
    pub truncated: bool,
    pub created_at: DateTime<Utc>,
    pub accessed_at: DateTime<Utc>,
    pub snippet: String,
    pub rank: f64,
}

/// Persists engine outputs to `tool_outputs` before the engine builds previews and retry feedback.
#[derive(Clone)]
pub struct ControlPlaneOutputSink {
    store: ToolOutputStore,
    organization_id: Uuid,
    project_id: Uuid,
    run_id: Uuid,
    task_ids: Arc<BTreeMap<String, Uuid>>,
    default_task_id: Option<Uuid>,
}

impl fmt::Debug for ControlPlaneOutputSink {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ControlPlaneOutputSink")
            .field("organization_id", &self.organization_id)
            .field("project_id", &self.project_id)
            .field("run_id", &self.run_id)
            .field("task_count", &self.task_ids.len())
            .finish()
    }
}

impl ControlPlaneOutputSink {
    pub fn new(
        store: ToolOutputStore,
        organization_id: Uuid,
        project_id: Uuid,
        run_id: Uuid,
        task_ids: BTreeMap<String, Uuid>,
        default_task_id: Option<Uuid>,
    ) -> Self {
        Self {
            store,
            organization_id,
            project_id,
            run_id,
            task_ids: Arc::new(task_ids),
            default_task_id,
        }
    }
}

impl OutputSink for ControlPlaneOutputSink {
    fn store<'a>(&'a self, record: OutputRecord) -> OutputSinkFuture<'a> {
        Box::pin(async move {
            let task_id = self
                .task_ids
                .get(&record.task_id)
                .copied()
                .or(self.default_task_id);
            let created = self
                .store
                .create(NewToolOutput {
                    organization_id: self.organization_id,
                    project_id: Some(self.project_id),
                    run_id: Some(self.run_id),
                    task_id,
                    kind: record.kind.as_str().to_string(),
                    label: record.label,
                    content: record.content,
                    total_bytes: record.total_bytes,
                    truncated: record.truncated,
                })
                .await
                .map_err(|error| {
                    tracing::error!(%error, "failed to persist a tool output");
                    "failed to persist tool output".to_string()
                })?;
            Ok(StoredOutput {
                id: created.handle,
                bytes: created.bytes.max(0) as u64,
                total_bytes: created.total_bytes.max(0) as u64,
                truncated: created.truncated,
            })
        })
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct GetToolOutputQuery {
    #[serde(default)]
    pub offset: Option<usize>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default, rename = "projectId", alias = "project_id")]
    pub project_id: Option<Uuid>,
    #[serde(default, rename = "runId", alias = "run_id")]
    pub run_id: Option<Uuid>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ToolOutputChunkResponse {
    pub id: Uuid,
    pub handle: String,
    #[serde(rename = "organizationId")]
    pub organization_id: Uuid,
    #[serde(rename = "projectId", skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    #[serde(rename = "runId", skip_serializing_if = "Option::is_none")]
    pub run_id: Option<Uuid>,
    #[serde(rename = "taskId", skip_serializing_if = "Option::is_none")]
    pub task_id: Option<Uuid>,
    pub kind: String,
    pub label: String,
    pub bytes: i64,
    #[serde(rename = "totalBytes")]
    pub total_bytes: i64,
    pub sha256: String,
    pub truncated: bool,
    pub offset: usize,
    pub limit: usize,
    #[serde(rename = "totalChars")]
    pub total_chars: usize,
    #[serde(rename = "nextOffset", skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<usize>,
    pub content: String,
    #[serde(rename = "createdAt")]
    pub created_at: DateTime<Utc>,
    #[serde(rename = "accessedAt")]
    pub accessed_at: DateTime<Utc>,
}

async fn authorize_tool_output_scope(
    state: &AppState,
    headers: &HeaderMap,
    project_id: Option<Uuid>,
    run_id: Option<Uuid>,
) -> Result<crate::auth::AuthContext, ApiError> {
    let context = match (project_id, run_id) {
        (Some(project_id), _) => guards::ensure_project_access(state, headers, project_id).await?,
        (None, Some(run_id)) => guards::ensure_run_access(state, headers, run_id).await?,
        (None, None) => crate::api::auth::require_auth(state, headers).await?,
    };
    if let (Some(project_id), Some(run_id)) = (project_id, run_id) {
        let run_project: Option<Uuid> =
            sqlx::query_scalar("SELECT project_id FROM runs WHERE id = $1")
                .bind(run_id)
                .fetch_optional(&state.db)
                .await
                .map_err(ApiError::internal)?;
        if run_project != Some(project_id) {
            return Err(ApiError::validation("Run not found in this project"));
        }
    }
    Ok(context)
}

#[utoipa::path(
    get,
    path = "/api/v1/tool-outputs/{output_id}",
    tag = "tool-outputs",
    params(
        ("output_id" = String, Path, description = "Tool output id or handle"),
        ("offset" = Option<usize>, Query, description = "Character offset for chunking"),
        ("limit" = Option<usize>, Query, description = "Maximum characters to return"),
        ("projectId" = Option<Uuid>, Query, description = "Project scope filter"),
        ("runId" = Option<Uuid>, Query, description = "Run scope filter")
    ),
    responses(
        (status = 200, description = "Bounded tool output chunk", body = ToolOutputChunkResponse),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 404, description = "Tool output not found", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn get_tool_output(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(output_id): Path<String>,
    Query(query): Query<GetToolOutputQuery>,
) -> Result<Json<ToolOutputChunkResponse>, ApiError> {
    let context =
        authorize_tool_output_scope(&state, &headers, query.project_id, query.run_id).await?;
    let limit = query.limit.unwrap_or(DEFAULT_CHUNK_CHARS);
    if limit == 0 || limit > MAX_CHUNK_CHARS {
        return Err(ApiError::validation(format!(
            "limit must be between 1 and {MAX_CHUNK_CHARS}"
        )));
    }
    let offset = query.offset.unwrap_or(0);
    let row = state
        .tool_outputs
        .get_chunk(
            context.organization.id,
            &output_id,
            query.project_id,
            query.run_id,
            offset,
            limit,
        )
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("Tool output not found"))?;
    let returned_chars = row.chunk.chars().count();
    let total_chars = row.total_chars.max(0) as usize;
    let next_offset = if offset.saturating_add(returned_chars) < total_chars {
        Some(offset.saturating_add(returned_chars))
    } else {
        None
    };
    Ok(Json(ToolOutputChunkResponse {
        id: row.id,
        handle: row.handle,
        organization_id: row.organization_id,
        project_id: row.project_id,
        run_id: row.run_id,
        task_id: row.task_id,
        kind: row.kind,
        label: row.label,
        bytes: row.bytes,
        total_bytes: row.total_bytes,
        sha256: row.sha256,
        truncated: row.truncated,
        offset,
        limit,
        total_chars,
        next_offset,
        content: row.chunk,
        created_at: row.created_at,
        accessed_at: row.accessed_at,
    }))
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct SearchToolOutputsQuery {
    pub q: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default, rename = "projectId", alias = "project_id")]
    pub project_id: Option<Uuid>,
    #[serde(default, rename = "runId", alias = "run_id")]
    pub run_id: Option<Uuid>,
    #[serde(default)]
    pub kind: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ToolOutputSearchItem {
    pub id: Uuid,
    pub handle: String,
    #[serde(rename = "organizationId")]
    pub organization_id: Uuid,
    #[serde(rename = "projectId", skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    #[serde(rename = "runId", skip_serializing_if = "Option::is_none")]
    pub run_id: Option<Uuid>,
    #[serde(rename = "taskId", skip_serializing_if = "Option::is_none")]
    pub task_id: Option<Uuid>,
    pub kind: String,
    pub label: String,
    pub bytes: i64,
    #[serde(rename = "totalBytes")]
    pub total_bytes: i64,
    pub sha256: String,
    pub truncated: bool,
    pub snippet: String,
    pub rank: f64,
    #[serde(rename = "createdAt")]
    pub created_at: DateTime<Utc>,
    #[serde(rename = "accessedAt")]
    pub accessed_at: DateTime<Utc>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ToolOutputSearchResponse {
    pub items: Vec<ToolOutputSearchItem>,
}

#[utoipa::path(
    get,
    path = "/api/v1/tool-outputs/search",
    tag = "tool-outputs",
    params(
        ("q" = String, Query, description = "Full-text search query"),
        ("limit" = Option<usize>, Query, description = "Maximum results, capped at 50"),
        ("projectId" = Option<Uuid>, Query, description = "Project scope filter"),
        ("runId" = Option<Uuid>, Query, description = "Run scope filter"),
        ("kind" = Option<String>, Query, description = "worker, verify, review or other")
    ),
    responses(
        (status = 200, description = "Matching tool outputs with bounded snippets", body = ToolOutputSearchResponse),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn search_tool_outputs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<SearchToolOutputsQuery>,
) -> Result<Json<ToolOutputSearchResponse>, ApiError> {
    let context =
        authorize_tool_output_scope(&state, &headers, query.project_id, query.run_id).await?;
    let text = query.q.trim();
    if text.is_empty() {
        return Err(ApiError::validation("q is required"));
    }
    let limit = query.limit.unwrap_or(10).clamp(1, MAX_SEARCH_LIMIT);
    let rows = state
        .tool_outputs
        .search(
            context.organization.id,
            query.project_id,
            query.run_id,
            query.kind.as_deref(),
            text,
            limit,
        )
        .await
        .map_err(ApiError::from_store_error)?;
    let items = rows
        .into_iter()
        .map(|row| ToolOutputSearchItem {
            id: row.id,
            handle: row.handle,
            organization_id: row.organization_id,
            project_id: row.project_id,
            run_id: row.run_id,
            task_id: row.task_id,
            kind: row.kind,
            label: row.label,
            bytes: row.bytes,
            total_bytes: row.total_bytes,
            sha256: row.sha256,
            truncated: row.truncated,
            snippet: clean_headline(&row.snippet),
            rank: row.rank,
            created_at: row.created_at,
            accessed_at: row.accessed_at,
        })
        .collect();
    Ok(Json(ToolOutputSearchResponse { items }))
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PurgeToolOutputsPayload {
    #[serde(default, rename = "olderThanDays", alias = "older_than_days")]
    pub older_than_days: Option<i64>,
    #[serde(default, rename = "maxBytes", alias = "max_bytes")]
    pub max_bytes: Option<i64>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct PurgeToolOutputsResponse {
    pub ok: bool,
    pub deleted: u64,
    #[serde(rename = "freedBytes")]
    pub freed_bytes: i64,
}

#[utoipa::path(
    post,
    path = "/api/v1/tool-outputs/purge",
    tag = "tool-outputs",
    request_body = PurgeToolOutputsPayload,
    responses(
        (status = 200, description = "Tool outputs purged for the caller's organization", body = PurgeToolOutputsResponse),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn purge_tool_outputs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<PurgeToolOutputsPayload>,
) -> Result<Json<PurgeToolOutputsResponse>, ApiError> {
    let context = guards::require_writer(&state, &headers).await?;
    if payload
        .older_than_days
        .is_some_and(|days| !(0..=36500).contains(&days))
    {
        return Err(ApiError::validation(
            "olderThanDays must be between 0 and 36500",
        ));
    }
    if payload.max_bytes.is_some_and(|bytes| bytes < 0) {
        return Err(ApiError::validation("maxBytes cannot be negative"));
    }
    let result = state
        .tool_outputs
        .purge(
            context.organization.id,
            payload.older_than_days,
            payload.max_bytes,
        )
        .await
        .map_err(ApiError::from_store_error)?;
    crate::audit::audit_best_effort(
        &state.db,
        context.organization.id,
        NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "tool_output:purge".to_string(),
            resource_type: "tool_output".to_string(),
            resource_id: None,
            outcome: "success",
            details: format!(
                "deleted={} freed_bytes={} older_than_days={:?} max_bytes={:?}",
                result.deleted, result.freed_bytes, payload.older_than_days, payload.max_bytes
            ),
        },
    )
    .await;
    Ok(Json(PurgeToolOutputsResponse {
        ok: true,
        deleted: result.deleted,
        freed_bytes: result.freed_bytes,
    }))
}

/// Formats one output as the small preview plus handle line used by prompts and evidence.
pub fn output_preview_with_handle(record: &ToolOutputRecord, max_chars: usize) -> String {
    let stored = StoredOutput {
        id: record.handle.clone(),
        bytes: record.bytes.max(0) as u64,
        total_bytes: record.total_bytes.max(0) as u64,
        truncated: record.truncated,
    };
    kepler_swarm_engine::output_preview(&record.content, max_chars, &stored)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn like_escaping_keeps_wildcards_literal() {
        assert_eq!(escape_like("100%_yes\\no"), "100\\%\\_yes\\\\no");
    }

    #[test]
    fn headline_tags_strip_and_snippet_is_bounded() {
        let raw = format!("before <b>needle</b> {}", "x".repeat(1000));
        let cleaned = clean_headline(&raw);
        assert_eq!(cleaned.chars().count(), MAX_SEARCH_SNIPPET_CHARS);
        assert!(cleaned.contains("needle"));
        assert!(!cleaned.contains("<b>"));
    }

    #[test]
    fn handles_are_short_and_stable_prefix() {
        let handle = new_handle();
        assert!(handle.starts_with("out_"));
        assert_eq!(handle.len(), 20);
        assert_ne!(handle, new_handle());
    }

    #[test]
    fn only_the_four_kinds_are_valid() {
        for kind in ["worker", "verify", "review", "other"] {
            assert!(valid_kind(kind));
        }
        assert!(!valid_kind("sqlite"));
        assert!(!valid_kind(""));
    }

    #[test]
    fn output_preview_with_handle_contains_the_reference_line() {
        let record = ToolOutputRecord {
            id: Uuid::new_v4(),
            handle: "out_1234567890abcdef".to_string(),
            organization_id: Uuid::new_v4(),
            project_id: None,
            run_id: None,
            task_id: None,
            kind: "worker".to_string(),
            label: "worker".to_string(),
            bytes: 100,
            total_bytes: 100,
            sha256: "abc".to_string(),
            content: "hello".to_string(),
            truncated: false,
            created_at: Utc::now(),
            accessed_at: Utc::now(),
        };
        let preview = output_preview_with_handle(&record, 4000);
        assert!(preview.contains("hello"));
        assert!(preview.contains("[output out_1234567890abcdef: 100 B; retrieve/search by id]"));
    }

    #[test]
    fn kind_mapping_from_engine_matches_the_check_constraint() {
        use kepler_swarm_engine::OutputKind;
        for kind in [
            OutputKind::Worker,
            OutputKind::Verify,
            OutputKind::Review,
            OutputKind::Other,
        ] {
            assert!(valid_kind(kind.as_str()));
        }
    }
}
