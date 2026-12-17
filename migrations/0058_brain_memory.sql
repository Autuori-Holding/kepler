-- Hindsight-inspired Brain memory layers on the canonical scoped store.
-- Additive only: new columns are defaulted or nullable, and new tables/indexes
-- leave existing scoped entries untouched. Built-in PostgreSQL full-text search
-- only: no extension, no pgvector.
ALTER TABLE scoped_brain_entries
    ADD COLUMN IF NOT EXISTS fact_type TEXT NOT NULL DEFAULT 'world'
        CHECK (fact_type IN ('world', 'experience'));
ALTER TABLE scoped_brain_entries
    ADD COLUMN IF NOT EXISTS content_hash TEXT;
ALTER TABLE scoped_brain_entries
    ADD COLUMN IF NOT EXISTS search_tsv tsvector
    GENERATED ALWAYS AS (
        to_tsvector(
            'english',
            coalesce(title, '') || ' ' || coalesce(content, '') || ' ' ||
            coalesce(memory_type, '') || ' ' || coalesce(vertical, '')
        )
    ) STORED;

CREATE INDEX IF NOT EXISTS idx_scoped_brain_entries_search_tsv
    ON scoped_brain_entries USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS idx_scoped_brain_entries_fact_type
    ON scoped_brain_entries (organization_id, fact_type);
CREATE UNIQUE INDEX IF NOT EXISTS idx_scoped_brain_entries_content_hash_active
    ON scoped_brain_entries (
        organization_id, scope, owner_user_id, team_id, project_id, agent_id, content_hash
    ) NULLS NOT DISTINCT
    WHERE content_hash IS NOT NULL AND status <> 'archived';

-- Consolidated observations: deterministic retain output. One active row per
-- (scope target, observation key); contradictions are preserved in history.
CREATE TABLE IF NOT EXISTS brain_observations (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('owner', 'team', 'project', 'agent', 'organization')),
    owner_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    team_id UUID REFERENCES project_teams(id) ON DELETE CASCADE,
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    agent_id UUID REFERENCES agent_registrations(id) ON DELETE CASCADE,
    observation_key TEXT NOT NULL,
    statement TEXT NOT NULL,
    fact_type TEXT NOT NULL DEFAULT 'world' CHECK (fact_type IN ('world', 'experience')),
    proof_count INTEGER NOT NULL DEFAULT 1 CHECK (proof_count > 0),
    source_entry_ids UUID[] NOT NULL DEFAULT '{}',
    source_entry_versions INTEGER[] NOT NULL DEFAULT '{}',
    stale BOOLEAN NOT NULL DEFAULT false,
    history JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    search_tsv tsvector GENERATED ALWAYS AS (
        to_tsvector('english', coalesce(observation_key, '') || ' ' || coalesce(statement, ''))
    ) STORED,
    CONSTRAINT brain_observations_exact_scope CHECK (
        (scope = 'owner' AND owner_user_id IS NOT NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NULL)
        OR (scope = 'team' AND owner_user_id IS NULL AND team_id IS NOT NULL AND project_id IS NULL AND agent_id IS NULL)
        OR (scope = 'project' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NOT NULL AND agent_id IS NULL)
        OR (scope = 'agent' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NOT NULL)
        OR (scope = 'organization' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_brain_observations_active_key
    ON brain_observations (
        organization_id, scope, owner_user_id, team_id, project_id, agent_id, observation_key
    ) NULLS NOT DISTINCT
    WHERE NOT stale;
CREATE INDEX IF NOT EXISTS idx_brain_observations_search_tsv
    ON brain_observations USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS idx_brain_observations_org_updated
    ON brain_observations (organization_id, updated_at DESC);

-- Mental models: named, versioned summaries derived from the scope's observations
-- and memories. Freshness compares the memory watermark with last_memory_seen_at.
CREATE TABLE IF NOT EXISTS brain_mental_models (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('owner', 'team', 'project', 'agent', 'organization')),
    owner_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    team_id UUID REFERENCES project_teams(id) ON DELETE CASCADE,
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    agent_id UUID REFERENCES agent_registrations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    source_query TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    structured JSONB NOT NULL DEFAULT '{}'::jsonb,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stale', 'archived')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    source_observation_ids UUID[] NOT NULL DEFAULT '{}',
    last_refreshed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_memory_seen_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    search_tsv tsvector GENERATED ALWAYS AS (
        to_tsvector(
            'english',
            coalesce(name, '') || ' ' || coalesce(content, '') || ' ' || coalesce(source_query, '')
        )
    ) STORED,
    CONSTRAINT brain_mental_models_exact_scope CHECK (
        (scope = 'owner' AND owner_user_id IS NOT NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NULL)
        OR (scope = 'team' AND owner_user_id IS NULL AND team_id IS NOT NULL AND project_id IS NULL AND agent_id IS NULL)
        OR (scope = 'project' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NOT NULL AND agent_id IS NULL)
        OR (scope = 'agent' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NOT NULL)
        OR (scope = 'organization' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_brain_mental_models_search_tsv
    ON brain_mental_models USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS idx_brain_mental_models_scope
    ON brain_mental_models (organization_id, scope, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS brain_mental_model_versions (
    model_id UUID NOT NULL REFERENCES brain_mental_models(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    content TEXT NOT NULL,
    structured JSONB NOT NULL DEFAULT '{}'::jsonb,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL CHECK (status IN ('active', 'stale', 'archived')),
    source_observation_ids UUID[] NOT NULL DEFAULT '{}',
    last_refreshed_at TIMESTAMPTZ NOT NULL,
    last_memory_seen_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (model_id, version)
);

CREATE INDEX IF NOT EXISTS idx_brain_mental_model_versions_model
    ON brain_mental_model_versions (model_id, version DESC);
