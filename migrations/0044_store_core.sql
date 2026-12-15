-- IDE Store core (R7a): installed MCP servers, installed plugins and JSON
-- lifecycle hooks, organization-scoped exactly as the Node store kept them.
-- Ids stay text with the Node prefixes (`mcp-...`, `plg-...`, `hook-...`); seeds
-- keep their fixed Node ids (`mcp-chrome-devtools-mcp`, `plg-{slug}`,
-- `hook-swarm-audit`). `seq` preserves insertion order: lists read newest
-- first, which reproduces Node's unshift-to-front array order. Sealed vault
-- credentials live in `sealed_secret` (AES-256-GCM, `autcir-enc:v1:` format),
-- never in plaintext columns.
CREATE TABLE store_mcp_servers (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    seq BIGSERIAL NOT NULL UNIQUE,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    transport TEXT NOT NULL CHECK (transport IN ('http', 'stdio')),
    endpoint_url TEXT,
    command TEXT,
    category TEXT NOT NULL DEFAULT 'code'
        CHECK (category IN ('code', 'data', 'browser', 'ops', 'docs', 'memory')),
    tools TEXT[] NOT NULL DEFAULT '{}',
    enabled BOOLEAN NOT NULL DEFAULT true,
    status TEXT NOT NULL DEFAULT 'installed'
        CHECK (status IN ('installed', 'connected', 'error')),
    source TEXT NOT NULL DEFAULT 'custom'
        CHECK (source IN ('curated', 'registry', 'custom')),
    secret_env_var TEXT,
    mcp_app_spec TEXT,
    last_tested_at TIMESTAMPTZ,
    last_error TEXT,
    sealed_secret TEXT,
    installed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, slug)
);
CREATE INDEX idx_store_mcp_servers_org_seq
    ON store_mcp_servers (organization_id, seq DESC);

CREATE TABLE store_plugins (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    seq BIGSERIAL NOT NULL UNIQUE,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    publisher TEXT NOT NULL DEFAULT 'community',
    version TEXT NOT NULL DEFAULT '1.0.0',
    description TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'language' CHECK (category IN (
        'language', 'lint', 'testing', 'git', 'security', 'database', 'api',
        'devops', 'orchestration', 'cloud', 'design', 'ai', 'docs')),
    ecosystem TEXT,
    built_in BOOLEAN,
    setup_required BOOLEAN,
    companion_mcp_slug TEXT,
    secret_env_var TEXT,
    setup_hint TEXT,
    docs_url TEXT,
    endpoint_url TEXT,
    capabilities TEXT[] NOT NULL DEFAULT '{}',
    enabled BOOLEAN NOT NULL DEFAULT true,
    source TEXT NOT NULL DEFAULT 'custom' CHECK (source IN (
        'curated', 'open_vsx', 'custom', 'antigravity', 'anthropic', 'openai',
        'google', 'mcp_market')),
    sealed_secret TEXT,
    installed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, slug)
);
CREATE INDEX idx_store_plugins_org_seq
    ON store_plugins (organization_id, seq DESC);

CREATE TABLE store_hooks (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    seq BIGSERIAL NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    event TEXT NOT NULL DEFAULT 'post_tool_use' CHECK (event IN (
        'pre_tool_use', 'post_tool_use', 'on_swarm_complete', 'on_browser_verify')),
    matcher TEXT NOT NULL DEFAULT '*',
    action_type TEXT NOT NULL DEFAULT 'append_audit' CHECK (action_type IN (
        'append_audit', 'inject_note', 'webhook_post')),
    target_url TEXT,
    note TEXT,
    enabled BOOLEAN NOT NULL DEFAULT true,
    last_triggered_at TIMESTAMPTZ,
    trigger_count BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_store_hooks_org_seq
    ON store_hooks (organization_id, seq DESC);
