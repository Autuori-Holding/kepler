//! Wrapper around the Herdr local socket API (protocol 22).
//!
//! Every request is a newline-delimited JSON object
//! `{"id","method","params"}` sent over a Unix stream socket
//! (`HERDR_SOCKET_PATH` or `~/.config/herdr/herdr.sock`). Responses are
//! `{"id","result":...}` or `{"id","error":{...}}` lines. Each call carries
//! its own timeout.
//!
//! The CLI (`herdr --machine <label>`) is only a fallback for remote
//! targets; local runs use the socket.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

use crate::error::{Error, Result};

/// Information about a worktree returned by `worktree.list` / `worktree.create`.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct WorktreeInfo {
    pub path: String,
    pub label: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub is_bare: bool,
    #[serde(default)]
    pub is_detached: bool,
    #[serde(default)]
    pub is_prunable: bool,
    #[serde(default)]
    pub is_linked_worktree: bool,
    #[serde(default)]
    pub open_workspace_id: Option<String>,
}

/// Information about a pane returned by `agent.get` / `pane.get`.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct PaneInfo {
    pub pane_id: String,
    pub workspace_id: String,
    pub tab_id: String,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub agent_status: Option<String>,
    #[serde(default)]
    pub focused: bool,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub revision: u64,
}

/// Result of `agent.start`.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct AgentStartResult {
    pub pane_id: String,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub agent_status: Option<String>,
}

/// Result of `agent.read`.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct PaneReadResult {
    pub pane_id: String,
    pub workspace_id: String,
    pub tab_id: String,
    pub text: String,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub revision: u64,
}

/// Result of `worktree.create`.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct WorktreeCreateResult {
    pub worktree: WorktreeInfo,
    pub workspace_id: String,
    pub tab_id: String,
    #[serde(default)]
    pub root_pane: Option<RootPaneInfo>,
}

/// A root pane opened for a worktree.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct RootPaneInfo {
    pub pane_id: String,
    pub workspace_id: String,
    pub tab_id: String,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub agent_status: Option<String>,
}

/// A client connected to the Herdr socket API.
#[derive(Debug, Clone)]
pub struct Herdr {
    socket_path: PathBuf,
    timeout: Duration,
}

