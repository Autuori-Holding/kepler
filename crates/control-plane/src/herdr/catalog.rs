//! The Herdr CLI catalog (slice A1): the 24 coding CLIs Herdr can drive,
//! transcribed from Node's `HERDR_CLI_DEFINITIONS` in
//! `desktop/src/server/integrations/herdr.ts`. Transport is socket-only in
//! Rust: no CLI binary is executed to build this catalog. `binaryInstalledLocally`
//! is a PATH existence check (see `super::binary_installed_in`) and
//! `localVersion` is never probed, so it is omitted from the wire shape.

use serde::Serialize;
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy)]
pub struct CliDefinition {
    pub id: &'static str,
    pub name: &'static str,
    pub binary: &'static str,
    pub support_tier: &'static str,
    pub supports_session_resume: bool,
    pub recommended_vertical_ids: &'static [&'static str],
    pub default_capabilities: &'static [&'static str],
    pub notes: &'static str,
    pub models: &'static [&'static str],
    pub models_open: bool,
    /// Reasoning efforts this CLI accepts, empty when it keeps its own default.
    pub efforts: &'static [&'static str],
    pub model_flag: Option<(&'static str, &'static str)>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct ModelFlagRecord {
    pub flag: String,
    pub style: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct HerdrCliProfile {
    pub id: String,
    pub name: String,
    pub binary: String,
    #[serde(rename = "supportTier")]
    pub support_tier: String,
    #[serde(rename = "supportsSessionResume")]
    pub supports_session_resume: bool,
    #[serde(rename = "recommendedVerticalIds")]
    pub recommended_vertical_ids: Vec<String>,
    #[serde(rename = "defaultCapabilities")]
    pub default_capabilities: Vec<String>,
    pub notes: String,
    #[serde(rename = "binaryInstalledLocally")]
    pub binary_installed_locally: bool,
    pub models: Vec<String>,
    pub efforts: Vec<String>,
    #[serde(rename = "modelsOpen", skip_serializing_if = "Option::is_none")]
    pub models_open: Option<bool>,
    #[serde(rename = "modelFlag", skip_serializing_if = "Option::is_none")]
    pub model_flag: Option<ModelFlagRecord>,
}

impl From<(&CliDefinition, bool)> for HerdrCliProfile {
    fn from((definition, binary_installed_locally): (&CliDefinition, bool)) -> Self {
        HerdrCliProfile {
            id: definition.id.to_string(),
            name: definition.name.to_string(),
            binary: definition.binary.to_string(),
            support_tier: definition.support_tier.to_string(),
            supports_session_resume: definition.supports_session_resume,
            recommended_vertical_ids: definition
                .recommended_vertical_ids
                .iter()
                .map(|id| id.to_string())
                .collect(),
            default_capabilities: definition
                .default_capabilities
                .iter()
                .map(|capability| capability.to_string())
                .collect(),
            notes: definition.notes.to_string(),
            binary_installed_locally,
            models: definition
                .models
                .iter()
                .map(|model| model.to_string())
                .collect(),
            efforts: definition
                .efforts
                .iter()
                .map(|effort| effort.to_string())
                .collect(),
            models_open: definition.models_open.then_some(true),
            model_flag: definition.model_flag.map(|(flag, style)| ModelFlagRecord {
                flag: flag.to_string(),
                style: style.to_string(),
            }),
        }
    }
}

pub const CLI_DEFINITIONS: &[CliDefinition] = &[
    CliDefinition {
        id: "claude-code",
        name: "Claude Code",
        binary: "claude",
        support_tier: "full_session_resume",
        supports_session_resume: true,
        recommended_vertical_ids: &["v02-backend", "v01-architecture", "v06-database"],
        default_capabilities: &[
            "full_session_resume",
            "multi_file_edit",
            "mcp_tools",
            "diff_verification",
        ],
        notes: "Full Herdr integration with session ID tracking, --mcp-config injection, and post-restart resume.",
        models: &["sonnet", "opus", "haiku"],
        models_open: false,
        efforts: &["low", "medium", "high", "xhigh", "max"],
        model_flag: Some(("--model", "space")),
    },
    CliDefinition {
        id: "codex-cli",
        name: "Codex CLI",
        binary: "codex",
        support_tier: "full_session_resume",
        supports_session_resume: true,
        recommended_vertical_ids: &["v03-frontend", "v07-qa", "v02-backend"],
        default_capabilities: &[
            "full_session_resume",
            "sandbox_exec",
            "mcp_tools",
            "patch_generation",
        ],
        notes: "Full Herdr integration with session resume, sandboxed execution, and MCP server injection.",
        models: &["gpt-5-codex", "gpt-5", "o3"],
        models_open: false,
        efforts: &["minimal", "low", "medium", "high", "xhigh"],
        model_flag: Some(("-m", "space")),
    },
    CliDefinition {
        id: "opencode",
        name: "OpenCode",
        binary: "opencode",
        support_tier: "full_session_resume",
        supports_session_resume: true,
        recommended_vertical_ids: &["v04-security", "v09-code-review", "v02-backend"],
        default_capabilities: &[
            "full_session_resume",
            "multi_provider_llm",
            "mcp_tools",
            "security_review",
        ],
        notes: "Full Herdr integration; strong fit for independent security & code review panes.",
        models: &[],
        models_open: true,
        efforts: &[],
        model_flag: Some(("-m", "space")),
    },
    CliDefinition {
        id: "gemini-cli",
        name: "Gemini CLI",
        binary: "gemini",
        support_tier: "full_session_resume",
        supports_session_resume: true,
        recommended_vertical_ids: &["v01-architecture", "v11-documentation", "v08-ai-agents"],
        default_capabilities: &["full_session_resume", "long_context_analysis", "mcp_tools"],
        notes: "Full Herdr integration with large-context architecture and documentation workflows.",
        models: &["gemini-3-pro", "gemini-3-flash"],
        models_open: false,
        efforts: &[],
        model_flag: Some(("-m", "space")),
    },
    CliDefinition {
        id: "cursor-agent",
        name: "Cursor Agent CLI",
        binary: "cursor-agent",
        support_tier: "full_session_resume",
        supports_session_resume: true,
        recommended_vertical_ids: &["v03-frontend", "v10-product-ux"],
        default_capabilities: &["full_session_resume", "ui_refactoring"],
        notes: "Full Herdr integration with session tracking.",
        models: &[],
        models_open: true,
        efforts: &[],
        model_flag: Some(("--model", "space")),
    },
    CliDefinition {
        id: "amp",
        name: "Amp CLI",
        binary: "amp",
        support_tier: "full_session_resume",
        supports_session_resume: true,
        recommended_vertical_ids: &["v02-backend", "v07-qa"],
        default_capabilities: &["full_session_resume", "code_synthesis"],
        notes: "Full Herdr integration with thread/session resume.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: Some(("-m", "space")),
    },
    CliDefinition {
        id: "github-copilot-cli",
        name: "GitHub Copilot CLI",
        binary: "copilot",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v05-devops", "v12-release"],
        default_capabilities: &["terminal_state_detection", "gh_workflow_assist"],
        notes: "Tracked via terminal state detection only (no native Herdr session resume).",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "kimi-code-cli",
        name: "Kimi Code CLI",
        binary: "kimi",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v02-backend", "v08-ai-agents"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal activity state; session resume not supported.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: Some(("-m", "space")),
    },
    CliDefinition {
        id: "qwen-code",
        name: "Qwen Code",
        binary: "qwen",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v02-backend", "v07-qa"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: Some(("-m", "space")),
    },
    CliDefinition {
        id: "hermes-agent",
        name: "Hermes Agent",
        binary: "hermes",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v08-ai-agents", "v05-devops"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "grok-cli",
        name: "Grok CLI",
        binary: "grok",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v01-architecture"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "droid",
        name: "Droid CLI",
        binary: "droid",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v05-devops", "v02-backend"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "kilo-code-cli",
        name: "Kilo Code CLI",
        binary: "kilocode",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v03-frontend", "v09-code-review"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "pi",
        name: "Pi",
        binary: "pi",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v02-backend"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: Some(("-m", "space")),
    },
    CliDefinition {
        id: "devin",
        name: "Devin",
        binary: "devin",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v03-frontend"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "agy",
        name: "Antigravity CLI",
        binary: "agy",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v01-architecture", "v08-ai-agents"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Google Antigravity CLI, detected via Herdr terminal state.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: Some(("--model", "space")),
    },
    CliDefinition {
        id: "cline",
        name: "Cline",
        binary: "cline",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v02-backend"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "omp",
        name: "Oh My Posh Agent",
        binary: "omp",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v05-devops"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "mastracode",
        name: "Mastra Code",
        binary: "mastracode",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v02-backend"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "kiro",
        name: "Kiro",
        binary: "kiro",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v01-architecture"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "qodercli",
        name: "Qoder CLI",
        binary: "qodercli",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v03-frontend"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "letta",
        name: "Letta",
        binary: "letta",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v08-ai-agents"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "maki",
        name: "Maki",
        binary: "maki",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v07-qa"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
    CliDefinition {
        id: "muse",
        name: "Muse",
        binary: "muse",
        support_tier: "terminal_state_only",
        supports_session_resume: false,
        recommended_vertical_ids: &["v10-product-ux"],
        default_capabilities: &["terminal_state_detection"],
        notes: "Detected via Herdr terminal state only.",
        models: &[],
        models_open: false,
        efforts: &[],
        model_flag: None,
    },
];

pub fn find_cli(cli_id: &str) -> Option<&'static CliDefinition> {
    CLI_DEFINITIONS
        .iter()
        .find(|definition| definition.id == cli_id)
}

/// The `agent_registrations.runtime` value for a catalog CLI. The table's
/// check constraint admits a fixed set, so CLIs without a native runtime row
/// register as `generic_cli` and keep their binary in `command`.
pub fn runtime_for_cli(cli_id: &str) -> &'static str {
    match cli_id {
        "claude-code" => "claude_code",
        "codex-cli" => "codex",
        "gemini-cli" => "gemini_cli",
        "opencode" => "opencode",
        "cursor-agent" => "cursor",
        "agy" => "antigravity",
        "qwen-code" => "qwen_code",
        _ => "generic_cli",
    }
}

pub fn build_catalog<F: Fn(&str) -> bool>(binary_installed: F) -> Vec<HerdrCliProfile> {
    CLI_DEFINITIONS
        .iter()
        .map(|definition| HerdrCliProfile::from((definition, binary_installed(definition.binary))))
        .collect()
}
