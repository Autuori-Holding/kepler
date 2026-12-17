-- Command Center agent profile fields carried on agent_registrations.
-- Arrays and numeric limits are additive defaults for existing rows; preferred_cli_id stays
-- nullable because an agent may keep the workspace default CLI. The limits match the UI and
-- Node handler caps: 1-10 concurrent runs and at most 500 USD per run.
ALTER TABLE agent_registrations
    ADD COLUMN assigned_vertical_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN assigned_skill_slugs JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN assigned_mcp_server_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN assigned_plugin_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN preferred_cli_id TEXT,
    ADD COLUMN max_concurrent_runs INTEGER NOT NULL DEFAULT 3
        CHECK (max_concurrent_runs BETWEEN 1 AND 10),
    ADD COLUMN max_cost_per_run_usd DOUBLE PRECISION NOT NULL DEFAULT 10
        CHECK (max_cost_per_run_usd > 0 AND max_cost_per_run_usd <= 500),
    ADD COLUMN project_permissions JSONB NOT NULL DEFAULT '[]'::jsonb;
