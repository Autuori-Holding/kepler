use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use kepler_agent_adapters::InvocationRequest;
use kepler_agent_runtime::{
    AgentRuntimeManager, AgentSessionSnapshot, AgentSessionStatus, ExecutionPolicy, RuntimeError,
    SpawnAgentRequest,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// How to start one agent: which adapter, which binary, which fixed arguments.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentLaunch {
    pub runtime: String,
    pub command: String,
    #[serde(default)]
    pub base_args: Vec<String>,
    #[serde(default)]
    pub model: Option<String>,
    /// Models to try, in order, when the current one stays silent.
    #[serde(default)]
    pub fallbacks: Vec<String>,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
    /// Extra environment for the process: the engine sets the swarm board here, a launch profile
    /// sets a base URL.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

/// Why the runtime stopped waiting for a worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum StopReason {
    /// The worker ended by itself.
    Finished,
    /// It wrote nothing for longer than the silence budget and was terminated.
    Silence,
    /// It hit the total time cap and was terminated.
    Deadline,
}

#[derive(Debug, Clone, Serialize)]
pub struct Execution {
    pub session_id: Uuid,
    pub status: AgentSessionStatus,
    pub exit_code: Option<i32>,
    pub output: String,
    pub total_bytes: u64,
    pub truncated: bool,
    pub stop: StopReason,
}

impl Execution {
    pub fn succeeded(&self) -> bool {
        self.status == AgentSessionStatus::Completed && self.exit_code == Some(0)
    }
}

pub(crate) async fn spawn_agent(
    manager: &AgentRuntimeManager,
    launch: &AgentLaunch,
    prompt: &str,
    directory: &Path,
) -> Result<AgentSessionSnapshot, RuntimeError> {
    manager
        .spawn(SpawnAgentRequest {
            runtime: launch.runtime.clone(),
            invocation: InvocationRequest {
                command: launch.command.clone(),
                base_args: launch.base_args.clone(),
                env: launch.env.clone(),
                allowed_tools: vec![],
                disallowed_tools: vec![],
                model: launch.model.clone(),
                prompt: prompt.to_string(),
                working_directory: None,
            },
            policy: ExecutionPolicy {
                working_directory: Some(directory.to_path_buf()),
                timeout_secs: launch.timeout_secs,
                close_stdin: true,
                ..ExecutionPolicy::default()
            },
        })
        .await
}

/// Polls a session until it leaves `Running`. It is terminated after `limit`, or after `silence`
/// without a single output chunk. Silence is measured from the last chunk, not from the start, so
/// a worker that keeps talking is never killed for being slow.
pub(crate) async fn wait_for(
    manager: &AgentRuntimeManager,
    session_id: Uuid,
    limit: Duration,
    silence: Option<Duration>,
) -> Result<Execution, RuntimeError> {
    let started = tokio::time::Instant::now();
    let mut last_output = tokio::time::Instant::now();
    let mut events = manager.stream_output(session_id).await?;
    loop {
        while let Ok(event) = events.try_recv() {
            if event.chunk.is_some() {
                last_output = tokio::time::Instant::now();
            }
        }
        let snapshot = manager.observe(session_id).await?;
        if snapshot.status != AgentSessionStatus::Running {
            let captured = manager.read_output(session_id).await?;
            return Ok(Execution {
                session_id,
                status: snapshot.status,
                exit_code: snapshot.exit_code,
                output: captured.content,
                total_bytes: captured.total_bytes,
                truncated: captured.truncated,
                stop: StopReason::Finished,
            });
        }
        let stop = if silence.is_some_and(|budget| last_output.elapsed() >= budget) {
            Some(StopReason::Silence)
        } else if started.elapsed() >= limit {
            Some(StopReason::Deadline)
        } else {
            None
        };
        if let Some(stop) = stop {
            manager.terminate(session_id).await?;
            let captured = manager.read_output(session_id).await?;
            return Ok(Execution {
                session_id,
                status: AgentSessionStatus::TimedOut,
                exit_code: snapshot.exit_code,
                output: captured.content,
                total_bytes: captured.total_bytes,
                truncated: captured.truncated,
                stop,
            });
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn preview_keeps_the_beginning_and_end_of_long_text() {
        let text = format!("START{}END", "x".repeat(100));
        let preview = crate::output::bounded_preview(&text, 30);
        assert!(preview.starts_with("START"));
        assert!(preview.ends_with("END"));
        assert!(preview.contains("chars omitted"));
    }
}
