-- The Orchestrator is a row in the agent registry, not a label in the renderer.
--
-- `slug` names a well-known agent inside an organization. It is nullable because the agents a
-- person registers by hand have no stable name, and unique per organization only when present:
-- a partial index keeps every hand-registered row from colliding on NULL.
--
-- `system_prompt` carries the job description the Orchestrator is seeded with. Other agents keep
-- the empty string, so nothing that reads the table today changes behaviour.
ALTER TABLE agent_registrations ADD COLUMN slug TEXT;
ALTER TABLE agent_registrations ADD COLUMN system_prompt TEXT NOT NULL DEFAULT '';

-- The Orchestrator has no executable: `orchestrator` names the control-plane role, and the API
-- refuses to spawn it as a process. Every other runtime still has to be a supported CLI.
ALTER TABLE agent_registrations DROP CONSTRAINT agent_registrations_runtime_check;
ALTER TABLE agent_registrations ADD CONSTRAINT agent_registrations_runtime_check
    CHECK (runtime IN ('claude_code', 'codex', 'orchestrator'));

CREATE UNIQUE INDEX idx_agent_registrations_organization_slug
    ON agent_registrations (organization_id, slug)
    WHERE slug IS NOT NULL;
