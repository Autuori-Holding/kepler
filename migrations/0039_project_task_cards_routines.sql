-- Project task cards and routines (R4c), mirroring the Node store's board cards and
-- scheduled routines. Cards are a separate aggregate from swarm run tasks: a card may
-- follow one swarm task via control_plane_task_id (partial unique index: one card each).
CREATE SEQUENCE project_task_card_key_seq;

CREATE TABLE routines (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    trigger_kind TEXT NOT NULL
        CHECK (trigger_kind IN ('manual', 'every', 'daily', 'card_failed', 'card_ready')),
    trigger_minutes INTEGER,
    trigger_hour INTEGER,
    trigger_minute INTEGER,
    auto_launch BOOLEAN NOT NULL DEFAULT false,
    max_launches_per_day INTEGER NOT NULL DEFAULT 3
        CHECK (max_launches_per_day BETWEEN 1 AND 20),
    paused BOOLEAN NOT NULL DEFAULT false,
    created_by UUID NOT NULL REFERENCES users(id),
    last_run_at TIMESTAMPTZ,
    running_since TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_routines_org ON routines (organization_id, created_at DESC);
CREATE INDEX idx_routines_due ON routines (paused, trigger_kind, last_run_at);

CREATE TABLE routine_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    routine_id UUID NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    reason TEXT NOT NULL,
    outcome TEXT NOT NULL
        CHECK (outcome IN ('planned', 'launched', 'question', 'failed', 'skipped')),
    detail TEXT NOT NULL DEFAULT '',
    orders TEXT[],
    card_keys TEXT[]
);

CREATE INDEX idx_routine_runs_routine_at ON routine_runs (routine_id, seq DESC);

CREATE TABLE project_task_cards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    key TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    repository_id UUID REFERENCES repositories(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'todo'
        CHECK (status IN ('backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done')),
    priority TEXT NOT NULL DEFAULT 'medium'
        CHECK (priority IN ('critical', 'high', 'medium', 'low')),
    assignee_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    assignee_agent_id TEXT,
    dependency_task_ids UUID[] NOT NULL DEFAULT '{}',
    blocked_reason TEXT,
    blocked_by TEXT,
    due_date TEXT,
    linked_pr_url TEXT,
    linked_run_ids UUID[] NOT NULL DEFAULT '{}',
    control_plane_task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
    worker_name TEXT,
    routine_id UUID REFERENCES routines(id) ON DELETE SET NULL,
    evidence TEXT[] NOT NULL DEFAULT '{}',
    created_by UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_project_cards_org_seq ON project_task_cards (organization_id, seq DESC);
CREATE INDEX idx_project_cards_project ON project_task_cards (project_id);
CREATE UNIQUE INDEX idx_project_cards_cp_task
    ON project_task_cards (control_plane_task_id) WHERE control_plane_task_id IS NOT NULL;

CREATE TABLE project_card_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    card_id UUID NOT NULL REFERENCES project_task_cards(id) ON DELETE CASCADE,
    actor TEXT NOT NULL,
    summary TEXT NOT NULL,
    type TEXT,
    message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_card_events_card ON project_card_events (card_id, seq);
CREATE INDEX idx_card_events_actor_at ON project_card_events (actor, created_at);
