-- Hub phase D: read-only production view records. Checks are written by routines/automations;
-- releases are the last deployed version for the project. The view is always read-only.
CREATE TABLE IF NOT EXISTS production_checks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    service_name TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('up', 'down', 'unknown')),
    source TEXT NOT NULL DEFAULT 'manual',
    checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, service_name)
);

CREATE TABLE IF NOT EXISTS project_releases (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version TEXT NOT NULL,
    commit_sha TEXT,
    deployed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    source TEXT NOT NULL DEFAULT 'release'
);

CREATE INDEX IF NOT EXISTS idx_production_checks_project ON production_checks (organization_id, project_id);
CREATE INDEX IF NOT EXISTS idx_project_releases_project ON project_releases (organization_id, project_id, deployed_at DESC);