impl Herdr {
    /// Connect to the Herdr socket at the default location, honoring
    /// `HERDR_SOCKET_PATH` when set.
    pub fn new() -> Result<Self> {
        let socket_path = std::env::var("HERDR_SOCKET_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|_| {
                std::env::var("HOME")
                    .map(|h| PathBuf::from(h).join(".config/herdr/herdr.sock"))
                    .unwrap_or_else(|_| PathBuf::from("/tmp/herdr.sock"))
            });
        Ok(Self {
            socket_path,
            timeout: Duration::from_secs(30),
        })
    }

    /// Connect to an explicit socket path (the caller resolved it, for
    /// example from `HERDR_SOCKET_PATH` with Node's sanitizing rules).
    pub fn with_socket_path(socket_path: impl Into<PathBuf>) -> Self {
        Self {
            socket_path: socket_path.into(),
            timeout: Duration::from_secs(30),
        }
    }

    /// The socket path this client connects to.
    pub fn socket_path(&self) -> &PathBuf {
        &self.socket_path
    }

    /// Set the per-request timeout.
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Send a request and parse the typed response.
    async fn request<
        P: Serialize + Send + Sync + 'static,
        T: DeserializeOwned + Send + Sync + 'static,
    >(
        &self,
        method: &str,
        params: &P,
    ) -> Result<T> {
        let socket_path = self.socket_path.clone();
        let timeout = self.timeout;
        let method_owned = method.to_string();
        let request_json = serde_json::to_string(&serde_json::json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "method": method,
            "params": params,
        }))
        .map_err(Error::HerdrJson)?;

        tokio::time::timeout(timeout, async move {
            let mut stream =
                UnixStream::connect(&socket_path)
                    .await
                    .map_err(|source| Error::Herdr {
                        subcommand: method_owned.clone(),
                        message: format!("failed to connect: {source}"),
                    })?;

            stream
                .write_all(request_json.as_bytes())
                .await
                .map_err(|source| Error::Herdr {
                    subcommand: method_owned.clone(),
                    message: format!("failed to write request: {source}"),
                })?;
            stream
                .write_all(b"\n")
                .await
                .map_err(|source| Error::Herdr {
                    subcommand: method_owned.clone(),
                    message: format!("failed to write newline: {source}"),
                })?;
            stream.flush().await.map_err(|source| Error::Herdr {
                subcommand: method_owned.clone(),
                message: format!("failed to flush: {source}"),
            })?;
            stream.shutdown().await.map_err(|source| Error::Herdr {
                subcommand: method_owned.clone(),
                message: format!("failed to shutdown: {source}"),
            })?;

            // Read the response line.
            let mut reader = BufReader::new(stream);
            let mut line_buf = String::new();
            AsyncBufReadExt::read_line(&mut reader, &mut line_buf)
                .await
                .map_err(|source| Error::Herdr {
                    subcommand: method_owned.clone(),
                    message: format!("failed to read response: {source}"),
                })?;
            if line_buf.is_empty() {
                return Err(Error::Herdr {
                    subcommand: method_owned,
                    message: "herdr closed the connection without a response".to_string(),
                });
            }

            let value: serde_json::Value =
                serde_json::from_str(&line_buf).map_err(Error::HerdrJson)?;
            if let Some(err) = value
                .get("error")
                .and_then(|e| serde_json::from_value::<HerdrError>(e.clone()).ok())
            {
                return Err(Error::Herdr {
                    subcommand: method_owned.clone(),
                    message: format!("{}: {}", err.code, err.message),
                });
            }
            let result = value.get("result").ok_or_else(|| Error::Herdr {
                subcommand: method_owned,
                message: "response contained neither result nor error".to_string(),
            })?;
            serde_json::from_value(result.clone()).map_err(Error::HerdrJson)
        })
        .await
        .map_err(|_| Error::Herdr {
            subcommand: method.to_string(),
            message: "request timed out".to_string(),
        })?
    }

    /// List known worktrees.
    pub async fn worktree_list(&self) -> Result<Vec<WorktreeInfo>> {
        let result: WorktreeListResult = self.request("worktree.list", &EmptyParams).await?;
        Ok(result.worktrees)
    }

    /// Create a git worktree and open a Herdr workspace for it.
    pub async fn worktree_create(
        &self,
        path: &str,
        branch: &str,
        label: &str,
        cwd: Option<&str>,
    ) -> Result<WorktreeCreateResult> {
        let mut params: HashMap<String, serde_json::Value> = HashMap::new();
        params.insert("path".to_string(), serde_json::json!(path));
        params.insert("branch".to_string(), serde_json::json!(branch));
        params.insert("label".to_string(), serde_json::json!(label));
        params.insert("focus".to_string(), serde_json::json!(false));
        if let Some(cwd) = cwd {
            params.insert("cwd".to_string(), serde_json::json!(cwd));
        }
        self.request("worktree.create", &params).await
    }

    /// Start an agent in an existing pane.
    pub async fn agent_start(
        &self,
        name: &str,
        kind: &str,
        pane_id: &str,
        engine_args: &[String],
    ) -> Result<AgentStartResult> {
        let params = serde_json::json!({
            "name": name,
            "kind": kind,
            "pane_id": pane_id,
            "args": engine_args,
        });
        self.request("agent.start", &params).await
    }

    /// Read the terminal output of a pane.
    pub async fn pane_read(&self, pane_id: &str, lines: Option<u32>) -> Result<PaneReadResult> {
        let mut params: HashMap<String, serde_json::Value> = HashMap::new();
        params.insert("target".to_string(), serde_json::json!(pane_id));
        params.insert("source".to_string(), serde_json::json!("recent"));
        if let Some(lines) = lines {
            params.insert("lines".to_string(), serde_json::json!(lines));
        }
        self.request("agent.read", &params).await
    }

    /// Get pane information, including `agent_status`.
    pub async fn pane_get(&self, pane_id: &str) -> Result<PaneInfo> {
        let params = serde_json::json!({ "pane_id": pane_id });
        self.request("agent.get", &params).await
    }

    /// List panes on the server (`pane.list`). Entries are loose: a list row
    /// does not carry the workspace/tab ids a `PaneInfo` requires.
    pub async fn pane_list(&self) -> Result<Vec<PaneListEntry>> {
        let result: PaneListResult = self.request("pane.list", &EmptyParams).await?;
        Ok(result.panes)
    }

    /// Close a pane.
    pub async fn pane_close(&self, pane_id: &str) -> Result<()> {
        let params = serde_json::json!({ "pane_id": pane_id });
        let _result: serde_json::Value = self.request("pane.close", &params).await?;
        Ok(())
    }

    /// Create a workspace for a branch.
    pub async fn workspace_create(
        &self,
        branch: &str,
        path: &str,
    ) -> Result<WorkspaceCreateResult> {
        let params = serde_json::json!({ "branch": branch, "path": path });
        self.request("workspace.create", &params).await
    }

    /// Wait for an agent pane to reach a terminal state.
    pub async fn agent_wait(&self, pane_id: &str) -> Result<AgentWaitResult> {
        let params = serde_json::json!({ "pane_id": pane_id });
        self.request("agent.wait", &params).await
    }

    /// Subscribe to Herdr event stream.
    pub async fn events_subscribe(&self) -> Result<EventsSubscribeResult> {
        let params = EmptyParams;
        self.request("events.subscribe", &params).await
    }

    /// Snapshot a session.
    pub async fn session_snapshot(&self, session_id: &str) -> Result<SessionSnapshotResult> {
        let params = serde_json::json!({ "session_id": session_id });
        self.request("session.snapshot", &params).await
    }
}

