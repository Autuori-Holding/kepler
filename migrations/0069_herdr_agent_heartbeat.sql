-- Hub phase A: Herdr sessions are also live Kepler agents. The session row already carries the
-- name (`title`), project, pane, CLI and activity time; add the heartbeat, the optional link to
-- the reusable agent registration and the model that the session runs with.
ALTER TABLE herdr_sessions
    ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS agent_registration_id UUID REFERENCES agent_registrations(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS model TEXT;

CREATE INDEX IF NOT EXISTS idx_herdr_sessions_org_heartbeat
    ON herdr_sessions (organization_id, last_heartbeat_at DESC);
