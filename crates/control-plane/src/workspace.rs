//! The workspace surface over an attached local checkout (R3c): file listing, reading,
//! saving and searching, git diff, live code intelligence, the allowlisted shell runner
//! and editor plugin actions.
//!
//! Deliberate hardenings over the Node handlers, recorded here so nobody "fixes" them back
//! into parity bugs: the root is always an explicitly attached repository of the caller's
//! organization (no cross-project fallback, no server-cwd fallback), paths are canonicalised
//! and must stay inside the root, `.git` and `.env*` segments are denied on read and write
//! alike, child processes run with a sanitised environment, and the host surface is closed
//! unless the bind is loopback or `KEPLER_ALLOW_HOST_WORKSPACE` opts in.

use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    api::{auth::node_error, guards},
    auth::AuthContext,
    error::ApiError,
    repositories::{github_token, host_workspace_allowed, redact_token},
    state::AppState,
};

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "dist",
    "out",
    "build",
    ".next",
    ".playwright-cli",
    "coverage",
];
const BINARY_EXTS: &[&str] = &[
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".sqlite", ".db",
    ".lock", ".pdf", ".zip",
];

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/workspace/files", get(list_files))
        .route("/api/v1/workspace/file", get(read_file).put(save_file))
        .route("/api/v1/workspace/search", get(search_files))
        .route("/api/v1/workspace/git-diff", get(git_diff))
        .route("/api/v1/workspace/code-intel", post(code_intel))
        .route("/api/v1/workspace/shell/exec", post(shell_exec))
        .route("/api/v1/workspace/plugin-action", post(plugin_action))
}

struct Root {
    full_name: String,
    path: PathBuf,
}

async fn resolve_root(
    state: &AppState,
    organization_id: Uuid,
    project_id: Option<Uuid>,
    repository_id: Option<Uuid>,
) -> Result<Option<Root>, ApiError> {
    let row = if let Some(repository_id) = repository_id {
        sqlx::query_as::<_, (String, String)>(
            "SELECT r.full_name, r.local_path FROM repositories r \
             JOIN projects p ON p.id = r.project_id \
             WHERE r.id = $1 AND p.organization_id = $2 AND r.local_path IS NOT NULL",
        )
        .bind(repository_id)
        .bind(organization_id)
        .fetch_optional(&state.db)
        .await
        .map_err(ApiError::internal)?
    } else if let Some(project_id) = project_id {
        sqlx::query_as::<_, (String, String)>(
            "SELECT r.full_name, r.local_path FROM repositories r \
             JOIN projects p ON p.id = r.project_id \
             WHERE p.organization_id = $1 AND r.project_id = $2 AND r.local_path IS NOT NULL \
             ORDER BY r.created_at DESC LIMIT 1",
        )
        .bind(organization_id)
        .bind(project_id)
        .fetch_optional(&state.db)
        .await
        .map_err(ApiError::internal)?
    } else {
        None
    };
    Ok(row.and_then(|(full_name, local_path)| {
        let path = PathBuf::from(&local_path);
        path.is_dir().then_some(Root { full_name, path })
    }))
}

fn parse_uuid(raw: Option<&String>) -> Option<Uuid> {
    raw.and_then(|value| value.trim().parse::<Uuid>().ok())
}

/// Canonical confinement: the target (or its nearest existing ancestor, for writes) must
/// stay inside the canonical root. Sensitive segments are denied when asked.
fn confine(root: &Path, rel: &str, block_sensitive: bool) -> Option<PathBuf> {
    if rel.is_empty() || rel.contains('\0') {
        return None;
    }
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return None;
    }
    if block_sensitive {
        for component in rel_path.components() {
            if let Component::Normal(part) = component {
                let name = part.to_string_lossy();
                if name == ".git" || name.starts_with(".env") {
                    return None;
                }
            }
        }
    }
    let root_canon = std::fs::canonicalize(root).ok()?;
    let joined = root_canon.join(rel_path);
    let mut existing = joined.clone();
    while !existing.exists() {
        if !existing.pop() {
            return None;
        }
    }
    let canon_existing = std::fs::canonicalize(&existing).ok()?;
    if !canon_existing.starts_with(&root_canon) {
        return None;
    }
    let suffix = joined.strip_prefix(&existing).ok()?;
    if suffix.as_os_str().is_empty() {
        return Some(canon_existing);
    }
    Some(canon_existing.join(suffix))
}

