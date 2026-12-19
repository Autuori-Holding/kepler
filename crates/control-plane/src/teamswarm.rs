//! TeamSwarm's noticeboard, read from the machine that runs the control plane.
//!
//! TeamSwarm is a separate tool. When `KEPLER_TEAMSWARM_CMD` names its entry point, the panel asks
//! this endpoint for its state: the command runs with `--stato-json`, its JSON is checked for shape
//! and size and handed on. Nothing is written back, and nothing the tool prints reaches a client
//! unless it parsed as one JSON object.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::{Duration, Instant},
};

use axum::{extract::State, http::HeaderMap, routing::get, Json, Router};
use chrono::Utc;
use serde::Serialize;
use serde_json::Value;
use tokio::{io::AsyncReadExt, process::Command};
use utoipa::ToSchema;

use crate::{api::guards, error::ApiError, state::AppState};

/// How long one run of the tool may take.
const RUN_LIMIT: Duration = Duration::from_secs(10);
/// A busy panel asks every few seconds; the tool is only run this often.
const KEEP: Duration = Duration::from_secs(3);
/// More than this is not a noticeboard.
const MAX_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Serialize, ToSchema)]
pub struct TeamSwarmState {
    /// Whether this server knows where TeamSwarm is. When false the panel shows nothing about it.
    pub configured: bool,
    /// Whether the last run produced a state.
    pub ok: bool,
    /// Why it did not, in words that name no path or host.
    pub error: Option<String>,
    pub fetched_at: Option<String>,
    /// The noticeboard exactly as TeamSwarm prints it: agents, tasks, messages, worktrees, gate.
    #[schema(value_type = Option<Object>)]
    pub state: Option<Value>,
}

impl TeamSwarmState {
    fn unconfigured() -> Self {
        Self {
            configured: false,
            ok: false,
            error: None,
            fetched_at: None,
            state: None,
        }
    }

    fn failed(reason: &str) -> Self {
        Self {
            configured: true,
            ok: false,
            error: Some(reason.to_string()),
            fetched_at: Some(Utc::now().to_rfc3339()),
            state: None,
        }
    }

    fn with(state: Value) -> Self {
        Self {
            configured: true,
            ok: true,
            error: None,
            fetched_at: Some(Utc::now().to_rfc3339()),
            state: Some(state),
        }
    }
}

pub fn router() -> Router<AppState> {
    Router::new().route("/api/v1/teamswarm/state", get(teamswarm_state))
}

#[utoipa::path(
    get,
    path = "/api/v1/teamswarm/state",
    tag = "teamswarm",
    responses(
        (status = 200, description = "TeamSwarm's noticeboard, or why it is not available", body = TeamSwarmState),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn teamswarm_state(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<TeamSwarmState>, ApiError> {
    // The board carries what agents say to each other: not for a viewer.
    guards::require_writer(&state, &headers).await?;
    let Some(command) = std::env::var_os("KEPLER_TEAMSWARM_CMD")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
    else {
        return Ok(Json(TeamSwarmState::unconfigured()));
    };
    let project = std::env::var("KEPLER_TEAMSWARM_PROJECT")
        .ok()
        .filter(|name| !name.is_empty());

    static CACHE: Mutex<Option<(Instant, Value)>> = Mutex::new(None);
    if let Some((at, value)) = CACHE.lock().ok().and_then(|cache| cache.clone()) {
        if at.elapsed() < KEEP {
            return Ok(Json(TeamSwarmState::with(value)));
        }
    }
    let answer = match run_state(&command, project.as_deref(), RUN_LIMIT).await {
        Ok(value) => {
            if let Ok(mut cache) = CACHE.lock() {
                *cache = Some((Instant::now(), value.clone()));
            }
            TeamSwarmState::with(value)
        }
        Err(reason) => TeamSwarmState::failed(reason),
    };
    Ok(Json(answer))
}

/// Runs `<command> --stato-json [--progetto <name>]` and returns the one JSON object it prints.
/// A `.mjs` entry point runs under `node`.
pub async fn run_state(
    command: &Path,
    project: Option<&str>,
    limit: Duration,
) -> Result<Value, &'static str> {
    let mut process = if command.extension().is_some_and(|ext| ext == "mjs") {
        let mut node = Command::new("node");
        node.arg(command);
        node
    } else {
        Command::new(command)
    };
    process.arg("--stato-json");
    if let Some(name) = project {
        process.arg("--progetto").arg(name);
    }
    process
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // A script that was just written or replaced can be briefly busy ("text file busy"): ask again.
    let mut attempts = 0;
    let mut child = loop {
        match process.spawn() {
            Ok(child) => break child,
            Err(error) if error.raw_os_error() == Some(26) && attempts < 5 => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(_) => return Err("TeamSwarm could not be started."),
        }
    };
    let mut stdout = child
        .stdout
        .take()
        .ok_or("TeamSwarm could not be started.")?;

    let read = async {
        let mut bytes = Vec::new();
        // One byte past the cap tells "exactly full" from "too long".
        (&mut stdout)
            .take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| "TeamSwarm's answer could not be read.")?;
        if bytes.len() > MAX_BYTES {
            return Err("TeamSwarm's answer is too large.");
        }
        let status = child
            .wait()
            .await
            .map_err(|_| "TeamSwarm did not finish.")?;
        if !status.success() {
            return Err("TeamSwarm stopped with an error.");
        }
        Ok(bytes)
    };
    let bytes = tokio::time::timeout(limit, read)
        .await
        .map_err(|_| "TeamSwarm did not answer in time.")??;

    let mut value: Value =
        serde_json::from_slice(&bytes).map_err(|_| "TeamSwarm did not print JSON.")?;
    if !value.is_object() || value.get("errore").is_some() {
        return Err("TeamSwarm reported a problem.");
    }
    strip_paths(&mut value);
    Ok(value)
}

