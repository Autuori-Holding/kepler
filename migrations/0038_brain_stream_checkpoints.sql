-- Brain stream storage (R5.3): time-travel checkpoints, conversation meta (title/pin/archive)
-- and diff-hunk accept/reject state for the stream thread. Turns themselves stay in
-- orchestrator_turns/orchestrator_events, the store the chat API writes.
CREATE TABLE brain_checkpoints (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    turn_id TEXT,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    repository_id UUID REFERENCES repositories(id) ON DELETE SET NULL,
    label TEXT NOT NULL,
    files JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_brain_checkpoints_session
    ON brain_checkpoints (organization_id, session_id, created_at DESC);
CREATE INDEX idx_brain_checkpoints_project
    ON brain_checkpoints (organization_id, project_id, created_at DESC);

CREATE TABLE brain_conversations (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    title TEXT,
    pinned BOOLEAN NOT NULL DEFAULT false,
    archived BOOLEAN NOT NULL DEFAULT false,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, session_id)
);

CREATE TABLE brain_hunk_statuses (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL DEFAULT '',
    artifact_id TEXT,
    hunk_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
    checkpoint_id TEXT REFERENCES brain_checkpoints(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, session_id, turn_id, hunk_id)
);
