-- Organization-scoped cloud resources, sealed provider credentials and the
-- read-only deploy job history. Credentials live sealed in the vault
-- (`autcir-enc:v1`, AAD `cloud_credential:{id}`) and are never returned in
-- clear. `project_id` stays optional: null means organization-wide.
CREATE TABLE IF NOT EXISTS cloud_resources (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT,
    provider TEXT NOT NULL CHECK (provider IN ('ovh', 'gcp')),
    resource_type TEXT NOT NULL CHECK (resource_type IN ('host', 'instance', 'disk', 'address')),
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'unknown',
    region TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cloud_resources_org_created_idx
    ON cloud_resources (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS cloud_resources_org_project_idx
    ON cloud_resources (organization_id, project_id);

CREATE TABLE IF NOT EXISTS cloud_credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT,
    provider TEXT NOT NULL CHECK (provider IN ('ovh', 'gcp')),
    name TEXT NOT NULL,
    sealed_secret TEXT NOT NULL,
    last_checked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (organization_id, provider, name)
);

CREATE INDEX IF NOT EXISTS cloud_credentials_org_idx
    ON cloud_credentials (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cloud_deploy_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT,
    provider TEXT NOT NULL CHECK (provider IN ('ovh', 'gcp')),
    resource_name TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'canceled')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cloud_deploy_jobs_org_created_idx
    ON cloud_deploy_jobs (organization_id, created_at DESC);
