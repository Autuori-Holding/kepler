-- Tool outputs (context mode): full bounded stdout/stderr and review output, searchable from the
-- control plane instead of being copied into prompts, evidence and events. Additive only.

CREATE TABLE IF NOT EXISTS tool_outputs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    handle TEXT NOT NULL UNIQUE,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    run_id UUID REFERENCES runs(id) ON DELETE CASCADE,
    task_id UUID REFERENCES tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('worker', 'verify', 'review', 'other')),
    label TEXT NOT NULL DEFAULT '',
    bytes BIGINT NOT NULL CHECK (bytes >= 0),
    total_bytes BIGINT NOT NULL CHECK (total_bytes >= 0),
    sha256 TEXT NOT NULL,
    content TEXT NOT NULL,
    truncated BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    accessed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    search_vector tsvector GENERATED ALWAYS AS (
        to_tsvector('simple', coalesce(label, '') || ' ' || content)
    ) STORED
);

CREATE INDEX IF NOT EXISTS idx_tool_outputs_org_created
    ON tool_outputs (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tool_outputs_org_project_run
    ON tool_outputs (organization_id, project_id, run_id);
CREATE INDEX IF NOT EXISTS idx_tool_outputs_run ON tool_outputs (run_id);
CREATE INDEX IF NOT EXISTS idx_tool_outputs_task ON tool_outputs (task_id);
CREATE INDEX IF NOT EXISTS idx_tool_outputs_search ON tool_outputs USING GIN (search_vector);
