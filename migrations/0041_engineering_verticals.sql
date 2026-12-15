-- Engineering verticals registry (R6): the 12 core verticals plus custom ones,
-- seeded per organization from the Node defaults. Ids stay text (`v01-architecture`)
-- because plan steps and classification reference them by slug everywhere.
CREATE TABLE engineering_verticals (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    mission TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
    is_core BOOLEAN NOT NULL DEFAULT false,
    can_block_high_risk BOOLEAN NOT NULL DEFAULT false,
    capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
    operating_instructions TEXT NOT NULL DEFAULT '',
    authorized_tools TEXT[] NOT NULL DEFAULT '{}',
    accessible_repository_ids TEXT[] NOT NULL DEFAULT '{}',
    configured_model_route_ids TEXT[] NOT NULL DEFAULT '{}',
    assigned_skill_slugs TEXT[] NOT NULL DEFAULT '{}',
    assigned_mcp_server_ids TEXT[] NOT NULL DEFAULT '{}',
    assigned_plugin_ids TEXT[] NOT NULL DEFAULT '{}',
    max_concurrent_runs INTEGER NOT NULL DEFAULT 2,
    max_cost_per_run_usd DOUBLE PRECISION NOT NULL DEFAULT 5,
    require_review_on_diff BOOLEAN NOT NULL DEFAULT true,
    allow_production_mutation BOOLEAN NOT NULL DEFAULT false,
    completion_criteria TEXT[] NOT NULL DEFAULT '{}',
    escalation_rules TEXT[] NOT NULL DEFAULT '{}',
    routing_keywords TEXT[] NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_engineering_verticals_org_code
    ON engineering_verticals (organization_id, code);
