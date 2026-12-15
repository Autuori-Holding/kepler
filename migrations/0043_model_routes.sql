-- Model routes registry (R6/R7): the organization-scoped catalog of model
-- routes Node kept in its store (`mrt-…` ids, seeded per organization from
-- `createDefaultModelRoleRoutes`). Ids stay text because `fallback_route_id`
-- references routes by id and the renderer treats them as opaque.
-- `seq` preserves insertion order, which Node's array order (and therefore
-- the stable tie-breaking in route selection) relied on.
CREATE TABLE model_routes (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    seq BIGSERIAL NOT NULL UNIQUE,
    name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN (
        'openhands', 'eros', 'mcp', 'openai_compatible', 'anthropic_compatible',
        'gemini_compatible', 'gemini', 'anthropic', 'local')),
    model_id TEXT NOT NULL,
    role TEXT,
    endpoint_url TEXT,
    fallback_route_id TEXT,
    tool_call_parser TEXT,
    safety_profile JSONB,
    vertical_ids TEXT[] NOT NULL DEFAULT '{}',
    task_types TEXT[] NOT NULL DEFAULT '{}',
    complexity TEXT NOT NULL DEFAULT 'any' CHECK (complexity IN ('low', 'medium', 'high', 'any')),
    cost_tier TEXT NOT NULL DEFAULT 'medium' CHECK (cost_tier IN ('low', 'medium', 'high')),
    latency_tier TEXT NOT NULL DEFAULT 'balanced' CHECK (latency_tier IN ('fast', 'balanced', 'deep')),
    context_window_tokens BIGINT NOT NULL DEFAULT 128000,
    supports_tools BOOLEAN NOT NULL DEFAULT true,
    enabled BOOLEAN NOT NULL DEFAULT true,
    priority INTEGER NOT NULL DEFAULT 10,
    configured BOOLEAN NOT NULL DEFAULT false,
    total_requests BIGINT NOT NULL DEFAULT 0,
    total_tokens BIGINT NOT NULL DEFAULT 0,
    total_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_model_routes_org_seq
    ON model_routes (organization_id, seq);