fn collect_files(root: &Path, max_depth: usize, max_files: usize) -> Vec<(String, u64)> {
    fn walk(
        dir: &Path,
        base: &Path,
        depth: usize,
        max_depth: usize,
        max_files: usize,
        out: &mut Vec<(String, u64)>,
    ) {
        if depth > max_depth || out.len() >= max_files {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            if out.len() >= max_files {
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if SKIP_DIRS.contains(&name.as_str()) || name.starts_with(".env") {
                continue;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let full = entry.path();
            if file_type.is_dir() {
                let canonical = std::fs::canonicalize(&full).ok();
                let inside = canonical
                    .as_ref()
                    .and_then(|path| path.strip_prefix(base).ok())
                    .is_some();
                if inside {
                    walk(&full, base, depth + 1, max_depth, max_files, out);
                }
            } else if file_type.is_file() {
                let size = entry.metadata().map(|meta| meta.len()).unwrap_or(0);
                if let Ok(relative) = full.strip_prefix(base) {
                    out.push((relative.to_string_lossy().replace('\\', "/"), size));
                }
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, 0, max_depth, max_files, &mut out);
    out
}

fn read_lossy(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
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

fn host_gate(message: &str) -> Result<(), Response> {
    if host_workspace_allowed() {
        Ok(())
    } else {
        Err(node_error(StatusCode::FORBIDDEN, message.to_string()))
    }
}

async fn project_access(
    state: &AppState,
    headers: &HeaderMap,
    project_id: Option<Uuid>,
) -> Result<Option<AuthContext>, Response> {
    match project_id {
        Some(project_id) => guards::ensure_project_access(state, headers, project_id)
            .await
            .map(Some)
            .map_err(|error| error.into_response()),
        None => crate::api::auth::require_auth(state, headers)
            .await
            .map(Some)
            .map_err(|error| error.into_response()),
    }
}

#[derive(Debug, Deserialize, Default)]
pub struct WorkspaceQuery {
    #[serde(default, rename = "projectId")]
    pub project_id: Option<String>,
    #[serde(default, rename = "repositoryId")]
    pub repository_id: Option<String>,
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct WorkspaceFileEntry {
    pub path: String,
    pub size: u64,
}

#[utoipa::path(
    get,
    path = "/api/v1/workspace/files",
    tag = "workspace",
    params(
        ("projectId" = Option<String>, Query, description = "Project identifier"),
        ("repositoryId" = Option<String>, Query, description = "Repository identifier")
    ),
    responses(
        (status = 200, description = "Workspace file listing", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Host workspace access disabled", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn list_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<WorkspaceQuery>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = host_gate("Host workspace access disabled.") {
        return response;
    }
    let project_id = parse_uuid(query.project_id.as_ref());
    let repository_id = parse_uuid(query.repository_id.as_ref());
    if let Some(project_id) = project_id {
        if let Err(response) = project_access(&state, &headers, Some(project_id)).await {
            return response;
        }
    }
    let root = match resolve_root(&state, context.organization.id, project_id, repository_id).await
    {
        Ok(root) => root,
        Err(error) => return error.into_response(),
    };
    let Some(root) = root else {
        return Json(json!({ "attached": false, "files": [] })).into_response();
    };
    let files: Vec<WorkspaceFileEntry> = collect_files(&root.path, 4, 250)
        .into_iter()
        .map(|(path, size)| WorkspaceFileEntry { path, size })
        .collect();
    Json(json!({
        "attached": true,
        "repoFullName": root.full_name,
        "files": files,
    }))
    .into_response()
}

#[utoipa::path(
    get,
    path = "/api/v1/workspace/file",
    tag = "workspace",
    params(
        ("path" = String, Query, description = "Workspace-relative file path"),
        ("projectId" = Option<String>, Query, description = "Project identifier"),
        ("repositoryId" = Option<String>, Query, description = "Repository identifier")
    ),
    responses(
        (status = 200, description = "File content", body = serde_json::Value),
        (status = 400, description = "Invalid file path", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Host workspace access disabled", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "File not found", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "No local checkout attached", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn read_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<WorkspaceQuery>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = host_gate("Host workspace access disabled.") {
        return response;
    }
    let rel = query.path.clone().unwrap_or_default();
    if rel.trim().is_empty() || rel.contains(".env") {
        return node_error(StatusCode::BAD_REQUEST, "Invalid file path.");
    }
    let project_id = parse_uuid(query.project_id.as_ref());
    let repository_id = parse_uuid(query.repository_id.as_ref());
    if let Some(project_id) = project_id {
        if let Err(response) = project_access(&state, &headers, Some(project_id)).await {
            return response;
        }
    }
    let root = match resolve_root(&state, context.organization.id, project_id, repository_id).await
    {
        Ok(root) => root,
        Err(error) => return error.into_response(),
    };
    let Some(root) = root else {
        return node_error(
            StatusCode::CONFLICT,
            "No local checkout attached to this project.",
        );
    };
    let Some(target) = confine(&root.path, &rel, true) else {
        return node_error(
            StatusCode::NOT_FOUND,
            "File not found inside attached workspace.",
        );
    };
    if !target.is_file() {
        return node_error(
            StatusCode::NOT_FOUND,
            "File not found inside attached workspace.",
        );
    }
    let content = read_lossy(&target).unwrap_or_default();
    let truncated: String = content.chars().take(120_000).collect();
    Json(json!({ "path": rel, "content": truncated })).into_response()
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct SaveFilePayload {
    pub path: String,
    pub content: Option<String>,
    #[serde(default, rename = "projectId")]
    pub project_id: Option<String>,
    #[serde(default, rename = "repositoryId")]
    pub repository_id: Option<String>,
}

#[utoipa::path(
    put,
    path = "/api/v1/workspace/file",
    tag = "workspace",
    request_body = SaveFilePayload,
    responses(
        (status = 200, description = "File saved", body = serde_json::Value),
        (status = 400, description = "Validation error", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "No local checkout attached", body = crate::api::auth::NodeErrorBody),
        (status = 413, description = "File too large", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn save_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<SaveFilePayload>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer_node(context.role, "runs:manage") {
        return response;
    }
    if let Err(response) = host_gate("Host workspace edits disabled.") {
        return response;
    }
    let rel = payload.path.trim().to_string();
    let Some(content) = payload.content else {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Valid relative file path and content are required.",
        );
    };
    if rel.is_empty() || rel.contains(".env") {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Valid relative file path and content are required.",
        );
    }
    if content.len() > 512 * 1024 {
        return node_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "File exceeds maximum Web Editor size (512 KB).",
        );
    }
    let project_uuid = parse_uuid(payload.project_id.as_ref());
    let repository_uuid = parse_uuid(payload.repository_id.as_ref());
    if let Some(project_id) = project_uuid {
        if let Err(response) = project_access(&state, &headers, Some(project_id)).await {
            return response;
        }
    }
    let root = match resolve_root(
        &state,
        context.organization.id,
        project_uuid,
        repository_uuid,
    )
    .await
    {
        Ok(root) => root,
        Err(error) => return error.into_response(),
    };
    let Some(root) = root else {
        return node_error(
            StatusCode::CONFLICT,
            "Attach a local checkout before saving files.",
        );
    };
    let Some(target) = confine(&root.path, &rel, true) else {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Target path escaped attached workspace boundary.",
        );
    };
    if let Some(parent) = target.parent() {
        if let Err(error) = tokio::fs::create_dir_all(parent).await {
            let _ = error;
            return node_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not save file.");
        }
    }
    if tokio::fs::write(&target, content.as_bytes()).await.is_err() {
        return node_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not save file.");
    }
    Json(json!({
        "ok": true,
        "path": rel,
        "bytes": content.len(),
    }))
    .into_response()
}

pub fn sanitized_env(command: &mut tokio::process::Command) {
    command.env_clear();
    match std::env::var("PATH") {
        Ok(path) if !path.is_empty() => {
            command.env("PATH", path);
        }
        _ => {
            command.env("PATH", "/usr/local/bin:/usr/bin:/bin");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        command.env("HOME", home);
    }
    command.env("LANG", "C");
    command.env("GIT_TERMINAL_PROMPT", "0");
}

pub struct CommandOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

pub async fn run_command(
    program: &str,
    args: &[&str],
    cwd: &Path,
    timeout_secs: u64,
) -> CommandOutput {
    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    sanitized_env(&mut command);
    match tokio::time::timeout(Duration::from_secs(timeout_secs), command.output()).await {
        Ok(Ok(output)) => CommandOutput {
            code: output.status.code().unwrap_or(1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            timed_out: false,
        },
        Ok(Err(error)) => CommandOutput {
            code: 1,
            stdout: String::new(),
            stderr: error.to_string(),
            timed_out: false,
        },
        Err(_) => CommandOutput {
            code: 124,
            stdout: String::new(),
            stderr: "command timed out".to_string(),
            timed_out: true,
        },
    }
}

pub async fn git_output(root: &Path, args: &[&str], timeout_secs: u64) -> Result<String, String> {
    let mut full_args: Vec<&str> = vec![
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
    ];
    full_args.extend_from_slice(args);
    let output = run_command("git", &full_args, root, timeout_secs).await;
    if output.code == 0 {
        Ok(output.stdout)
    } else if output.timed_out {
        Err("git timed out".to_string())
    } else {
        let detail = output.stderr.trim().to_string();
        Err(if detail.is_empty() {
            format!("git failed with exit code {}", output.code)
        } else {
            detail
        })
    }
}

pub fn sanitize_output(text: &str) -> String {
    let mut cleaned = redact_token(text, github_token().as_deref());
    for (name, value) in std::env::vars() {
        let upper = name.to_uppercase();
        if (upper.contains("TOKEN")
            || upper.contains("SECRET")
            || upper.contains("PASSWORD")
            || upper.contains("API_KEY")
            || upper.contains("PRIVATE_KEY"))
            && value.len() >= 8
        {
            cleaned = cleaned.replace(&value, "[redacted]");
        }
    }
    cleaned
}

fn truncate_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SearchMatch {
    pub path: String,
    pub line: i32,
    pub text: String,
}

#[utoipa::path(
    get,
    path = "/api/v1/workspace/search",
    tag = "workspace",
    params(
        ("q" = Option<String>, Query, description = "Substring to search for, case-insensitive"),
        ("projectId" = Option<String>, Query, description = "Project identifier"),
        ("repositoryId" = Option<String>, Query, description = "Repository identifier")
    ),
    responses(
        (status = 200, description = "Search matches", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Host workspace access disabled", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "No local checkout attached", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn search_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<WorkspaceQuery>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = host_gate("Host workspace access disabled.") {
        return response;
    }
    let needle = query.q.clone().unwrap_or_default();
    let needle = needle.trim().to_lowercase();
    if needle.is_empty() {
        return Json(json!({ "matches": [] })).into_response();
    }
    let project_id = parse_uuid(query.project_id.as_ref());
    let repository_id = parse_uuid(query.repository_id.as_ref());
    if let Some(project_id) = project_id {
        if let Err(response) = project_access(&state, &headers, Some(project_id)).await {
            return response;
        }
    }
    let root = match resolve_root(&state, context.organization.id, project_id, repository_id).await
    {
        Ok(root) => root,
        Err(error) => return error.into_response(),
    };
    let Some(root) = root else {
        return node_error(
            StatusCode::CONFLICT,
            "Attach a local checkout before searching files.",
        );
    };
    let mut matches: Vec<SearchMatch> = Vec::new();
    for (rel, size) in collect_files(&root.path, 5, usize::MAX) {
        if matches.len() >= 40 {
            break;
        }
        if size > 250_000
            || BINARY_EXTS
                .iter()
                .any(|ext| rel.to_lowercase().ends_with(ext))
        {
            continue;
        }
        let Some(full) = confine(&root.path, &rel, true) else {
            continue;
        };
        let Some(content) = read_lossy(&full) else {
            continue;
        };
        if !content.to_lowercase().contains(&needle) {
            continue;
        }
        for (index, line) in content.lines().enumerate() {
            if matches.len() >= 40 {
                break;
            }
            if line.to_lowercase().contains(&needle) {
                matches.push(SearchMatch {
                    path: rel.clone(),
                    line: (index + 1) as i32,
                    text: truncate_chars(line.trim(), 180),
                });
            }
        }
    }
    Json(json!({ "query": needle, "matches": matches })).into_response()
}

#[utoipa::path(
    get,
    path = "/api/v1/workspace/git-diff",
    tag = "workspace",
    params(
        ("projectId" = Option<String>, Query, description = "Project identifier"),
        ("repositoryId" = Option<String>, Query, description = "Repository identifier")
    ),
    responses(
        (status = 200, description = "Git status and diff", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Host workspace access disabled", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn git_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<WorkspaceQuery>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = host_gate("Host workspace access disabled.") {
        return response;
    }
    let project_id = parse_uuid(query.project_id.as_ref());
    let repository_id = parse_uuid(query.repository_id.as_ref());
    if let Some(project_id) = project_id {
        if let Err(response) = project_access(&state, &headers, Some(project_id)).await {
            return response;
        }
    }
    let root = match resolve_root(&state, context.organization.id, project_id, repository_id).await
    {
        Ok(root) => root,
        Err(error) => return error.into_response(),
    };
    let Some(root) = root else {
        return Json(json!({
            "attached": false, "branch": "unattached", "status": "", "diff": ""
        }))
        .into_response();
    };
    let result = async {
        let branch = git_output(&root.path, &["rev-parse", "--abbrev-ref", "HEAD"], 3).await?;
        let status = git_output(&root.path, &["status", "--short"], 3).await?;
        let diff = git_output(&root.path, &["diff", "--unified=3"], 4).await?;
        Ok::<(String, String, String), String>((
            branch.trim().to_string(),
            status.trim().to_string(),
            truncate_chars(&diff, 60_000),
        ))
    }
    .await;
    match result {
        Ok((branch, status, diff)) => Json(json!({
            "attached": true,
            "repoFullName": root.full_name,
            "branch": branch,
            "status": status,
            "diff": diff,
        }))
        .into_response(),
        Err(message) => Json(json!({
            "attached": true,
            "repoFullName": root.full_name,
            "branch": "local",
            "status": "",
            "diff": "",
            "note": sanitize_output(&message),
        }))
        .into_response(),
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CodeIntelPayload {
    #[serde(default, rename = "projectId")]
    pub project_id: Option<String>,
    #[serde(default, rename = "repositoryId")]
    pub repository_id: Option<String>,
    #[serde(default, rename = "filePath")]
    pub file_path: Option<String>,
    #[serde(default)]
    pub line: Option<i64>,
    #[serde(default)]
    pub column: Option<i64>,
    #[serde(default)]
    pub symbol: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CodeIntelDefinition {
    pub path: String,
    pub line: i32,
    pub column: i32,
    pub kind: String,
    pub signature: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CodeIntelHover {
    pub symbol: String,
    pub signature: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub documentation: Option<String>,
    #[serde(rename = "definedIn")]
    pub defined_in: String,
    pub line: i32,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CodeIntelResult {
    pub symbol: String,
    pub definitions: Vec<CodeIntelDefinition>,
    pub hover: Option<CodeIntelHover>,
    pub suggestions: Vec<String>,
}

fn is_word_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '$'
}

fn extract_symbol_at(content: &str, line_index: usize, column_index: usize) -> String {
    let Some(line) = content.lines().nth(line_index) else {
        return String::new();
    };
    let chars: Vec<char> = line.chars().collect();
    let col = column_index.min(chars.len());
    let mut start = col;
    while start > 0 && is_word_char(chars[start - 1]) {
        start -= 1;
    }
    let mut end = col;
    while end < chars.len() && is_word_char(chars[end]) {
        end += 1;
    }
    chars[start..end].iter().collect()
}

fn strip_keyword<'a>(text: &'a str, keyword: &str) -> Option<&'a str> {
    let rest = text.strip_prefix(keyword)?;
    if rest.is_empty() || rest.starts_with(|c: char| c.is_whitespace()) {
        Some(rest.trim_start())
    } else {
        None
    }
}

fn strip_optional<'a>(text: &'a str, keyword: &str) -> &'a str {
    strip_keyword(text, keyword).unwrap_or(text)
}

fn word_matches_at(text: &str, word: &str) -> bool {
    text.starts_with(word)
        && text[word.len()..]
            .chars()
            .next()
            .is_none_or(|ch| !is_word_char(ch))
}

fn match_definition(line: &str, symbol: &str) -> Option<&'static str> {
    let text = line.trim_start();
    // function: [export] [default] [async] function NAME
    let candidate = strip_optional(
        strip_optional(strip_optional(text, "export"), "default"),
        "async",
    );
    if let Some(rest) = strip_keyword(candidate, "function") {
        if word_matches_at(rest, symbol) {
            return Some("function");
        }
    }
    let candidate = strip_optional(
        strip_optional(strip_optional(text, "export"), "default"),
        "abstract",
    );
    if let Some(rest) = strip_keyword(candidate, "class") {
        if word_matches_at(rest, symbol) {
            return Some("class");
        }
    }
    let candidate = strip_optional(text, "export");
    if let Some(rest) = strip_keyword(candidate, "interface") {
        if word_matches_at(rest, symbol) {
            return Some("interface");
        }
    }
    if let Some(rest) = strip_keyword(candidate, "type") {
        if word_matches_at(rest, symbol) {
            return Some("type");
        }
    }
    for keyword in ["const", "let", "var", "enum"] {
        if let Some(rest) = strip_keyword(candidate, keyword) {
            if word_matches_at(rest, symbol) {
                return Some("const");
            }
        }
    }
    let candidate = strip_optional(text, "async");
    if let Some(rest) = strip_keyword(candidate, "def") {
        if word_matches_at(rest, symbol) {
            return Some("function");
        }
    }
    let candidate = strip_optional(strip_optional(text, "pub"), "async");
    if let Some(rest) = strip_keyword(candidate, "fn") {
        if word_matches_at(rest, symbol) {
            return Some("function");
        }
    }
    let candidate = strip_optional(text, "pub");
    for keyword in ["struct", "enum", "trait"] {
        if let Some(rest) = strip_keyword(candidate, keyword) {
            if word_matches_at(rest, symbol) {
                return Some("symbol");
            }
        }
    }
    None
}

fn clean_doc_line(line: &str) -> String {
    let mut text = line.trim();
    for prefix in ["/**", "/*", "*", "//", "#"] {
        if let Some(rest) = text.strip_prefix(prefix) {
            text = rest.trim_start_matches(' ');
            break;
        }
    }
    if let Some(rest) = text.strip_suffix("*/") {
        text = rest.trim_end();
    }
    text.to_string()
}

#[utoipa::path(
    post,
    path = "/api/v1/workspace/code-intel",
    tag = "workspace",
    request_body = CodeIntelPayload,
    responses(
        (status = 200, description = "Code intelligence result", body = CodeIntelResult),
        (status = 400, description = "Invalid file path", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Host workspace access disabled", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "No local checkout attached", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn code_intel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CodeIntelPayload>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = host_gate("Host workspace access disabled.") {
        return response;
    }
    let project_id = parse_uuid(payload.project_id.as_ref());
    let repository_id = parse_uuid(payload.repository_id.as_ref());
    if let Some(project_id) = project_id {
        if let Err(response) = project_access(&state, &headers, Some(project_id)).await {
            return response;
        }
    }
    let root = match resolve_root(&state, context.organization.id, project_id, repository_id).await
    {
        Ok(root) => root,
        Err(error) => return error.into_response(),
    };
    let Some(root) = root else {
        return node_error(
            StatusCode::CONFLICT,
            "No local checkout attached to this project.",
        );
    };

    let line_index = payload.line.unwrap_or(0).max(0) as usize;
    let column_index = payload.column.unwrap_or(0).max(0) as usize;
    let mut symbol: String = payload
        .symbol
        .as_deref()
        .unwrap_or_default()
        .trim()
        .chars()
        .filter(|ch| ch.is_alphanumeric() || *ch == '_' || *ch == '$')
        .take(80)
        .collect();
    let mut active_content = payload
        .content
        .as_ref()
        .map(|content| truncate_chars(content, 150_000));
    let file_path = payload.file_path.clone().filter(|path| !path.is_empty());
    if let Some(file_path) = &file_path {
        let Some(confined) = confine(&root.path, file_path, true) else {
            return node_error(
                StatusCode::BAD_REQUEST,
                "File path escaped workspace boundary.",
            );
        };
        if symbol.is_empty() && confined.is_file() {
            if active_content.is_none() {
                active_content = read_lossy(&confined);
            }
            if let Some(content) = &active_content {
                symbol = extract_symbol_at(content, line_index, column_index);
            }
        }
    }
    if symbol.is_empty() {
        return Json(CodeIntelResult {
            symbol: String::new(),
            definitions: Vec::new(),
            hover: None,
            suggestions: Vec::new(),
        })
        .into_response();
    }

    let prefix_lower = symbol.to_lowercase();
    let mut definitions: Vec<CodeIntelDefinition> = Vec::new();
    let mut hover: Option<CodeIntelHover> = None;
    let mut suggestions: Vec<String> = Vec::new();
    let intel_exts = [
        ".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".py", ".rs", ".go",
    ];
    for (rel, size) in collect_files(&root.path, 5, usize::MAX) {
        if definitions.len() >= 20 {
            break;
        }
        let lower = rel.to_lowercase();
        if size > 250_000 || !intel_exts.iter().any(|ext| lower.ends_with(ext)) {
            continue;
        }
        let Some(full) = confine(&root.path, &rel, true) else {
            continue;
        };
        let Some(content) = read_lossy(&full) else {
            continue;
        };
        if content.contains(&symbol) {
            let lines: Vec<&str> = content.lines().collect();
            for (index, line_text) in lines.iter().enumerate() {
                if definitions.len() >= 20 {
                    break;
                }
                let Some(kind) = match_definition(line_text, &symbol) else {
                    continue;
                };
                let column = line_text.find(&symbol).unwrap_or(0);
                let signature = truncate_chars(line_text.trim(), 180);
                definitions.push(CodeIntelDefinition {
                    path: rel.clone(),
                    line: (index + 1) as i32,
                    column: (column + 1) as i32,
                    kind: kind.to_string(),
                    signature: signature.clone(),
                });
                if hover.is_none() {
                    let mut doc_lines: Vec<String> = Vec::new();
                    let mut k = index;
                    while k > 0 && k + 6 > index {
                        k -= 1;
                        let prev = lines[k].trim();
                        if prev.starts_with("//")
                            || prev.starts_with('*')
                            || prev.starts_with("/**")
                            || prev.starts_with('#')
                        {
                            doc_lines.insert(0, clean_doc_line(prev));
                        } else if prev.is_empty() {
                            if !doc_lines.is_empty() {
                                break;
                            }
                        } else {
                            break;
                        }
                        if k == 0 {
                            break;
                        }
                    }
                    let documentation = {
                        let joined = doc_lines
                            .iter()
                            .filter(|text| !text.is_empty())
                            .cloned()
                            .collect::<Vec<_>>()
                            .join(" ");
                        let joined = truncate_chars(&joined, 320);
                        if joined.is_empty() {
                            None
                        } else {
                            Some(joined)
                        }
                    };
                    hover = Some(CodeIntelHover {
                        symbol: symbol.clone(),
                        signature,
                        documentation,
                        defined_in: rel.clone(),
                        line: (index + 1) as i32,
                    });
                }
            }
        }
        if suggestions.len() < 20 && prefix_lower.len() >= 2 {
            for line_text in content.lines() {
                let trimmed = line_text.trim_start();
                let Some(mut rest) = strip_keyword(trimmed, "export") else {
                    continue;
                };
                rest = strip_optional(rest, "default");
                rest = strip_optional(rest, "async");
                for keyword in ["function", "class", "interface", "type", "const", "enum"] {
                    if let Some(after) = strip_keyword(rest, keyword) {
                        let name: String = after
                            .chars()
                            .take_while(|ch| ch.is_alphanumeric() || *ch == '_' || *ch == '$')
                            .collect();
                        if !name.is_empty()
                            && name != symbol
                            && name.to_lowercase().starts_with(&prefix_lower)
                            && !suggestions.contains(&name)
                        {
                            suggestions.push(name);
                        }
                        break;
                    }
                }
                if suggestions.len() >= 20 {
                    break;
                }
            }
        }
    }
    if let Some(active) = &file_path {
        definitions.sort_by_key(|def| usize::from(def.path != *active));
    }
    Json(CodeIntelResult {
        symbol,
        definitions,
        hover,
        suggestions: suggestions.into_iter().take(16).collect(),
    })
    .into_response()
}

const SAFE_COMMANDS: &[(&str, &str, &[&str], &str)] = &[
    (
        "git status",
        "git",
        &["status", "--short", "--branch"],
        "git status",
    ),
    (
        "git log",
        "git",
        &["log", "-n", "12", "--oneline"],
        "git log",
    ),
    (
        "git diff --stat",
        "git",
        &["diff", "--stat"],
        "git diff --stat",
    ),
    ("git branch", "git", &["branch", "-a"], "git branch"),
    ("node -v", "node", &["-v"], "node -v"),
    ("npm run lint", "npm", &["run", "lint"], "npm run lint"),
    ("npm run build", "npm", &["run", "build"], "npm run build"),
    ("ls", "ls", &["-la"], "ls -la"),
    ("pwd", "pwd", &[], "pwd"),
];

#[derive(Debug, Deserialize, ToSchema)]
pub struct ShellExecPayload {
    pub command: String,
    #[serde(default, rename = "projectId")]
    pub project_id: Option<String>,
}

#[utoipa::path(
    post,
    path = "/api/v1/workspace/shell/exec",
    tag = "workspace",
    request_body = ShellExecPayload,
    responses(
        (status = 200, description = "Command outcome", body = serde_json::Value),
        (status = 400, description = "Unsupported command", body = serde_json::Value),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "No local checkout attached", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn shell_exec(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<ShellExecPayload>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer_node(context.role, "runs:manage") {
        return response;
    }
    if let Err(response) = host_gate("Host workspace shell disabled.") {
        return response;
    }
    let key = payload.command.trim().to_lowercase();
    let Some((_, program, args, label)) = SAFE_COMMANDS.iter().find(|(name, _, _, _)| *name == key)
    else {
        let allowed: Vec<&str> = SAFE_COMMANDS.iter().map(|(name, _, _, _)| *name).collect();
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": format!("Unsupported web command \"{key}\". Allowed: {}", allowed.join(", ")),
                "allowedCommands": allowed,
            })),
        )
            .into_response();
    };
    let project_id = parse_uuid(payload.project_id.as_ref());
    if let Some(project_id) = project_id {
        if let Err(response) = project_access(&state, &headers, Some(project_id)).await {
            return response;
        }
    }
    let root = match resolve_root(&state, context.organization.id, project_id, None).await {
        Ok(root) => root,
        Err(error) => return error.into_response(),
    };
    let Some(root) = root else {
        return node_error(
            StatusCode::CONFLICT,
            "Attach a local checkout before running commands.",
        );
    };
    let started = Instant::now();
    let output = run_command(program, args, &root.path, 20).await;
    let cwd_label = root
        .path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let duration_ms = started.elapsed().as_millis() as i64;
    let stdout = truncate_chars(&sanitize_output(&output.stdout), 512 * 1024);
    let stderr = truncate_chars(&sanitize_output(&output.stderr), 512 * 1024);
    if output.code == 0 && !output.timed_out {
        Json(json!({
            "ok": true,
            "command": label,
            "cwd": cwd_label,
            "durationMs": duration_ms,
            "stdout": stdout,
            "stderr": stderr,
        }))
        .into_response()
    } else {
        Json(json!({
            "ok": false,
            "command": label,
            "cwd": cwd_label,
            "durationMs": duration_ms,
            "stdout": stdout,
            "stderr": if stderr.is_empty() && !output.stderr.is_empty() { stderr } else if stderr.is_empty() { "Command failed".to_string() } else { stderr },
            "exitCode": output.code,
        }))
        .into_response()
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PluginActionPayload {
    pub action: String,
    #[serde(default, rename = "filePath")]
    pub file_path: Option<String>,
    #[serde(default, rename = "projectId")]
    pub project_id: Option<String>,
    #[serde(default, rename = "repositoryId")]
    pub repository_id: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct PluginFinding {
    pub line: i32,
    pub severity: String,
    pub rule: String,
    pub message: String,
}

fn contains_word(text: &str, word: &str) -> bool {
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(pos) = text[from..].find(word) {
        let start = from + pos;
        let before_ok = start == 0 || {
            let ch = text[..start].chars().last().unwrap_or(' ');
            !ch.is_alphanumeric() && ch != '_' && ch != '$'
        };
        let after_index = start + word.len();
        let after_ok = text[after_index..]
            .chars()
            .next()
            .is_none_or(|ch| !is_word_char(ch));
        let _ = bytes;
        if before_ok && after_ok {
            return true;
        }
        from = start + word.len();
    }
    false
}

fn followed_by_paren(text: &str, word: &str) -> bool {
    let mut from = 0;
    while let Some(pos) = text[from..].find(word) {
        let start = from + pos;
        let before_ok = start == 0 || {
            let ch = text[..start].chars().last().unwrap_or(' ');
            !ch.is_alphanumeric() && ch != '_' && ch != '$'
        };
        if before_ok {
            let rest = text[start + word.len()..].trim_start();
            if rest.starts_with('(') {
                return true;
            }
        }
        from = start + word.len();
    }
    false
}

fn has_secret_assignment(line: &str) -> bool {
    let lower = line.to_lowercase();
    let keys = [
        "api_key", "api-key", "apikey", "secret", "password", "token",
    ];
    for key in keys {
        let mut from = 0;
        while let Some(pos) = lower[from..].find(key) {
            let start = from + pos;
            let mut index = start + key.len();
            let bytes = lower.as_bytes();
            while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                index += 1;
            }
            if index < bytes.len() && (bytes[index] == b':' || bytes[index] == b'=') {
                index += 1;
                while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                    index += 1;
                }
                if index < bytes.len() && (bytes[index] == b'\'' || bytes[index] == b'"') {
                    index += 1;
                    let value_start = index;
                    while index < bytes.len()
                        && (bytes[index].is_ascii_alphanumeric()
                            || bytes[index] == b'_'
                            || bytes[index] == b'-')
                    {
                        index += 1;
                    }
                    if index - value_start >= 16
                        && index < bytes.len()
                        && (bytes[index] == b'\'' || bytes[index] == b'"')
                    {
                        return true;
                    }
                }
            }
            from = start + key.len();
        }
    }
    false
}

#[utoipa::path(
    post,
    path = "/api/v1/workspace/plugin-action",
    tag = "workspace",
    request_body = PluginActionPayload,
    responses(
        (status = 200, description = "Plugin action outcome", body = serde_json::Value),
        (status = 400, description = "Validation error", body = crate::api::auth::NodeErrorBody),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = crate::api::auth::NodeErrorBody),
        (status = 409, description = "No local checkout attached", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn plugin_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<PluginActionPayload>,
) -> Response {
    let context = match auth_or_node_error(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    if let Err(response) = require_writer_node(context.role, "runs:manage") {
        return response;
    }
    if let Err(response) =
        host_gate("Workspace plugin actions are available on local Kepler server.")
    {
        return response;
    }
    let action = payload.action.trim().to_string();
    let known = [
        "typecheck_workspace",
        "run_file_tests",
        "lint_file",
        "git_blame_file",
        "security_scan_file",
    ];
    if !known.contains(&action.as_str()) {
        return node_error(
            StatusCode::BAD_REQUEST,
            format!("Unsupported plugin action \"{action}\"."),
        );
    }
    let project_id = parse_uuid(payload.project_id.as_ref());
    let repository_id = parse_uuid(payload.repository_id.as_ref());
    if let Some(project_id) = project_id {
        if let Err(response) = project_access(&state, &headers, Some(project_id)).await {
            return response;
        }
    }
    let root = match resolve_root(&state, context.organization.id, project_id, repository_id).await
    {
        Ok(root) => root,
        Err(error) => return error.into_response(),
    };
    let Some(root) = root else {
        return node_error(
            StatusCode::CONFLICT,
            "Attach a local checkout before running plugin actions.",
        );
    };
    let rel_file_path = payload.file_path.clone().unwrap_or_default();
    let confined = if rel_file_path.is_empty() {
        None
    } else {
        match confine(&root.path, &rel_file_path, true) {
            Some(path) => Some(path),
            None => {
                return node_error(
                    StatusCode::BAD_REQUEST,
                    "Invalid or out-of-workspace filePath.",
                )
            }
        }
    };

    let started = Instant::now();
    let mut ok = true;
    let mut output: String;
    let mut findings: Vec<PluginFinding> = Vec::new();
    let plugin_name = match action.as_str() {
        "typecheck_workspace" => "TypeScript Strict LSP",
        "run_file_tests" => "Vitest Runner Bridge",
        "lint_file" => "ESLint Guard",
        "git_blame_file" => "GitLens Diff Inspector",
        _ => "Security SAST Scanner",
    };

    match action.as_str() {
        "typecheck_workspace" => {
            let result = run_command("npx", &["tsc", "--noEmit"], &root.path, 25).await;
            if result.code == 0 && !result.timed_out {
                let text = format!("{}{}", result.stdout, result.stderr);
                output = sanitize_output(text.trim());
                if output.is_empty() {
                    output = "TypeScript check passed with 0 errors.".to_string();
                }
            } else {
                ok = false;
                output = truncate_chars(
                    &sanitize_output(&format!("{}\n{}", result.stdout, result.stderr)),
                    6000,
                );
            }
        }
        "run_file_tests" => {
            let Some(file) = confined.clone() else {
                return node_error(
                    StatusCode::BAD_REQUEST,
                    "Open a test file (*.test.ts or *.spec.ts) to run file tests.",
                );
            };
            if !file.is_file() {
                return node_error(
                    StatusCode::BAD_REQUEST,
                    "Open a test file (*.test.ts or *.spec.ts) to run file tests.",
                );
            }
            let lower = file.to_string_lossy().to_lowercase();
            let is_test = [
                ".test.ts",
                ".test.tsx",
                ".test.js",
                ".test.mjs",
                ".spec.ts",
                ".spec.tsx",
                ".spec.js",
                ".spec.mjs",
            ]
            .iter()
            .any(|ext| lower.ends_with(ext));
            if !is_test {
                return node_error(
                    StatusCode::BAD_REQUEST,
                    "Active file is not a *.test.* or *.spec.* test suite.",
                );
            }
            let rel_target = file
                .strip_prefix(&root.path)
                .unwrap_or(&file)
                .to_string_lossy()
                .replace('\\', "/");
            let runner_args: Vec<&str> =
                if rel_target.contains("src/renderer/") || rel_target.contains("phase11") {
                    vec!["vitest", "run", &rel_target]
                } else {
                    vec!["tsx", "--test", &rel_target]
                };
            let result = run_command("npx", &runner_args, &root.path, 25).await;
            if result.code != 0 || result.timed_out {
                ok = false;
            }
            let combined = sanitize_output(&format!("{}\n{}", result.stdout, result.stderr));
            output = truncate_chars(combined.trim(), 6000);
        }
        "lint_file" => {
            let Some(file) = confined.clone().filter(|path| path.is_file()) else {
                return node_error(StatusCode::BAD_REQUEST, "Select a workspace file to lint.");
            };
            let content = read_lossy(&file).unwrap_or_default();
            for (index, line) in content.lines().enumerate() {
                if contains_word(line, "console") && line.contains(".log(") {
                    findings.push(PluginFinding {
                        line: (index + 1) as i32,
                        severity: "info".to_string(),
                        rule: "no-console".to_string(),
                        message: "Unexpected console.log statement.".to_string(),
                    });
                }
                if contains_word(line, "any") && (line.contains(": any") || line.contains("as any"))
                {
                    findings.push(PluginFinding {
                        line: (index + 1) as i32,
                        severity: "medium".to_string(),
                        rule: "no-explicit-any".to_string(),
                        message: "Avoid explicit `any` type.".to_string(),
                    });
                }
                if line.contains("TODO") || line.contains("FIXME") {
                    findings.push(PluginFinding {
                        line: (index + 1) as i32,
                        severity: "info".to_string(),
                        rule: "no-warning-comments".to_string(),
                        message: "Pending TODO/FIXME marker.".to_string(),
                    });
                }
            }
            let rel = file
                .strip_prefix(&root.path)
                .unwrap_or(&file)
                .to_string_lossy()
                .replace('\\', "/");
            output = if findings.is_empty() {
                format!("Lint clean for {rel} (0 diagnostics).")
            } else {
                findings
                    .iter()
                    .map(|f| format!("L{} [{}] {}: {}", f.line, f.severity, f.rule, f.message))
                    .collect::<Vec<_>>()
                    .join("\n")
            };
        }
        "git_blame_file" => {
            let Some(file) = confined.clone().filter(|path| path.is_file()) else {
                return node_error(
                    StatusCode::BAD_REQUEST,
                    "Select a workspace file to inspect git history.",
                );
            };
            let rel_target = file
                .strip_prefix(&root.path)
                .unwrap_or(&file)
                .to_string_lossy()
                .replace('\\', "/");
            let log = git_output(
                &root.path,
                &[
                    "log",
                    "-n",
                    "8",
                    "--pretty=format:%h %ad %an — %s",
                    "--date=short",
                    "--",
                    &rel_target,
                ],
                8,
            )
            .await;
            let stat = git_output(&root.path, &["status", "--short", "--", &rel_target], 5).await;
            match (log, stat) {
                (Ok(log_out), Ok(stat_out)) => {
                    let log_trimmed = log_out.trim();
                    output = [
                        format!("File: {rel_target}"),
                        format!(
                            "Status: {}",
                            if stat_out.trim().is_empty() {
                                "clean".to_string()
                            } else {
                                stat_out.trim().to_string()
                            }
                        ),
                        "Recent Commits:".to_string(),
                        if log_trimmed.is_empty() {
                            "(no commit history found)".to_string()
                        } else {
                            log_trimmed.to_string()
                        },
                    ]
                    .join("\n");
                }
                (Err(message), _) | (_, Err(message)) => {
                    ok = false;
                    output = sanitize_output(&message);
                }
            }
        }
        _ => {
            // security_scan_file
            let Some(file) = confined.clone().filter(|path| path.is_file()) else {
                return node_error(StatusCode::BAD_REQUEST, "Select a workspace file to scan.");
            };
            let content = read_lossy(&file).unwrap_or_default();
            for (index, line) in content.lines().enumerate() {
                let mut push = |severity: &str, rule: &str, message: &str| {
                    findings.push(PluginFinding {
                        line: (index + 1) as i32,
                        severity: severity.to_string(),
                        rule: rule.to_string(),
                        message: message.to_string(),
                    });
                };
                if followed_by_paren(line, "eval") {
                    push("high", "sast/no-eval", "Dynamic eval() execution detected.");
                }
                if line.contains("dangerouslySetInnerHTML") {
                    push(
                        "high",
                        "sast/xss-html",
                        "Raw HTML injection via dangerouslySetInnerHTML.",
                    );
                }
                if shell_true_present(line) {
                    push(
                        "high",
                        "sast/shell-injection",
                        "Child process spawned with shell: true.",
                    );
                }
                if followed_by_paren(line, "execSync") || followed_by_paren(line, "exec") {
                    push(
                        "medium",
                        "sast/shell-exec",
                        "Prefer argv-based execFile/execFileSync over shell exec.",
                    );
                }
                if has_secret_assignment(line) {
                    push(
                        "high",
                        "sast/hardcoded-secret",
                        "Potential hardcoded secret literal.",
                    );
                }
                if contains_word(line, "innerHTML") && line.contains("innerHTML") {
                    let after = line.split("innerHTML").nth(1).unwrap_or_default();
                    if after.trim_start().starts_with('=') {
                        push("high", "sast/dom-xss", "Direct innerHTML assignment.");
                    }
                }
            }
            ok = !findings.iter().any(|finding| finding.severity == "high");
            let rel = file
                .strip_prefix(&root.path)
                .unwrap_or(&file)
                .to_string_lossy()
                .replace('\\', "/");
            output = if findings.is_empty() {
                format!("SAST Scan PASSED for {rel} (0 security findings).")
            } else {
                findings
                    .iter()
                    .map(|f| {
                        format!(
                            "L{} [{}] {}: {}",
                            f.line,
                            f.severity.to_uppercase(),
                            f.rule,
                            f.message
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            };
        }
    }

    Json(json!({
        "ok": ok,
        "action": action,
        "pluginName": plugin_name,
        "filePath": if rel_file_path.is_empty() { Value::Null } else { json!(rel_file_path) },
        "findings": findings,
        "output": sanitize_output(&output),
        "durationMs": started.elapsed().as_millis() as i64,
    }))
    .into_response()
}

fn shell_true_present(line: &str) -> bool {
    let mut from = 0;
    while let Some(pos) = line[from..].find("shell") {
        let start = from + pos;
        let mut index = start + "shell".len();
        let bytes = line.as_bytes();
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index < bytes.len() && bytes[index] == b':' {
            index += 1;
            while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                index += 1;
            }
            if line[index..].starts_with("true") {
                let after = &line[index + 4..];
                if after.chars().next().is_none_or(|ch| !is_word_char(ch)) {
                    return true;
                }
            }
        }
        from = start + "shell".len();
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confinement_blocks_escapes_and_sensitive_segments() {
        let root = std::env::temp_dir().join(format!("kepler-ws-confine-{}", std::process::id()));
        std::fs::create_dir_all(root.join("src")).expect("temp root");
        let canon = std::fs::canonicalize(&root).expect("canonical root");
        assert_eq!(
            confine(&root, "src/main.rs", true),
            Some(canon.join("src/main.rs"))
        );
        assert_eq!(confine(&root, "../escape.rs", true), None);
        assert_eq!(confine(&root, "/etc/passwd", true), None);
        assert_eq!(confine(&root, ".git/config", true), None);
        assert_eq!(confine(&root, ".env", true), None);
        assert_eq!(confine(&root, "config/.env.local", true), None);
        assert!(confine(&root, ".git/config", false).is_some());
        let written = confine(&root, "src/new.rs", true).expect("write target confined");
        std::fs::create_dir_all(written.parent().expect("parent")).expect("parent dir");
        std::fs::write(&written, "pub fn added() {}\n").expect("write file");
        let read_back = confine(&root, "src/new.rs", true).expect("read target confined");
        assert!(read_back.is_file(), "written file must be found by confine");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn definition_matching_covers_the_node_languages() {
        assert_eq!(
            match_definition("export function greet() {}", "greet"),
            Some("function")
        );
        assert_eq!(
            match_definition("pub async fn run() {}", "run"),
            Some("function")
        );
        assert_eq!(
            match_definition("def helper():", "helper"),
            Some("function")
        );
        assert_eq!(match_definition("class Widget {}", "Widget"), Some("class"));
        assert_eq!(
            match_definition("export interface Shape {}", "Shape"),
            Some("interface")
        );
        assert_eq!(
            match_definition("export type Alias = string;", "Alias"),
            Some("type")
        );
        assert_eq!(match_definition("const total = 1;", "total"), Some("const"));
        assert_eq!(
            match_definition("pub struct Point;", "Point"),
            Some("symbol")
        );
        assert_eq!(match_definition("function other() {}", "greet"), None);
        assert_eq!(match_definition("function greetings() {}", "greet"), None);
    }

    #[test]
    fn symbol_extraction_walks_word_chars() {
        let content = "const alpha = beta + gamma;\nsecond line here";
        assert_eq!(extract_symbol_at(content, 0, 14), "beta");
        assert_eq!(extract_symbol_at(content, 1, 8), "line");
        assert_eq!(extract_symbol_at(content, 9, 0), "");
    }
}
