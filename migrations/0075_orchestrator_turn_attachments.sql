-- Pictures the owner attached to a chat message, kept so a reloaded thread still shows them.
-- Additive: a new table, nothing is rewritten or dropped. Existing turns have no rows.
CREATE TABLE orchestrator_turn_attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    turn_id UUID NOT NULL REFERENCES orchestrator_turns(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    media_type TEXT NOT NULL
        CHECK (media_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
    data BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_orchestrator_turn_attachments_turn
    ON orchestrator_turn_attachments (turn_id, position);
