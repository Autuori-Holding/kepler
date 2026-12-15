-- Team inbox and incident log (R4a), mirroring the Node store's notifications and incidents
-- collections. Notifications are produced server-side (task assignment, approvals, incidents);
-- the inbox keeps the newest 500 per organization, as Node capped its list.
CREATE TABLE notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    source TEXT NOT NULL
        CHECK (source IN ('github', 'cicd', 'agent', 'eros', 'incident', 'approval', 'system')),
    severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    entity_type TEXT,
    entity_id TEXT,
    assigned_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    mentioned_user_ids UUID[] NOT NULL DEFAULT '{}',
    read BOOLEAN NOT NULL DEFAULT false,
    archived BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_notifications_org_created ON notifications (organization_id, created_at DESC);
CREATE INDEX idx_notifications_project ON notifications (project_id);

CREATE TABLE incidents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('sev1', 'sev2', 'sev3', 'sev4')),
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'investigating', 'mitigated', 'resolved')),
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    repository_id UUID REFERENCES repositories(id) ON DELETE SET NULL,
    commander_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    summary TEXT NOT NULL DEFAULT '',
    impact TEXT NOT NULL DEFAULT '',
    timeline JSONB NOT NULL DEFAULT '[]'::jsonb,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_incidents_org_created ON incidents (organization_id, created_at DESC);
CREATE INDEX idx_incidents_project ON incidents (project_id);
