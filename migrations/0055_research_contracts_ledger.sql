-- K15b: fixed evaluation contracts and append-only experiment ledgers for
-- autonomous loops. A contract is declared once with its measurement command
-- and arbiter file digests; attempts always use that stored command, and the
-- ledger only ever receives INSERTs. Triggers reject edits and manual deletes;
-- tenant cleanup still works because the parent organization row is already
-- gone when ON DELETE CASCADE fires.
CREATE TABLE IF NOT EXISTS research_evaluation_contracts (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    hypothesis TEXT NOT NULL,
    metric_name TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('minimize', 'maximize')),
    working_directory TEXT NOT NULL,
    measurement_command JSONB NOT NULL,
    arbiter_paths JSONB NOT NULL,
    arbiter_sha256 JSONB NOT NULL,
    max_duration_secs BIGINT NOT NULL CHECK (max_duration_secs > 0),
    declared_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_research_contracts_org
    ON research_evaluation_contracts (organization_id, declared_at DESC);

CREATE TABLE IF NOT EXISTS research_contract_ledger (
    seq BIGSERIAL PRIMARY KEY,
    contract_id UUID NOT NULL REFERENCES research_evaluation_contracts(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('keep', 'discard', 'crash')),
    metric_name TEXT NOT NULL,
    baseline_value DOUBLE PRECISION,
    candidate_value DOUBLE PRECISION,
    duration_ms BIGINT NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    stdout_excerpt TEXT NOT NULL DEFAULT '',
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_research_contract_ledger_contract
    ON research_contract_ledger (contract_id, seq);

CREATE OR REPLACE FUNCTION research_evaluation_contracts_fixed() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'research evaluation contracts are fixed after declaration';
    END IF;
    IF TG_OP = 'DELETE' THEN
        IF NOT EXISTS (SELECT 1 FROM organizations WHERE id = OLD.organization_id)
            OR (
                OLD.project_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id)
            )
        THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'research evaluation contracts are fixed after declaration';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS research_evaluation_contracts_fixed_trigger
    ON research_evaluation_contracts;
CREATE TRIGGER research_evaluation_contracts_fixed_trigger
    BEFORE UPDATE OR DELETE ON research_evaluation_contracts
    FOR EACH ROW EXECUTE FUNCTION research_evaluation_contracts_fixed();

CREATE OR REPLACE FUNCTION research_contract_ledger_append_only() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'research contract ledger is append-only';
    END IF;
    IF TG_OP = 'DELETE' THEN
        IF NOT EXISTS (SELECT 1 FROM organizations WHERE id = OLD.organization_id)
            OR NOT EXISTS (
                SELECT 1 FROM research_evaluation_contracts WHERE id = OLD.contract_id
            )
        THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'research contract ledger is append-only';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS research_contract_ledger_append_only_trigger
    ON research_contract_ledger;
CREATE TRIGGER research_contract_ledger_append_only_trigger
    BEFORE UPDATE OR DELETE ON research_contract_ledger
    FOR EACH ROW EXECUTE FUNCTION research_contract_ledger_append_only();
