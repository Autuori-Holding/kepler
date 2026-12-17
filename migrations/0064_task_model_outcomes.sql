-- Outcome of each finished task for worker model routing: which worker model ran the task, how
-- many attempts it took, whether verification passed (and on the first attempt), how long it took
-- and what it cost. One row per task; finalizing a task again updates its row in place.
CREATE TABLE IF NOT EXISTS task_model_outcomes (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    task_id UUID NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
    worker_model TEXT NOT NULL,
    attempts INTEGER NOT NULL,
    verify_exit_code INTEGER,
    verify_passed BOOLEAN NOT NULL,
    passed_first_attempt BOOLEAN NOT NULL,
    seconds DOUBLE PRECISION NOT NULL,
    cost_usd DOUBLE PRECISION,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_task_model_outcomes_project_model
    ON task_model_outcomes (project_id, worker_model);
