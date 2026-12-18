-- Hub phase B: project handoffs are messages tied to a project and optionally to a board task.
-- A message is addressed to one session, one reusable agent or one project team role; read_at
-- is stamped once so the sender and the board can show a read receipt.
CREATE TABLE project_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id UUID REFERENCES project_task_cards(id) ON DELETE SET NULL,
    from_session_id TEXT,
    from_agent_id UUID REFERENCES agent_registrations(id) ON DELETE SET NULL,
    to_session_id TEXT,
    to_agent_id UUID REFERENCES agent_registrations(id) ON DELETE SET NULL,
    to_role TEXT CHECK (to_role IS NULL OR to_role IN ('coordinator', 'worker', 'reviewer', 'monitor')),
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    read_at TIMESTAMPTZ,
    CHECK (to_session_id IS NOT NULL OR to_agent_id IS NOT NULL OR to_role IS NOT NULL)
);

CREATE INDEX idx_project_messages_project
    ON project_messages (organization_id, project_id, created_at DESC);
CREATE INDEX idx_project_messages_unread
    ON project_messages (organization_id, project_id, created_at DESC)
    WHERE read_at IS NULL;
CREATE INDEX idx_project_messages_session
    ON project_messages (organization_id, to_session_id, created_at DESC);
CREATE INDEX idx_project_messages_agent
    ON project_messages (organization_id, to_agent_id, created_at DESC);
