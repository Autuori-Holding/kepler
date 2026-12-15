-- Integrations registry (R7): the fixed provider catalog (EROS, GitHub, OpenHands,
-- Herdr, MCP, adapters, Slack, monitoring) with per-organization configuration state.
-- Secrets are sealed with the store-core vault (AAD integration:{id}).
CREATE TABLE integrations (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    seq BIGSERIAL NOT NULL UNIQUE,
    name TEXT NOT NULL,
    tier TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'unconfigured',
    endpoint_url TEXT,
    sealed_secret TEXT,
    discovered_tools JSONB,
    last_checked_at TIMESTAMPTZ,
    last_latency_ms BIGINT,
    last_error TEXT,
    rate_limit_remaining BIGINT,
    capabilities TEXT[] NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_integrations_org_seq ON integrations (organization_id, seq ASC);
