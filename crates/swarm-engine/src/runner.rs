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
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentLaunch {
    pub runtime: String,
    pub command: String,
    #[serde(default)]
    pub base_args: Vec<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
    /// Extra environment for the process: the engine sets the swarm board here, a launch profile
    /// sets a base URL.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Execution {
    pub session_id: Uuid,
    pub status: AgentSessionStatus,
    pub exit_code: Option<i32>,
    pub output: String,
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
                ..ExecutionPolicy::default()
            },
        })
        .await
}

/// Polls a session until it leaves `Running`. After `limit` the session is terminated.
pub(crate) async fn wait_for(
    manager: &AgentRuntimeManager,
    session_id: Uuid,
    limit: Duration,
) -> Result<Execution, RuntimeError> {
    let started = tokio::time::Instant::now();
    loop {
        let snapshot = manager.observe(session_id).await?;
        if snapshot.status != AgentSessionStatus::Running {
            let output = manager.read_history(session_id).await?;
            return Ok(Execution {
                session_id,
                status: snapshot.status,
                exit_code: snapshot.exit_code,
                output,
            });
        }
        if started.elapsed() >= limit {
            manager.terminate(session_id).await?;
            let output = manager.read_history(session_id).await?;
            return Ok(Execution {
                session_id,
                status: AgentSessionStatus::TimedOut,
                exit_code: snapshot.exit_code,
                output,
            });
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Last `max` characters of `text`.
pub(crate) fn tail(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        text.to_string()
    } else {
        text.chars().skip(count - max).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_keeps_the_end_of_the_text() {
        assert_eq!(tail("abcdef", 3), "def");
        assert_eq!(tail("abc", 10), "abc");
        assert_eq!(tail("", 3), "");
    }
}
