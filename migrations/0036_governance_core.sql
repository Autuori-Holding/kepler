-- Governance core (R4b): approval requests, budget limits and governance policies,
-- mirroring the Node store's collections. Budgets store integer cents (the Rust-wide
-- convention) and serialize back to USD numbers. The two default policies are seeded
-- for every existing organization, exactly as Node seeded its empty state.
CREATE TABLE approvals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    type TEXT NOT NULL
        CHECK (type IN ('plan', 'pull_request', 'critical_file_edit', 'deployment', 'access_change', 'policy_change')),
    title TEXT NOT NULL,
    requester_name TEXT NOT NULL,
    requester_type TEXT NOT NULL CHECK (requester_type IN ('user', 'agent')),
    requester_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    repository_id TEXT,
    run_id TEXT,
    task_id TEXT,
    resource TEXT NOT NULL,
    risk_level TEXT NOT NULL CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
    context TEXT NOT NULL DEFAULT '',
    rationale TEXT NOT NULL DEFAULT '',
    evidence TEXT[] NOT NULL DEFAULT '{}',
    deadline TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
    decided_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    decided_by_name TEXT,
    decision_note TEXT,
    decided_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_approvals_org_created ON approvals (organization_id, created_at DESC);
CREATE INDEX idx_approvals_org_project ON approvals (organization_id, project_id);

CREATE TABLE governance_policies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    enforcement TEXT NOT NULL CHECK (enforcement IN ('enforce', 'audit', 'disabled')),
    description TEXT NOT NULL DEFAULT '',
    require_approval_for TEXT[] NOT NULL DEFAULT '{}',
    updated_by TEXT NOT NULL DEFAULT 'system',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (organization_id, name)
);

CREATE TABLE budget_limits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('organization', 'project', 'agent')),
    scope_id TEXT,
    scope_name TEXT NOT NULL,
    monthly_limit_cents BIGINT NOT NULL CHECK (monthly_limit_cents > 0),
    spent_cents BIGINT NOT NULL DEFAULT 0 CHECK (spent_cents >= 0),
    alert_threshold_pct DOUBLE PRECISION NOT NULL DEFAULT 80,
    status TEXT NOT NULL CHECK (status IN ('healthy', 'warning', 'exceeded')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_budget_limits_org_updated ON budget_limits (organization_id, updated_at DESC);

INSERT INTO governance_policies
    (organization_id, name, category, enforcement, description, require_approval_for, updated_by)
SELECT o.id, v.name, v.category, v.enforcement, v.description, v.require_approval_for, 'system'
FROM organizations o
CROSS JOIN (VALUES
    ('Production Deployment Human Approval', 'deployment', 'enforce',
     'Requires explicit approval from Owner, Admin, Tech Lead, DevOps, or Reviewer before production rollout.',
     ARRAY['deployment', 'critical_file_edit']),
    ('RBAC & Policy Change Review', 'security', 'enforce',
     'All access escalations and policy modifications are logged immutably and require governance review.',
     ARRAY['access_change', 'policy_change'])
) AS v(name, category, enforcement, description, require_approval_for)
ON CONFLICT (organization_id, name) DO NOTHING;
