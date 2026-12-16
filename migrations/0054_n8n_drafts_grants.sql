-- n8n drafts and mission grants slice (R7 follow-up): managed n8n webhook
-- drafts authored through the external n8n editor API, and one-run mission
-- grants handing a published visual workflow to a Herdr mission pane through
-- a filesystem mailbox (input.json in, result.json out, exactly as Node's
-- missionGrant.ts). Draft and grant documents keep the Node shapes in JSONB
-- where Node has a shape; grants persist the row Node kept only in memory,
-- with the mailbox directory beside it so a pane can still be handed the
-- same two filenames. The mailbox itself lives on disk under
-- <temp>/kepler-mission-grants/<org8>/<grant>/ and is removed on close.
CREATE TABLE n8n_drafts (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    external_id TEXT NOT NULL,
    editor_url TEXT NOT NULL,
    webhook_path TEXT NOT NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_n8n_drafts_org_project
    ON n8n_drafts (organization_id, project_id, created_at DESC);

-- One grant per (workflow, mission) while open or used; the partial unique
-- index backs the handler's Node duplicate refusal. run_id is minted at
-- grant creation (Node's closure runId) and names the single run the grant
-- may start. status: open (awaiting input.json), used (run started, still
-- reporting into result.json), closed (revoked or invalidated), expired
-- (the 15-minute Node timer).
CREATE TABLE mission_grants (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    mission_id TEXT NOT NULL,
    pane_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    version_number INTEGER NOT NULL,
    actor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mailbox_dir TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'used', 'closed', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    closed_at TIMESTAMPTZ,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, workflow_id)
        REFERENCES visual_workflows (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_mission_grants_org_workflow
    ON mission_grants (organization_id, workflow_id, created_at DESC);
CREATE INDEX idx_mission_grants_org_status
    ON mission_grants (organization_id, status, expires_at);
CREATE UNIQUE INDEX idx_mission_grants_active_unique
    ON mission_grants (organization_id, workflow_id, mission_id)
    WHERE status IN ('open', 'used');
