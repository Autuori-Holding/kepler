-- Herdr fabric slice A1: the persisted machine registry and the vertical-to-CLI
-- bindings behind the Node herdr status surface. Node seeds no machines
-- (`herdrMachines: []` in store.ts) and twelve default vertical bindings;
-- machines start empty here too and the bindings are seeded per organization
-- on first use (see `crates/control-plane/src/herdr/mod.rs`).
CREATE TABLE herdr_machines (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    label TEXT NOT NULL,
    ssh_host TEXT NOT NULL DEFAULT '',
    ssh_user TEXT,
    host TEXT,
    port INTEGER,
    socket_path TEXT,
    status TEXT NOT NULL DEFAULT 'unknown'
        CHECK (status IN ('connected', 'unverified', 'unreachable', 'online', 'offline', 'unknown')),
    notes TEXT,
    installed_clis TEXT[] NOT NULL DEFAULT '{}',
    last_checked_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_herdr_machines_org_status
    ON herdr_machines (organization_id, status);
CREATE INDEX idx_herdr_machines_org_created
    ON herdr_machines (organization_id, created_at DESC);

CREATE TABLE vertical_cli_bindings (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    vertical_id TEXT NOT NULL,
    cli_id TEXT NOT NULL,
    agent_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, vertical_id)
);
CREATE INDEX idx_vertical_cli_bindings_org_cli
    ON vertical_cli_bindings (organization_id, cli_id);
