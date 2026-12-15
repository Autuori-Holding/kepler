-- Autonomous Governor slice (R6-B): permanent mandates, portfolio signals,
-- capability activation snapshots, sealed model-route/OTLP credentials,
-- model comparison reports, closed-loop workflows and the per-organization
-- daemon state. Documents are JSONB like governance_decisions (0045) because
-- the renderer reads the Node shapes unchanged; the columns beside them are
-- the ones the handlers and the daemon tick filter and claim by.
CREATE TABLE autonomous_mandates (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    repository_id UUID,
    status TEXT NOT NULL,
    next_cycle_at TIMESTAMPTZ,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_autonomous_mandates_org_created
    ON autonomous_mandates (organization_id, created_at DESC);
CREATE INDEX idx_autonomous_mandates_org_status_next
    ON autonomous_mandates (organization_id, status, next_cycle_at);

CREATE TABLE portfolio_signals (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    seq BIGSERIAL NOT NULL UNIQUE,
    id TEXT NOT NULL,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    repository_id UUID,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL,
    severity TEXT NOT NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_portfolio_signals_org_created
    ON portfolio_signals (organization_id, seq DESC);
CREATE INDEX idx_portfolio_signals_org_fingerprint
    ON portfolio_signals (organization_id, fingerprint);

CREATE TABLE capability_snapshots (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    seq BIGSERIAL NOT NULL UNIQUE,
    id TEXT NOT NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_capability_snapshots_org_seq
    ON capability_snapshots (organization_id, seq DESC);

-- Sealed credentials for model routes (AAD model_route:{id}, Node parity) and
-- the OTLP collector config (AAD observability:otlp). Plaintext never lands
-- here: sealed_secret carries the autcir-enc:v1 envelope or stays NULL.
CREATE TABLE autonomous_credentials (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    endpoint_url TEXT,
    sealed_secret TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, target_type, target_id)
);

CREATE TABLE model_comparison_reports (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    seq BIGSERIAL NOT NULL UNIQUE,
    id TEXT NOT NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_model_comparison_reports_org_seq
    ON model_comparison_reports (organization_id, seq DESC);

CREATE TABLE closed_loop_workflows (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    seq BIGSERIAL NOT NULL UNIQUE,
    id TEXT NOT NULL,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    mandate_id TEXT NOT NULL,
    current_stage TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, idempotency_key)
);
CREATE INDEX idx_closed_loop_workflows_org_seq
    ON closed_loop_workflows (organization_id, seq DESC);
CREATE INDEX idx_closed_loop_workflows_org_stage
    ON closed_loop_workflows (organization_id, current_stage);

-- One daemon state document per organization (Node's singleton daemonState).
CREATE TABLE autonomous_daemon_state (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    document JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
