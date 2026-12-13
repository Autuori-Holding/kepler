-- Scoped Brain entries are deliberately separate from the legacy project decisions/lessons
-- and organization_brain_entries tables. A row belongs to exactly one scope, never to several.
-- Promotion creates a new row and points back to its source; it does not move or expose the source.
CREATE TABLE IF NOT EXISTS scoped_brain_entries (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('owner', 'team', 'project', 'agent')),
    owner_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    team_id UUID REFERENCES project_teams(id) ON DELETE CASCADE,
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    agent_id UUID REFERENCES agent_registrations(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('policy', 'standard', 'decision', 'lesson', 'context', 'runbook', 'memory', 'preference', 'pattern')),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    source_entry_id UUID REFERENCES scoped_brain_entries(id) ON DELETE SET NULL,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    updated_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT scoped_brain_entries_exact_scope CHECK (
        (scope = 'owner' AND owner_user_id IS NOT NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NULL)
        OR
        (scope = 'team' AND owner_user_id IS NULL AND team_id IS NOT NULL AND project_id IS NULL AND agent_id IS NULL)
        OR
        (scope = 'project' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NOT NULL AND agent_id IS NULL)
        OR
        (scope = 'agent' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NOT NULL)
    )
);

CREATE TABLE IF NOT EXISTS scoped_brain_entry_versions (
    entry_id UUID NOT NULL REFERENCES scoped_brain_entries(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'archived')),
    source_entry_id UUID REFERENCES scoped_brain_entries(id) ON DELETE SET NULL,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (entry_id, version)
);

CREATE INDEX IF NOT EXISTS idx_scoped_brain_entries_owner
    ON scoped_brain_entries (organization_id, owner_user_id, updated_at DESC)
    WHERE scope = 'owner';

CREATE INDEX IF NOT EXISTS idx_scoped_brain_entries_team
    ON scoped_brain_entries (organization_id, team_id, status, updated_at DESC)
    WHERE scope = 'team';

CREATE INDEX IF NOT EXISTS idx_scoped_brain_entries_project
    ON scoped_brain_entries (organization_id, project_id, status, updated_at DESC)
    WHERE scope = 'project';

CREATE INDEX IF NOT EXISTS idx_scoped_brain_entries_agent
    ON scoped_brain_entries (organization_id, agent_id, status, updated_at DESC)
    WHERE scope = 'agent';

CREATE INDEX IF NOT EXISTS idx_scoped_brain_entries_source
    ON scoped_brain_entries (source_entry_id)
    WHERE source_entry_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_scoped_brain_entry_versions_entry
    ON scoped_brain_entry_versions (entry_id, version DESC);
