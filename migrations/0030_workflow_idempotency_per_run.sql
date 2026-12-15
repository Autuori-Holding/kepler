-- An idempotency key belongs to the run that queued the work, not to every run on the server.
--
-- The key was unique across all workflows, so one organization's key made another's insert fail
-- with "already in use": an existence oracle across organizations, and a collision another
-- tenant could aim at anyone. Uniqueness now applies inside one run; a retry of the same POST
-- in the same run still returns the existing execution. No existing row can violate the new
-- index, because the old one forbade every duplicate key anywhere.
DROP INDEX IF EXISTS idx_workflows_idempotency;

CREATE UNIQUE INDEX idx_workflows_idempotency_run
    ON workflow_executions (run_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
