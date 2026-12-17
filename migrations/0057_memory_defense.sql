-- Per-organization defense for the Brain: every write can redact high-confidence secrets and
-- personal data before storage, or block the write when the organization asks for that.
-- Additive only: a new table. Organizations without a row use the defaults (enabled, redact,
-- no excluded labels), so existing memory keeps working unchanged.
CREATE TABLE IF NOT EXISTS memory_defense_policies (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT true,
    action TEXT NOT NULL DEFAULT 'redact'
        CHECK (action IN ('redact', 'block')),
    excluded_labels TEXT[] NOT NULL DEFAULT '{}',
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