/// One pane in a `pane.list` response.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct PaneListEntry {
    pub pane_id: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
struct PaneListResult {
    panes: Vec<PaneListEntry>,
}

#[derive(Debug, serde::Deserialize)]
struct HerdrError {
    code: String,
    message: String,
}

#[derive(Debug, serde::Deserialize)]
struct WorktreeListResult {
    worktrees: Vec<WorktreeInfo>,
}

/// Empty parameters for methods that take no body.
#[derive(Debug, Serialize)]
struct EmptyParams;

/// Result of `workspace.create`.
#[derive(Debug, Deserialize)]
pub struct WorkspaceCreateResult {
    pub workspace_id: String,
    pub branch: String,
    pub path: String,
}

/// Result of `agent.wait`.
#[derive(Debug, Deserialize)]
pub struct AgentWaitResult {
    pub pane_id: String,
    pub agent_status: String,
}

/// Result of `events.subscribe`.
#[derive(Debug, Deserialize)]
pub struct EventsSubscribeResult {
    pub subscription_id: String,
}

/// Result of `session.snapshot`.
#[derive(Debug, Deserialize)]
pub struct SessionSnapshotResult {
    pub session_id: String,
    pub snapshot: serde_json::Value,
}

impl WorktreeCreateResult {
    /// The pane id of the root pane opened for this worktree.
    pub fn pane_id(&self) -> Option<&str> {
        self.root_pane.as_ref().map(|p| p.pane_id.as_str())
    }
}

impl PaneInfo {
    /// The agent status reported by Herdr (`idle`, `working`, `done`, ...).
    pub fn agent_status(&self) -> Option<&str> {
        self.agent_status.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_error_response() {
        let json = r#"{"id":"cli:worktree:create","error":{"code":"linked_worktree_source","message":"New and open worktree actions start from the repo parent workspace."}}"#;
        let value: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(value["id"], "cli:worktree:create");
        assert!(value["result"].is_null());
        assert!(value["error"].is_object());
        let err = &value["error"];
        assert_eq!(err["code"], "linked_worktree_source");
        let _built = serde_json::json!({"id":"x","result":null,"error":null});
        let _ = _built["id"];
    }

    #[test]
    fn pane_id_accessor() {
        let json = r#"{"pane_id":"w1:p1","workspace_id":"w1","tab_id":"w1:t1","agent":"oc-k-runner","agent_status":"working","focused":true,"cwd":null,"revision":1}"#;
        let pane: PaneInfo = serde_json::from_str(json).unwrap();
        assert_eq!(pane.pane_id, "w1:p1");
        assert_eq!(pane.agent_status.as_deref(), Some("working"));
    }

    #[test]
    fn pane_read_result_parses() {
        let json = r#"{"pane_id":"w1:p1","workspace_id":"w1","tab_id":"w1:t1","source":"recent","format":"text","text":"hello","revision":1,"truncated":false}"#;
        let result: PaneReadResult = serde_json::from_str(json).unwrap();
        assert_eq!(result.pane_id, "w1:p1");
        assert_eq!(result.text, "hello");
        assert!(!result.truncated);
    }

    #[test]
    fn worktree_create_result_pane_id() {
        let json = r#"{"worktree":{"path":".cache/wt/foo","label":"foo","branch":"lavoro/foo","is_bare":false,"is_detached":false,"is_prunable":false,"is_linked_worktree":false,"open_workspace_id":null},"workspace_id":"w1","tab_id":"w1:t1","root_pane":{"pane_id":"w1:p1","workspace_id":"w1","tab_id":"w1:t1","agent":null,"agent_status":null}}"#;
        let result: WorktreeCreateResult = serde_json::from_str(json).unwrap();
        assert_eq!(result.pane_id(), Some("w1:p1"));
    }
}
