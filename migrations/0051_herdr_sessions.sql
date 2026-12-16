-- Herdr session lifecycle slices A2/A3: persisted Herdr sessions behind the
-- Node `HerdrSession` shape (shared/commandCenter.ts). Session ids stay text
-- (`hs-<8 hex>`) exactly as Node mints them; plan, project, repository and
-- brain session references stay UUIDs because those tables key on UUIDs.
-- Terminal lines and the collected structured evidence are JSONB documents,
-- mirroring the Node store's per-session buffer.
CREATE TABLE herdr_sessions (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    pane_id TEXT NOT NULL,
    native_pane_id TEXT,
    cli_id TEXT NOT NULL,
    cli_name TEXT NOT NULL,
    support_tier TEXT,
    cli_binary TEXT,
    title TEXT NOT NULL,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    repository_id UUID REFERENCES repositories(id) ON DELETE SET NULL,
    repository_full_name TEXT,
    vertical_id TEXT,
    agent_id TEXT,
    brain_session_id UUID REFERENCES brain_sessions(id) ON DELETE SET NULL,
    stream_session_id TEXT,
    plan_id UUID REFERENCES brain_plans(id) ON DELETE SET NULL,
    step_id TEXT,
    workflow_id TEXT,
    machine_id TEXT,
    machine_label TEXT,
    working_directory TEXT NOT NULL,
    worktree_path TEXT,
    base_commit_sha TEXT,
    base_branch TEXT,
    branch_name TEXT,
    brief_path TEXT,
    worktree_closed_at TIMESTAMPTZ,
    state TEXT NOT NULL DEFAULT 'starting'
        CHECK (state IN (
            'starting', 'running', 'idle', 'awaiting_input', 'completed',
            'failed', 'stopped', 'disconnected', 'runtime_unavailable'
        )),
    execution_mode TEXT NOT NULL DEFAULT 'live_herdr_cli'
        CHECK (execution_mode IN (
            'live_herdr_cli', 'herdr_not_installed', 'simulated_fallback'
        )),
    resume_session_id TEXT,
    last_prompt TEXT,
    last_activity_at TIMESTAMPTZ,
    stopped_at TIMESTAMPTZ,
    terminal_buffer JSONB NOT NULL DEFAULT '[]'::jsonb,
    active_skill_slugs TEXT[] NOT NULL DEFAULT '{}',
    active_mcp_server_ids TEXT[] NOT NULL DEFAULT '{}',
    active_plugin_ids TEXT[] NOT NULL DEFAULT '{}',
    mission_mcp_tools TEXT[],
    split_pane_ids TEXT[] NOT NULL DEFAULT '{}',
    budget_limit_usd DOUBLE PRECISION,
    idle_timeout_minutes INTEGER,
    cost_usd DOUBLE PRECISION,
    structured_evidence JSONB,
    usage JSONB,
    pr_number INTEGER,
    pr_url TEXT,
    pr_merged BOOLEAN,
    expected_launch JSONB,
    model_verified_at TIMESTAMPTZ,
    model_mismatch TEXT,
    remote_proof_label TEXT,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_herdr_sessions_org_created
    ON herdr_sessions (organization_id, created_at DESC);
CREATE INDEX idx_herdr_sessions_org_project
    ON herdr_sessions (organization_id, project_id);
CREATE INDEX idx_herdr_sessions_org_pane
    ON herdr_sessions (organization_id, pane_id);
CREATE INDEX idx_herdr_sessions_org_state
    ON herdr_sessions (organization_id, state);
