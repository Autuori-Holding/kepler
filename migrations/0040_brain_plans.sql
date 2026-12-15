-- Legacy brain sessions and orchestration plans (R5.5): the deterministic plan engine's
-- document model. Messages, steps, evidence and review comments stay JSONB documents,
-- mirroring the Node store shapes the renderer reads.
CREATE TABLE brain_sessions (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'completed')),
    active_plan_id UUID,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_by_name TEXT NOT NULL DEFAULT '',
    messages JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_brain_sessions_org_updated
    ON brain_sessions (organization_id, updated_at DESC);
CREATE INDEX idx_brain_sessions_org_project
    ON brain_sessions (organization_id, project_id);

CREATE TABLE brain_plans (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    session_id UUID NOT NULL REFERENCES brain_sessions(id) ON DELETE CASCADE,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    objective TEXT NOT NULL,
    mode TEXT NOT NULL,
    stage TEXT NOT NULL,
    risk_level TEXT NOT NULL,
    delivery_state TEXT NOT NULL DEFAULT 'in_progress',
    paused BOOLEAN NOT NULL DEFAULT false,
    involved_vertical_ids TEXT[] NOT NULL DEFAULT '{}',
    security_gate JSONB NOT NULL DEFAULT '{}'::jsonb,
    steps JSONB NOT NULL DEFAULT '[]'::jsonb,
    evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
    review_comments JSONB NOT NULL DEFAULT '[]'::jsonb,
    model_route_used JSONB,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
);
ALTER TABLE brain_sessions
    ADD CONSTRAINT fk_brain_sessions_active_plan
    FOREIGN KEY (active_plan_id) REFERENCES brain_plans(id) ON DELETE SET NULL;
CREATE INDEX idx_brain_plans_org_created
    ON brain_plans (organization_id, created_at DESC);
CREATE INDEX idx_brain_plans_org_project
    ON brain_plans (organization_id, project_id);
CREATE INDEX idx_brain_plans_session
    ON brain_plans (session_id, created_at DESC);

CREATE TABLE brain_plan_idempotency (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id UUID NOT NULL,
    idempotency_key TEXT NOT NULL,
    status INTEGER NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, user_id, session_id, idempotency_key)
);

ALTER TABLE project_task_cards ADD COLUMN vertical_id TEXT;
ALTER TABLE project_task_cards
    ADD COLUMN plan_id UUID REFERENCES brain_plans(id) ON DELETE SET NULL;
