-- Stripe billing: one subscription per organization, one plan (39 EUR/month),
-- invoiced by Stripe. The organization is the customer; money never flows
-- through this process except through Stripe's hosted Checkout and its signed
-- webhooks. Stripe keys arrive from the deployment environment; without them
-- the billing endpoints answer not_configured and nothing is stored.
CREATE TABLE IF NOT EXISTS billing_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
    stripe_subscription_id TEXT NOT NULL,
    stripe_customer_id TEXT,
    status TEXT NOT NULL DEFAULT 'inactive'
        CHECK (status IN ('trialing', 'active', 'past_due', 'unpaid', 'canceled', 'inactive')),
    current_period_end TIMESTAMPTZ,
    cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
    price_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS billing_subscriptions_subscription_idx
    ON billing_subscriptions (stripe_subscription_id);
CREATE INDEX IF NOT EXISTS billing_subscriptions_customer_idx
    ON billing_subscriptions (stripe_customer_id);

CREATE TABLE IF NOT EXISTS billing_invoices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    stripe_invoice_id TEXT NOT NULL UNIQUE,
    stripe_subscription_id TEXT,
    status TEXT NOT NULL,
    amount BIGINT NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'EUR',
    hosted_url TEXT,
    period_end TIMESTAMPTZ,
    paid_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS billing_invoices_org_created_idx
    ON billing_invoices (organization_id, created_at DESC);

-- One row per Stripe event, used to drop duplicate deliveries: the webhook
-- records the event before applying it, so a retried event is a no-op.
CREATE TABLE IF NOT EXISTS billing_webhook_events (
    stripe_event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'received',
    error TEXT,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