/// The panel has no use for where a worktree sits on the host, and a client should not learn it.
fn strip_paths(value: &mut Value) {
    if let Some(entries) = value.get_mut("worktrees").and_then(Value::as_array_mut) {
        for entry in entries {
            if let Some(object) = entry.as_object_mut() {
                object.remove("percorso");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn script(name: &str, body: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kepler-teamswarm-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).expect("write script");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        path
    }

    const LIMIT: Duration = Duration::from_secs(5);

    #[tokio::test]
    async fn passes_on_the_board_and_drops_host_paths() {
        let tool = script(
            "ok",
            r#"echo '{"progetto":"demo","operai":{"voci":[]},"worktrees":[{"ramo":"a","percorso":"/srv/x"}]}'"#,
        );
        let value = run_state(&tool, None, LIMIT).await.expect("a state");
        assert_eq!(value["progetto"], "demo");
        assert_eq!(value["worktrees"][0]["ramo"], "a");
        assert!(value["worktrees"][0].get("percorso").is_none());
    }

    #[tokio::test]
    async fn names_the_project_when_one_is_set() {
        let tool = script("arg", r#"printf '{"args":"%s"}' "$*""#);
        let value = run_state(&tool, Some("demo"), LIMIT)
            .await
            .expect("a state");
        assert_eq!(value["args"], "--stato-json --progetto demo");
    }

    #[tokio::test]
    async fn refuses_what_is_not_one_json_object() {
        let not_json = script("text", "echo hello");
        assert_eq!(
            run_state(&not_json, None, LIMIT).await.unwrap_err(),
            "TeamSwarm did not print JSON."
        );
        let array = script("array", "echo '[1,2]'");
        assert_eq!(
            run_state(&array, None, LIMIT).await.unwrap_err(),
            "TeamSwarm reported a problem."
        );
        let error = script("error", r#"echo '{"errore":"boom"}'"#);
        assert_eq!(
            run_state(&error, None, LIMIT).await.unwrap_err(),
            "TeamSwarm reported a problem."
        );
    }

    #[tokio::test]
    async fn reports_a_failing_or_missing_tool_without_its_words() {
        let failing = script("fail", "echo '/srv/secret path' >&2; exit 3");
        assert_eq!(
            run_state(&failing, None, LIMIT).await.unwrap_err(),
            "TeamSwarm stopped with an error."
        );
        let missing = PathBuf::from("/nonexistent/teamswarm");
        assert_eq!(
            run_state(&missing, None, LIMIT).await.unwrap_err(),
            "TeamSwarm could not be started."
        );
    }

    #[tokio::test]
    async fn gives_up_on_a_slow_tool() {
        let slow = script("slow", "sleep 5; echo '{}'");
        assert_eq!(
            run_state(&slow, None, Duration::from_millis(200))
                .await
                .unwrap_err(),
            "TeamSwarm did not answer in time."
        );
    }

    #[tokio::test]
    async fn refuses_an_answer_past_the_cap() {
        let big = script("big", "head -c 2200000 /dev/zero | tr '\\0' 'a'");
        assert_eq!(
            run_state(&big, None, LIMIT).await.unwrap_err(),
            "TeamSwarm's answer is too large."
        );
    }
}
