-- Knowledge documents (R5.1), mirroring the Node store's documents collection:
-- markdown runbooks and ADRs with category, source of truth and linked task ids.
CREATE TABLE knowledge_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    repository_id UUID REFERENCES repositories(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'adr'
        CHECK (category IN ('adr', 'runbook', 'incident_report', 'deployment_notes', 'checklist')),
    source_of_truth TEXT NOT NULL DEFAULT 'local'
        CHECK (source_of_truth IN ('eros', 'repository', 'local')),
    source_url TEXT,
    linked_task_ids TEXT[] NOT NULL DEFAULT '{}',
    content_markdown TEXT NOT NULL DEFAULT '',
    author_name TEXT NOT NULL DEFAULT '',
    updated_by_name TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_knowledge_documents_org_created
    ON knowledge_documents (organization_id, created_at DESC);
CREATE INDEX idx_knowledge_documents_project ON knowledge_documents (project_id);
