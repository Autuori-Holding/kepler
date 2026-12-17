-- GitHub inbound connector: per-organization settings and one durable request row per
-- GitHub issue, pull request or comment that asks Kepler for work. Safe defaults: the
-- connector is disabled and the allowlist is empty, so nothing is accepted until an
-- administrator turns it on and names the GitHub logins allowed to ask.
CREATE TABLE github_connector_settings (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT false,
    allowed_users TEXT[] NOT NULL DEFAULT '{}',
    trigger_mention TEXT NOT NULL DEFAULT 'kepler',
    trigger_assignee TEXT,
    workspace_url TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE github_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    repository_full_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull_request', 'comment')),
    number INTEGER NOT NULL,
    comment_id BIGINT,
    idempotency_key TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    requested_by_login TEXT NOT NULL,
    requested_by_id BIGINT,
    state TEXT NOT NULL DEFAULT 'new'
        CHECK (state IN ('new', 'linked', 'needs_you', 'done', 'cancelled')),
    linked_task_card_id UUID REFERENCES project_task_cards(id) ON DELETE SET NULL,
    linked_conversation_id TEXT,
    linked_run_id UUID REFERENCES runs(id) ON DELETE SET NULL,
    reply_comment_id BIGINT,
    reply_comment_url TEXT,
    reply_error TEXT,
    reply_attempted_at TIMESTAMPTZ,
    replied_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (organization_id, idempotency_key)
);

CREATE INDEX idx_github_requests_org_seq ON github_requests (organization_id, seq DESC);
CREATE INDEX idx_github_requests_repository ON github_requests (repository_id);
CREATE INDEX idx_github_requests_state ON github_requests (organization_id, state);
CREATE INDEX idx_github_requests_card ON github_requests (linked_task_card_id);

ALTER TABLE project_task_cards ADD COLUMN source_provider TEXT;
ALTER TABLE project_task_cards ADD COLUMN source_url TEXT;
ALTER TABLE project_task_cards ADD COLUMN source_ref TEXT;
