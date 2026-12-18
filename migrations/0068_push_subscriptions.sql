-- Web Push subscriptions and per-user event opt-ins (KEP-PUSH). One row per device endpoint;
-- the private VAPID key never lives in the database (env or key file, like the vault key).
CREATE TABLE IF NOT EXISTS push_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, endpoint)
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
    ON push_subscriptions (organization_id, user_id);

CREATE TABLE IF NOT EXISTS push_preferences (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    run_finished BOOLEAN NOT NULL DEFAULT true,
    run_failed BOOLEAN NOT NULL DEFAULT true,
    needs_decision BOOLEAN NOT NULL DEFAULT true,
    routine_limit BOOLEAN NOT NULL DEFAULT true,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
