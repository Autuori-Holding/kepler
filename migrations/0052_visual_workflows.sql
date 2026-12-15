-- Visual workflows slice (R7-E minus n8n authoring, mission grants and the
-- inbound route): the editable workflow definitions the Command Center's
-- Workflows view renders, and their runs. Documents are JSONB like the other
-- slices' stores because the renderer reads the Node shapes unchanged
-- (WorkflowDefinition including the versions array, WorkflowRun including
-- events); the columns beside them are the ones the handlers filter by
-- (organization, project, workflow) and count by (running runs for the cap
-- of eight the Node executor enforces).
CREATE TABLE visual_workflows (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_visual_workflows_org_project
    ON visual_workflows (organization_id, project_id);
CREATE INDEX idx_visual_workflows_org_updated
    ON visual_workflows (organization_id, updated_at DESC);

-- One run row per accepted execution. The client-supplied runId is the
-- idempotency key (Node's duplicate-runId replay rules read the stored
-- requestDigest, actor and workflow back off the row), unique per
-- organization exactly like closed_loop_workflows (0050).
CREATE TABLE visual_workflow_runs (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    seq BIGSERIAL NOT NULL UNIQUE,
    id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    status TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, workflow_id)
        REFERENCES visual_workflows (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_visual_workflow_runs_org_workflow
    ON visual_workflow_runs (organization_id, workflow_id, updated_at DESC);
CREATE INDEX idx_visual_workflow_runs_org_status
    ON visual_workflow_runs (organization_id, status);
