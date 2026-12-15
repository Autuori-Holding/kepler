-- Governor slice (R7): governance decisions (document JSONB like the Node shapes the
-- renderer reads) and the capability registry seeded from Node's defaults.
CREATE TABLE governance_decisions (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_governance_decisions_org_created
    ON governance_decisions (organization_id, created_at DESC);
CREATE INDEX idx_governance_decisions_org_status
    ON governance_decisions (organization_id, status);

CREATE TABLE capability_providers (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    provider_name TEXT NOT NULL,
    protocol TEXT NOT NULL,
    priority TEXT,
    version TEXT,
    endpoint_url TEXT,
    status TEXT NOT NULL,
    description TEXT,
    allowed_projects TEXT[] NOT NULL DEFAULT '{}',
    linked_skill_slugs TEXT[] NOT NULL DEFAULT '{}',
    tools JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
