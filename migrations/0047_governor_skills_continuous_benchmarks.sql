-- Governor follow-up slice: Node-shaped skill documents (ingest/review/update
-- lifecycle), continuous engineering SBOM reports, and model benchmark runs.
-- Documents are JSONB like governance_decisions (0045) because the renderer
-- reads the Node shapes unchanged.
CREATE TABLE governor_skills (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    slug TEXT NOT NULL,
    trust_status TEXT NOT NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, slug)
);
CREATE INDEX idx_governor_skills_org_created
    ON governor_skills (organization_id, created_at DESC);
CREATE INDEX idx_governor_skills_org_trust
    ON governor_skills (organization_id, trust_status);

CREATE TABLE continuous_reports (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_continuous_reports_org_created
    ON continuous_reports (organization_id, created_at DESC);
CREATE INDEX idx_continuous_reports_org_project
    ON continuous_reports (organization_id, project_id);

CREATE TABLE benchmark_runs (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_benchmark_runs_org_created
    ON benchmark_runs (organization_id, created_at DESC);
