-- Project fields the Command Center carries (R3): short key, description, lifecycle status,
-- environment, owner and per-project membership, mirroring the Node store's Project shape.
ALTER TABLE projects ADD COLUMN key TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'archived'));
ALTER TABLE projects ADD COLUMN environment TEXT NOT NULL DEFAULT 'production'
    CHECK (environment IN ('production', 'staging', 'development'));
ALTER TABLE projects ADD COLUMN owner_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE projects ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

UPDATE projects
SET key = substring(regexp_replace(upper(name), '[^A-Z0-9]', '', 'g'), 1, 12)
WHERE key = '';

UPDATE projects SET key = 'PRJ' WHERE key = '';

CREATE TABLE project_members (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, user_id)
);

INSERT INTO project_members (project_id, user_id)
SELECT id, owner_id FROM projects WHERE owner_id IS NOT NULL
ON CONFLICT DO NOTHING;

CREATE INDEX idx_project_members_user ON project_members (user_id);
