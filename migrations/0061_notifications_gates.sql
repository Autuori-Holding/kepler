-- Typed attention notifications and durable worker questions. Additive only:
-- existing notification rows receive kind `info` and keep all old columns; new
-- columns are nullable or have safe defaults. Worker questions are a separate
-- durable request stream and do not replace governance or workflow gates.

ALTER TABLE notifications
    ADD COLUMN kind TEXT NOT NULL DEFAULT 'info'
        CHECK (kind IN ('needs_you', 'finished', 'failed', 'info')),
    ADD COLUMN task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
    ADD COLUMN session_id TEXT,
    ADD COLUMN approval_id UUID REFERENCES approvals(id) ON DELETE SET NULL,
    ADD COLUMN workspace_id TEXT,
    ADD COLUMN muted BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN acknowledged_at TIMESTAMPTZ;

CREATE INDEX idx_notifications_org_kind_created
    ON notifications (organization_id, kind, created_at DESC);
CREATE INDEX idx_notifications_task ON notifications (task_id);
CREATE INDEX idx_notifications_approval ON notifications (approval_id);

CREATE TABLE task_input_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    options JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'answered', 'cancelled')),
    answer TEXT,
    answered_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    answered_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (status <> 'answered' OR answer IS NOT NULL)
);

CREATE INDEX idx_task_input_requests_org_status_created
    ON task_input_requests (organization_id, status, created_at DESC);
CREATE INDEX idx_task_input_requests_project_status
    ON task_input_requests (project_id, status, created_at DESC);
CREATE INDEX idx_task_input_requests_run_status
    ON task_input_requests (run_id, status, created_at DESC);
CREATE INDEX idx_task_input_requests_task_status
    ON task_input_requests (task_id, status, created_at DESC);
