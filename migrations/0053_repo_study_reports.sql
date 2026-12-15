-- Repository study reports (R7): deterministic codebase studies and their ingested
-- insights, kept as document rows capped at the newest 10 per organization (Node parity).
CREATE TABLE repo_study_reports (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    repository_id UUID REFERENCES repositories(id) ON DELETE SET NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_repo_study_reports_org_created
    ON repo_study_reports (organization_id, created_at DESC);
