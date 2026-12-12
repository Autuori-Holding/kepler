-- The chat thread lives in the control plane, not in the renderer (§0021).
--
-- A turn is one message from the owner or the Orchestrator. The run stream stays where it is: when a
-- turn has a run, the thread joins it by `run_id` and reads the worker, review, evidence and cost
-- events from the run's own stream, so those are not duplicated here.
CREATE TABLE orchestrator_turns (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    run_id UUID REFERENCES runs(id) ON DELETE SET NULL,
    agent_id UUID NOT NULL REFERENCES agent_registrations(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_orchestrator_turns_thread
    ON orchestrator_turns (organization_id, agent_id, created_at);

-- What happened inside a turn: the assembled answer, the plans it produced, the error that stopped
-- it. A context-free event is a lie, so every row belongs to a turn. Live tokens are not one row
-- each: the answer is persisted once, when the turn ends, and the stream carries the deltas.
CREATE TABLE orchestrator_events (
    id BIGSERIAL PRIMARY KEY,
    turn_id UUID NOT NULL REFERENCES orchestrator_turns(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('token', 'plan', 'dispatch', 'worker', 'review', 'evidence', 'cost', 'done', 'error')),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_orchestrator_events_turn ON orchestrator_events (turn_id, id);
