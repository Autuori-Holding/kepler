-- The whiteboard of a project.
CREATE TABLE IF NOT EXISTS project_boards (
    project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    content JSONB NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
