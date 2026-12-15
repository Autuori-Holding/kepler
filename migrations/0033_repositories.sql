-- Repositories attached to projects (R3b), mirroring the Node store's Repository rows:
-- GitHub-synced remotes and local clones, with their last snapshot and index state.
CREATE TABLE repositories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('github', 'local')),
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    full_name TEXT NOT NULL,
    default_branch TEXT NOT NULL DEFAULT 'main',
    visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'private')),
    url TEXT NOT NULL,
    local_path TEXT,
    sync_status TEXT NOT NULL DEFAULT 'idle'
        CHECK (sync_status IN ('idle', 'syncing', 'synced', 'error')),
    last_synced_at TIMESTAMPTZ,
    last_sync_error TEXT,
    rate_limit_remaining INTEGER,
    index_status TEXT,
    last_indexed_at TIMESTAMPTZ,
    indexed_commit_sha TEXT,
    snapshot JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX idx_repositories_org_full_name
    ON repositories (organization_id, lower(full_name));

CREATE INDEX idx_repositories_project ON repositories (project_id);
