-- Human memory on the canonical scoped store (R5.2): the organization scope joins the
-- exact-one-scope rule, and memory-keeping columns arrive (Node MemoryEntry fields).
-- Existing native scoped rows keep working untouched: new columns are nullable or
-- defaulted, and approved_decision starts false everywhere.
ALTER TABLE scoped_brain_entries ADD COLUMN repository_id UUID REFERENCES repositories(id) ON DELETE SET NULL;
ALTER TABLE scoped_brain_entries ADD COLUMN vertical TEXT;
ALTER TABLE scoped_brain_entries ADD COLUMN memory_type TEXT
    CHECK (memory_type IN (
        'organization', 'project', 'repository', 'architecture',
        'architecture_decision', 'engineering_decision', 'best_practice',
        'lesson_learned', 'coding_convention', 'security_guardrail',
        'technical_debt', 'agent', 'run_history', 'operational_knowledge',
        'user_preference', 'incident_postmortem', 'runbook_note', 'project_fact'
    ));
ALTER TABLE scoped_brain_entries ADD COLUMN source TEXT NOT NULL DEFAULT '';
ALTER TABLE scoped_brain_entries ADD COLUMN author_name TEXT NOT NULL DEFAULT '';
ALTER TABLE scoped_brain_entries ADD COLUMN confidence DOUBLE PRECISION NOT NULL DEFAULT 0.9
    CHECK (confidence >= 0 AND confidence <= 1);
ALTER TABLE scoped_brain_entries ADD COLUMN evidence_refs TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE scoped_brain_entries ADD COLUMN supersedes_id UUID REFERENCES scoped_brain_entries(id) ON DELETE SET NULL;
ALTER TABLE scoped_brain_entries ADD COLUMN superseded_by_id UUID REFERENCES scoped_brain_entries(id) ON DELETE SET NULL;
ALTER TABLE scoped_brain_entries ADD COLUMN invalidation_reason TEXT;
ALTER TABLE scoped_brain_entries ADD COLUMN approved_decision BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE scoped_brain_entries ADD COLUMN legacy_id TEXT;
ALTER TABLE scoped_brain_entries ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE scoped_brain_entries ALTER COLUMN updated_by DROP NOT NULL;

ALTER TABLE scoped_brain_entries DROP CONSTRAINT scoped_brain_entries_scope_check;
ALTER TABLE scoped_brain_entries ADD CONSTRAINT scoped_brain_entries_scope_check
    CHECK (scope IN ('owner', 'team', 'project', 'agent', 'organization'));

ALTER TABLE scoped_brain_entries DROP CONSTRAINT scoped_brain_entries_exact_scope;
ALTER TABLE scoped_brain_entries ADD CONSTRAINT scoped_brain_entries_exact_scope CHECK (
    (scope = 'owner' AND owner_user_id IS NOT NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NULL)
    OR (scope = 'team' AND owner_user_id IS NULL AND team_id IS NOT NULL AND project_id IS NULL AND agent_id IS NULL)
    OR (scope = 'project' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NOT NULL AND agent_id IS NULL)
    OR (scope = 'agent' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NOT NULL)
    OR (scope = 'organization' AND owner_user_id IS NULL AND team_id IS NULL AND project_id IS NULL AND agent_id IS NULL AND repository_id IS NULL)
);

CREATE UNIQUE INDEX idx_scoped_brain_entries_legacy
    ON scoped_brain_entries (legacy_id) WHERE legacy_id IS NOT NULL;
CREATE INDEX idx_scoped_brain_entries_org_status_created
    ON scoped_brain_entries (organization_id, status, created_at DESC);
CREATE INDEX idx_scoped_brain_entries_org_vertical
    ON scoped_brain_entries (organization_id, vertical) WHERE vertical IS NOT NULL;
CREATE INDEX idx_scoped_brain_entries_repo
    ON scoped_brain_entries (repository_id) WHERE repository_id IS NOT NULL;
