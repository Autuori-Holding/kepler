use std::collections::BTreeMap;

use kepler_agent_adapters::{adapter_for, AdapterError, AgentAdapter, InvocationRequest};
use serde::Serialize;
use utoipa::ToSchema;

use super::models::AgentRegistration;

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct Invocation {
    pub program: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub working_directory: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("unsupported agent runtime: {0}")]
    UnsupportedRuntime(String),
    #[error("agent command cannot be empty")]
    EmptyCommand,
    #[error("agent command contains an invalid character")]
    InvalidCommand,
    #[error("agent argument contains an invalid character")]
    InvalidArgument,
    #[error("agent prompt cannot be empty")]
    EmptyPrompt,
    #[error("agent runtime mismatch: expected {expected}, found {found}")]
    RuntimeMismatch {
        expected: &'static str,
        found: String,
    },
}

pub trait AgentRuntime: Send + Sync {
    fn id(&self) -> &'static str;

    fn validate(&self, registration: &AgentRegistration) -> Result<(), RuntimeError>;

    fn build_invocation(
        &self,
        registration: &AgentRegistration,
        prompt: &str,
    ) -> Result<Invocation, RuntimeError>;
}

struct AdapterBackedRuntime {
    adapter: Box<dyn AgentAdapter>,
}

impl AgentRuntime for AdapterBackedRuntime {
    fn id(&self) -> &'static str {
        self.adapter.runtime_id()
    }

    fn validate(&self, registration: &AgentRegistration) -> Result<(), RuntimeError> {
        if registration.runtime != self.id() {
            return Err(RuntimeError::RuntimeMismatch {
                expected: self.id(),
                found: registration.runtime.clone(),
            });
        }
        self.adapter
            .validate_common(&registration.command, &registration.args)
            .map_err(map_adapter_error)
    }

    fn build_invocation(
        &self,
        registration: &AgentRegistration,
        prompt: &str,
    ) -> Result<Invocation, RuntimeError> {
        self.validate(registration)?;
        if prompt.trim().is_empty() {
            return Err(RuntimeError::EmptyPrompt);
        }

        let inv = self
            .adapter
            .build_invocation(&InvocationRequest {
                command: registration.command.clone(),
                base_args: registration.args.clone(),
                env: registration.env.clone(),
                allowed_tools: registration.allowed_tools.clone(),
                disallowed_tools: registration.disallowed_tools.clone(),
                model: registration.model.clone(),
                prompt: prompt.to_string(),
                working_directory: None,
            })
            .map_err(map_adapter_error)?;

        Ok(Invocation {
            program: inv.program,
            args: inv.args,
            env: inv.env,
            working_directory: inv.working_directory,
        })
    }
}

pub fn runtime_for(runtime: &str) -> Result<Box<dyn AgentRuntime>, RuntimeError> {
    let adapter = adapter_for(runtime).map_err(map_adapter_error)?;
    Ok(Box::new(AdapterBackedRuntime { adapter }))
}

fn map_adapter_error(err: AdapterError) -> RuntimeError {
    match err {
        AdapterError::UnsupportedRuntime(other) => RuntimeError::UnsupportedRuntime(other),
        AdapterError::EmptyCommand => RuntimeError::EmptyCommand,
        AdapterError::InvalidCommand => RuntimeError::InvalidCommand,
        AdapterError::InvalidArgument => RuntimeError::InvalidArgument,
        AdapterError::EmptyPrompt => RuntimeError::EmptyPrompt,
        other => RuntimeError::UnsupportedRuntime(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::models::{CLAUDE_CODE_RUNTIME, CODEX_RUNTIME};
    use uuid::Uuid;

    fn registration(runtime: &str, command: &str) -> AgentRegistration {
        AgentRegistration {
            id: Uuid::new_v4(),
            organization_id: Uuid::new_v4(),
            project_id: None,
            name: "backend".into(),
            slug: None,
            system_prompt: String::new(),
            runtime: runtime.into(),
            command: command.into(),
            args: vec!["--verbose".into()],
            env: BTreeMap::new(),
            allowed_tools: vec!["Read".into(), "Edit".into()],
            disallowed_tools: vec!["WebFetch".into()],
            model: Some("test-model".into()),
            enabled: true,
            assigned_vertical_ids: Vec::new(),
            assigned_skill_slugs: Vec::new(),
            assigned_mcp_server_ids: Vec::new(),
            assigned_plugin_ids: Vec::new(),
            preferred_cli_id: None,
            max_concurrent_runs: 3,
            max_cost_per_run_usd: 10.0,
            project_permissions: Vec::new(),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn claude_adapter_builds_hardened_invocation() {
        let registration = registration(CLAUDE_CODE_RUNTIME, "claude");
        let runtime = runtime_for(CLAUDE_CODE_RUNTIME).unwrap();
        let invocation = runtime
            .build_invocation(&registration, "Implement the endpoint")
            .unwrap();

        assert_eq!(invocation.program, "claude");
        assert!(invocation.args.contains(&"--permission-mode".into()));
        assert!(invocation.args.contains(&"--allowedTools".into()));
        assert!(invocation.args.contains(&"--disallowedTools".into()));
    }

    #[test]
    fn codex_adapter_builds_sandboxed_invocation() {
        let registration = registration(CODEX_RUNTIME, "codex");
        let runtime = runtime_for(CODEX_RUNTIME).unwrap();
        let invocation = runtime
            .build_invocation(&registration, "Implement the endpoint")
            .unwrap();

        assert_eq!(invocation.program, "codex");
        assert!(invocation.args.contains(&"--sandbox".into()));
        assert!(invocation.args.contains(&"workspace-write".into()));
    }

    #[test]
    fn rejects_runtime_mismatch() {
        let registration = registration(CODEX_RUNTIME, "codex");
        let runtime = runtime_for(CLAUDE_CODE_RUNTIME).unwrap();

        assert!(matches!(
            runtime.validate(&registration),
            Err(RuntimeError::RuntimeMismatch { .. })
        ));
    }

    #[test]
    fn rejects_empty_command() {
        let registration = registration(CLAUDE_CODE_RUNTIME, "");
        let runtime = runtime_for(CLAUDE_CODE_RUNTIME).unwrap();

        assert!(matches!(
            runtime.validate(&registration),
            Err(RuntimeError::EmptyCommand)
        ));
    }

    #[test]
    fn resolves_supported_runtimes() {
        assert!(runtime_for(CLAUDE_CODE_RUNTIME).is_ok());
        assert!(runtime_for(CODEX_RUNTIME).is_ok());
        assert!(runtime_for("gemini_cli").is_ok());
        assert!(runtime_for("opencode").is_ok());
        assert!(runtime_for("generic_cli").is_ok());
        assert!(runtime_for("unknown").is_err());
    }
}
