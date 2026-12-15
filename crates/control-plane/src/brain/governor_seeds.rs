//! Seed capability providers generated from Node `createDefaultCapabilities`
//! (`governor/skillsCatalog.ts`) at R7-governor time.

pub(crate) struct CapabilitySeedTool {
    pub name: &'static str,
    pub capability: &'static str,
    pub scope: &'static str,
    pub side_effects: &'static str,
    pub risk_level: &'static str,
    pub requires_approval: bool,
    pub allowed_by_policy: bool,
    pub description_safe: bool,
}

pub(crate) struct CapabilitySeed {
    pub id: &'static str,
    pub provider_name: &'static str,
    pub protocol: &'static str,
    pub priority: Option<&'static str>,
    pub version: Option<&'static str>,
    pub endpoint_url: Option<&'static str>,
    pub status: &'static str,
    pub description: Option<&'static str>,
    pub allowed_projects: &'static [&'static str],
    pub linked_skill_slugs: &'static [&'static str],
    pub tools: &'static [CapabilitySeedTool],
}

pub(crate) const CAPABILITY_SEEDS: &[CapabilitySeed] = &[
    CapabilitySeed {
        id: "cap-github-mcp", provider_name: "GitHub REST API", protocol: "rest_api",
        priority: Some("P0"), version: Some("2026.1"), endpoint_url: Some("https://api.github.com"),
        status: "unverified", description: Some("Repository metadata, Git trees, pull requests, branches, issues, and GitHub Actions CI workflows."),
        allowed_projects: &["*"], linked_skill_slugs: &["repository-forensics", "release-management", "devops-infrastructure"],
        tools: &[
            CapabilitySeedTool {
                name: "github.get_tree", capability: "Read repository file tree and contents", scope: "repository:read",
                side_effects: "read_only", risk_level: "low",
                requires_approval: false, allowed_by_policy: true, description_safe: true,
            },
            CapabilitySeedTool {
                name: "github.create_pull_request", capability: "Create Pull Request on verified delivery branch", scope: "repository:write",
                side_effects: "write_repo", risk_level: "medium",
                requires_approval: true, allowed_by_policy: true, description_safe: true,
            },
        ],
    },
    CapabilitySeed {
        id: "cap-huggingface-mcp", provider_name: "Hugging Face MCP & Inference Endpoints", protocol: "mcp_streamable_http",
        priority: Some("P0"), version: Some("1.0.0"), endpoint_url: Some("https://huggingface.co/mcp"),
        status: "unconfigured", description: Some("Official Hugging Face MCP for model discovery, Spaces, Jobs, and Inference Endpoint lifecycle (inspect, suspend, scale, logs)."),
        allowed_projects: &["*"], linked_skill_slugs: &["engineering-governance", "performance-engineering"],
        tools: &[
            CapabilitySeedTool {
                name: "hf.model_search", capability: "Discover models, datasets, and official model cards", scope: "hub:read",
                side_effects: "read_only", risk_level: "low",
                requires_approval: false, allowed_by_policy: true, description_safe: true,
            },
            CapabilitySeedTool {
                name: "hf.inference_endpoint_manage", capability: "Create, scale, or suspend remote vLLM/SGLang inference endpoints", scope: "inference:write",
                side_effects: "write_infra", risk_level: "high",
                requires_approval: true, allowed_by_policy: true, description_safe: true,
            },
        ],
    },
    CapabilitySeed {
        id: "cap-openhands-server", provider_name: "OpenHands Agent Server", protocol: "agent_server",
        priority: Some("P0"), version: Some("1.0.0"), endpoint_url: None,
        status: "unconfigured", description: Some("Sandboxed coding & DevOps agent execution server with session lifecycle, pause/resume, event streams, and git diffs."),
        allowed_projects: &["*"], linked_skill_slugs: &["backend-engineering", "frontend-engineering", "quality-assurance"],
        tools: &[
            CapabilitySeedTool {
                name: "openhands.dispatch_sandbox_run", capability: "Start isolated agent execution in sandboxed workspace", scope: "execution:sandbox",
                side_effects: "write_repo", risk_level: "medium",
                requires_approval: false, allowed_by_policy: true, description_safe: true,
            },
            CapabilitySeedTool {
                name: "openhands.git_diff", capability: "Inspect uncommitted changes produced by agent session", scope: "execution:read",
                side_effects: "read_only", risk_level: "low",
                requires_approval: false, allowed_by_policy: true, description_safe: true,
            },
        ],
    },
    CapabilitySeed {
        id: "cap-notion-mcp", provider_name: "Notion MCP", protocol: "mcp_streamable_http",
        priority: Some("P1"), version: Some("1.0.0"), endpoint_url: None,
        status: "unconfigured", description: Some("Knowledge base, technical ADRs, operational procedures, and engineering specification sync."),
        allowed_projects: &["*"], linked_skill_slugs: &["technical-documentation", "architecture-review"],
        tools: &[
            CapabilitySeedTool {
                name: "notion.search_docs", capability: "Search organization knowledge base and ADRs", scope: "knowledge:read",
                side_effects: "read_only", risk_level: "low",
                requires_approval: false, allowed_by_policy: true, description_safe: true,
            },
            CapabilitySeedTool {
                name: "notion.publish_adr", capability: "Publish approved engineering decision document", scope: "knowledge:write",
                side_effects: "external_network", risk_level: "medium",
                requires_approval: true, allowed_by_policy: true, description_safe: true,
            },
        ],
    },
    CapabilitySeed {
        id: "cap-postgres-tools", provider_name: "PostgreSQL Diagnostic Tools", protocol: "sql_readonly",
        priority: Some("P1"), version: Some("1.0.0"), endpoint_url: None,
        status: "unconfigured", description: Some("Read-only SQL schema inspection, explain plans, and diagnostic queries (write/DDL blocked by default policy)."),
        allowed_projects: &["*"], linked_skill_slugs: &["database-engineering", "performance-engineering"],
        tools: &[
            CapabilitySeedTool {
                name: "postgres.schema_inspect", capability: "Read table definitions, indexes, and constraints", scope: "database:read",
                side_effects: "read_only", risk_level: "low",
                requires_approval: false, allowed_by_policy: true, description_safe: true,
            },
            CapabilitySeedTool {
                name: "postgres.execute_ddl", capability: "Destructive or schema-mutating SQL statement", scope: "database:admin",
                side_effects: "destructive", risk_level: "critical",
                requires_approval: true, allowed_by_policy: false, description_safe: true,
            },
        ],
    },
    CapabilitySeed {
        id: "cap-docker-infra", provider_name: "Docker / Infrastructure Adapter", protocol: "infra_adapter",
        priority: Some("P1"), version: Some("1.0.0"), endpoint_url: None,
        status: "unconfigured", description: Some("Policy-allowlisted container runtime inspection, log retrieval, and controlled deployment triggers."),
        allowed_projects: &["*"], linked_skill_slugs: &["devops-infrastructure", "incident-response"],
        tools: &[
            CapabilitySeedTool {
                name: "docker.inspect_runtime", capability: "Inspect container health, image digests, and recent logs", scope: "infra:read",
                side_effects: "read_only", risk_level: "low",
                requires_approval: false, allowed_by_policy: true, description_safe: true,
            },
            CapabilitySeedTool {
                name: "docker.restart_or_prune", capability: "Restart production service or prune container state", scope: "infra:destructive",
                side_effects: "destructive", risk_level: "critical",
                requires_approval: true, allowed_by_policy: true, description_safe: true,
            },
        ],
    },
];
