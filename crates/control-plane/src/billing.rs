//! Stripe billing: one subscription per organization, one plan (39 EUR/month),
//! invoiced by Stripe. The organization is the customer; the person who checks
//! out becomes the Stripe customer, and the webhook keeps our subscription row
//! in sync so the UI can show the real state.
//!
//! Money never flows through this process except through Stripe's hosted
//! Checkout and its signed webhooks. When the keys are not configured every
//! endpoint answers `not_configured` instead of half-working.

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{api::auth::require_auth, error::ApiError, state::AppState};

type HmacSha256 = Hmac<Sha256>;

/// Signature window Stripe allows for webhook retries (seconds).
const WEBHOOK_TOLERANCE_SECONDS: i64 = 300;
/// Stripe API version pinned for the requests this module makes.
const STRIPE_API_VERSION: &str = "2025-10-29.clover";

#[derive(Clone)]
pub struct BillingConfig {
    pub secret_key: Option<String>,
    pub webhook_secret: Option<String>,
    pub price_monthly: Option<String>,
    pub success_url: String,
    pub cancel_url: String,
    pub http: reqwest::Client,
}

impl BillingConfig {
    /// Builds the config from the environment. Missing keys stay `None`; the
    /// endpoints report `not_configured` rather than failing at startup.
    pub fn from_env() -> Self {
        Self {
            secret_key: std::env::var("KEPLER_BILLING_SECRET_KEY")
                .ok()
                .filter(|v| !v.is_empty()),
            webhook_secret: std::env::var("KEPLER_BILLING_WEBHOOK_SECRET")
                .ok()
                .filter(|v| !v.is_empty()),
            price_monthly: std::env::var("KEPLER_BILLING_PRICE_MONTHLY")
                .ok()
                .filter(|v| !v.is_empty()),
            success_url: std::env::var("KEPLER_BILLING_SUCCESS_URL")
                .unwrap_or_else(|_| "https://kepler.studiocentos.com/billing".to_string()),
            cancel_url: std::env::var("KEPLER_BILLING_CANCEL_URL")
                .unwrap_or_else(|_| "https://kepler.studiocentos.com/settings".to_string()),
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(20))
                .build()
                .unwrap_or_default(),
        }
    }

    /// Everything needed to start a checkout must be present.
    fn checkout_ready(&self) -> bool {
        self.secret_key.is_some()
            && self.price_monthly.is_some()
            && !self.success_url.is_empty()
            && !self.cancel_url.is_empty()
    }
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

#[derive(Debug, serde::Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutResponse {
    /// Redirect the browser to Stripe's hosted Checkout page.
    pub checkout_url: String,
    /// The session id, kept so support can match it with Stripe's dashboard.
    pub session_id: String,
}

#[derive(Debug, serde::Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutRequest {
    /// Organization to bill. The caller must be an owner or admin of it.
    pub organization_id: Uuid,
}

#[derive(Debug, serde::Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BillingSubscription {
    pub organization_id: Uuid,
    /// "inactive", "trialing", "active", "past_due", "unpaid", "canceled".
    pub status: String,
    pub current_period_end: Option<DateTime<Utc>>,
    pub cancel_at_period_end: bool,
    pub price_id: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, serde::Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BillingInvoice {
    pub id: String,
    pub status: String,
    /// Amount paid or due in the invoice currency.
    pub amount: i64,
    pub currency: String,
    pub hosted_url: Option<String>,
    pub paid_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, serde::Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BillingView {
    pub plan: BillingPlan,
    pub subscription: Option<BillingSubscription>,
    pub invoices: Vec<BillingInvoice>,
}

#[derive(Debug, serde::Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BillingPlan {
    pub name: &'static str,
    /// Price in the smallest unit of the currency.
    pub amount: i64,
    pub currency: &'static str,
    pub interval: &'static str,
}

impl Default for BillingPlan {
    fn default() -> Self {
        Self {
            name: "Kepler Pro",
            amount: 3_900,
            currency: "EUR",
            interval: "month",
        }
    }
}

#[derive(Debug, serde::Serialize, ToSchema)]
pub struct WebhookResponse {
    pub received: bool,
    pub duplicate: bool,
}

fn webhook_error(status: StatusCode, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({"error": {"message": message}})),
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// Stripe signature verification (pure, no network)
// ---------------------------------------------------------------------------

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn timing_safe_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Verifies Stripe's `Stripe-Signature` header: `t=<unix>,v1=<hmac>`, where the
/// HMAC-SHA256 covers `"<t>.<raw body>"`. Older signatures may carry several
/// `v1=` values (key rotation); any one of them that matches within the
/// tolerance window passes. Returns `Ok(())` when the event is authentic.
pub fn verify_stripe_signature(
    secret: &str,
    header: &str,
    body: &[u8],
    now: DateTime<Utc>,
) -> Result<(), String> {
    let mut timestamp: Option<i64> = None;
    let mut signatures: Vec<&str> = Vec::new();
    for part in header.split(',') {
        let part = part.trim();
        if let Some(value) = part.strip_prefix("t=") {
            match value.parse::<i64>() {
                Ok(value) => timestamp = Some(value),
                Err(_) => return Err("malformed timestamp".to_string()),
            }
        } else if let Some(value) = part.strip_prefix("v1=") {
            signatures.push(value);
        }
    }
    let timestamp = timestamp.ok_or_else(|| "missing timestamp".to_string())?;
    if signatures.is_empty() {
        return Err("missing v1 signature".to_string());
    }
    let age = (now.timestamp() - timestamp).abs();
    if age > WEBHOOK_TOLERANCE_SECONDS {
        return Err(format!(
            "timestamp outside the {WEBHOOK_TOLERANCE_SECONDS}s window"
        ));
    }
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|error| format!("invalid key: {error}"))?;
    mac.update(format!("{timestamp}.").as_bytes());
    mac.update(body);
    let expected = hex_encode(&mac.finalize().into_bytes());
    for candidate in signatures {
        if timing_safe_eq(&expected, candidate) {
            return Ok(());
        }
    }
    Err("no v1 signature matches".to_string())
}

// ---------------------------------------------------------------------------
// Webhook event parsing (pure, tolerant of fields Stripe adds later)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StripeEvent {
    CheckoutCompleted {
        event_id: String,
        organization_id: Option<Uuid>,
        session_id: String,
        subscription_id: Option<String>,
        customer: Option<String>,
    },
    SubscriptionChanged {
        event_id: String,
        subscription_id: String,
        customer: Option<String>,
        status: String,
        current_period_end: Option<i64>,
        cancel_at_period_end: bool,
        price_id: Option<String>,
        organization_id: Option<Uuid>,
    },
    InvoiceChanged {
        event_id: String,
        invoice_id: String,
        subscription_id: Option<String>,
        status: String,
        amount: i64,
        currency: String,
        hosted_url: Option<String>,
        period_end: Option<i64>,
    },
    Ignored,
}

fn object_metadata(value: &serde_json::Value) -> serde_json::Map<String, serde_json::Value> {
    value
        .get("metadata")
        .and_then(|m| m.as_object())
        .cloned()
        .unwrap_or_default()
}

fn metadata_org_id(metadata: &serde_json::Map<String, serde_json::Value>) -> Option<Uuid> {
    let raw = metadata.get("organization_id")?.as_str()?;
    Uuid::parse_str(raw).ok()
}

/// Maps a Stripe event onto the shape this module cares about. Unknown event
/// types and unusable payloads collapse to `Ignored` so the webhook stays
/// 200 and Stripe stops retrying.
pub fn parse_stripe_event(raw: &serde_json::Value) -> Result<StripeEvent, String> {
    let event_id = raw
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "event id missing".to_string())?
        .to_string();
    let event_type = raw
        .get("type")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "event type missing".to_string())?;
    let object = raw
        .get("data")
        .and_then(|d| d.get("object"))
        .cloned()
        .unwrap_or(serde_json::Value::Null);

    match event_type {
        "checkout.session.completed" => {
            let session_id = object
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let organization_id = metadata_org_id(&object_metadata(&object)).or_else(|| {
                object
                    .get("client_reference_id")
                    .and_then(|v| v.as_str())
                    .and_then(|s| Uuid::parse_str(s).ok())
            });
            Ok(StripeEvent::CheckoutCompleted {
                event_id,
                organization_id,
                session_id,
                subscription_id: object
                    .get("subscription")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                customer: object
                    .get("customer")
                    .and_then(|v| v.as_str())
                    .map(String::from),
            })
        }
        "customer.subscription.created" | "customer.subscription.updated" => {
            let subscription_id = object
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "subscription id missing".to_string())?
                .to_string();
            let status = object
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("incomplete")
                .to_string();
            let price_id = object
                .get("items")
                .and_then(|i| i.get("data"))
                .and_then(|d| d.as_array())
                .and_then(|a| a.first())
                .and_then(|p| p.get("price"))
                .and_then(|p| p.get("id"))
                .and_then(|v| v.as_str())
                .map(String::from);
            let organization_id = metadata_org_id(&object_metadata(&object));
            Ok(StripeEvent::SubscriptionChanged {
                event_id,
                subscription_id,
                customer: object
                    .get("customer")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                status,
                current_period_end: object.get("current_period_end").and_then(|v| v.as_i64()),
                cancel_at_period_end: object
                    .get("cancel_at_period_end")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                price_id,
                organization_id,
            })
        }
        "customer.subscription.deleted" => {
            // The subscription row is found by id and marked canceled.
            let subscription_id = object
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "subscription id missing".to_string())?
                .to_string();
            Ok(StripeEvent::SubscriptionChanged {
                event_id,
                subscription_id,
                customer: object
                    .get("customer")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                status: "canceled".to_string(),
                current_period_end: None,
                cancel_at_period_end: true,
                price_id: None,
                organization_id: None,
            })
        }
        "invoice.paid" | "invoice.payment_failed" => {
            let invoice_id = object
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "invoice id missing".to_string())?
                .to_string();
            let status = if event_type == "invoice.paid" {
                "paid"
            } else {
                "open"
            };
            let amount = object
                .get("amount_paid")
                .and_then(|v| v.as_i64())
                .or_else(|| object.get("amount_due").and_then(|v| v.as_i64()))
                .unwrap_or(0);
            Ok(StripeEvent::InvoiceChanged {
                event_id,
                invoice_id,
                subscription_id: object
                    .get("subscription")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from),
                status: status.to_string(),
                amount,
                currency: object
                    .get("currency")
                    .and_then(|v| v.as_str())
                    .unwrap_or("eur")
                    .to_lowercase(),
                hosted_url: object
                    .get("hosted_invoice_url")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                period_end: object.get("period_end").and_then(|v| v.as_i64()),
            })
        }
        _ => Ok(StripeEvent::Ignored),
    }
}

/// Stripe subscription statuses mapped onto the CHECK list of
/// `billing_subscriptions.status`.
pub fn map_subscription_status(stripe_status: &str) -> &'static str {
    match stripe_status {
        "trialing" => "trialing",
        "active" => "active",
        "past_due" => "past_due",
        "unpaid" => "unpaid",
        "canceled" => "canceled",
        // incomplete, incomplete_expired, paused: nothing is running.
        _ => "inactive",
    }
}

// ---------------------------------------------------------------------------
// Store: subscription and invoice rows
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)] // Store boundary mirrors the persisted columns.
pub async fn upsert_subscription_for_organization(
    pool: &PgPool,
    organization_id: Uuid,
    subscription_id: &str,
    customer: Option<&str>,
    stripe_status: &str,
    current_period_end: Option<i64>,
    cancel_at_period_end: bool,
    price_id: Option<&str>,
) -> Result<(), sqlx::Error> {
    let status = map_subscription_status(stripe_status);
    let period_end = current_period_end
        .and_then(|secs| DateTime::from_timestamp(secs, 0))
        .map(|dt| dt.with_timezone(&Utc));
    sqlx::query(
        "INSERT INTO billing_subscriptions
            (organization_id, stripe_subscription_id, stripe_customer_id, status,
             current_period_end, cancel_at_period_end, price_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (organization_id) DO UPDATE SET
            stripe_subscription_id = EXCLUDED.stripe_subscription_id,
            stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, billing_subscriptions.stripe_customer_id),
            status = EXCLUDED.status,
            current_period_end = COALESCE(EXCLUDED.current_period_end, billing_subscriptions.current_period_end),
            cancel_at_period_end = EXCLUDED.cancel_at_period_end,
            price_id = COALESCE(EXCLUDED.price_id, billing_subscriptions.price_id),
            updated_at = now()",
    )
    .bind(organization_id)
    .bind(subscription_id)
    .bind(customer)
    .bind(status)
    .bind(period_end)
    .bind(cancel_at_period_end)
    .bind(price_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Finds the organization a subscription event belongs to, when the event does
/// not carry it: first by subscription id, then by customer id.
pub async fn organization_for_subscription(
    pool: &PgPool,
    subscription_id: Option<&str>,
    customer: Option<&str>,
) -> Result<Option<Uuid>, sqlx::Error> {
    if let Some(subscription_id) = subscription_id {
        let found: Option<(Uuid,)> = sqlx::query_as(
            "SELECT organization_id FROM billing_subscriptions WHERE stripe_subscription_id = $1",
        )
        .bind(subscription_id)
        .fetch_optional(pool)
        .await?;
        if let Some((organization_id,)) = found {
            return Ok(Some(organization_id));
        }
    }
    if let Some(customer) = customer {
        let found: Option<(Uuid,)> = sqlx::query_as(
            "SELECT organization_id FROM billing_subscriptions WHERE stripe_customer_id = $1",
        )
        .bind(customer)
        .fetch_optional(pool)
        .await?;
        if let Some((organization_id,)) = found {
            return Ok(Some(organization_id));
        }
    }
    Ok(None)
}

pub async fn set_subscription_status(
    pool: &PgPool,
    subscription_id: &str,
    stripe_status: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE billing_subscriptions SET status = $2, updated_at = now()
          WHERE stripe_subscription_id = $1",
    )
    .bind(subscription_id)
    .bind(map_subscription_status(stripe_status))
    .execute(pool)
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)] // Store boundary mirrors the persisted columns.
pub async fn upsert_invoice(
    pool: &PgPool,
    organization_id: Uuid,
    invoice_id: &str,
    subscription_id: Option<&str>,
    status: &str,
    amount: i64,
    currency: &str,
    hosted_url: Option<&str>,
    period_end: Option<i64>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO billing_invoices
            (organization_id, stripe_invoice_id, stripe_subscription_id, status,
             amount, currency, hosted_url, period_end, paid_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $4 = 'paid' THEN now() END)
         ON CONFLICT (stripe_invoice_id) DO UPDATE SET
            status = EXCLUDED.status,
            amount = EXCLUDED.amount,
            currency = EXCLUDED.currency,
            hosted_url = COALESCE(EXCLUDED.hosted_url, billing_invoices.hosted_url),
            period_end = COALESCE(EXCLUDED.period_end, billing_invoices.period_end),
            paid_at = CASE
                WHEN EXCLUDED.status = 'paid' THEN COALESCE(billing_invoices.paid_at, now())
                ELSE billing_invoices.paid_at
            END",
    )
    .bind(organization_id)
    .bind(invoice_id)
    .bind(subscription_id)
    .bind(status)
    .bind(amount)
    .bind(currency)
    .bind(hosted_url)
    .bind(period_end)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn record_webhook_delivery(
    pool: &PgPool,
    event_id: &str,
    event_type: &str,
    status: &str,
    error: Option<&str>,
) -> Result<bool, sqlx::Error> {
    // ON CONFLICT DO NOTHING reports the row count: zero means we already
    // saw this event, so the effect must not run twice.
    let inserted = sqlx::query(
        "INSERT INTO billing_webhook_events (stripe_event_id, event_type, status, error)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
    )
    .bind(event_id)
    .bind(event_type)
    .bind(status)
    .bind(error)
    .execute(pool)
    .await?;
    Ok(inserted.rows_affected() > 0)
}

pub async fn billing_view(
    pool: &PgPool,
    organization_id: Uuid,
) -> Result<BillingView, sqlx::Error> {
    let subscription = sqlx::query_as::<
        _,
        (
            String,
            Option<DateTime<Utc>>,
            bool,
            Option<String>,
            DateTime<Utc>,
        ),
    >(
        "SELECT status, current_period_end, cancel_at_period_end, price_id, updated_at
           FROM billing_subscriptions WHERE organization_id = $1",
    )
    .bind(organization_id)
    .fetch_optional(pool)
    .await?
    .map(
        |(status, current_period_end, cancel_at_period_end, price_id, updated_at)| {
            BillingSubscription {
                organization_id,
                status,
                current_period_end,
                cancel_at_period_end,
                price_id,
                updated_at,
            }
        },
    );
    let invoices = sqlx::query_as::<
        _,
        (
            String,
            String,
            i64,
            String,
            Option<String>,
            Option<DateTime<Utc>>,
            DateTime<Utc>,
        ),
    >(
        "SELECT id, status, amount, currency, hosted_url, paid_at, created_at
           FROM billing_invoices WHERE organization_id = $1
          ORDER BY created_at DESC LIMIT 24",
    )
    .bind(organization_id)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(
        |(id, status, amount, currency, hosted_url, paid_at, created_at)| BillingInvoice {
            id,
            status,
            amount,
            currency,
            hosted_url,
            paid_at,
            created_at,
        },
    )
    .collect();
    Ok(BillingView {
        plan: BillingPlan::default(),
        subscription,
        invoices,
    })
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

/// GET `/api/v1/billing`: the organization's plan, subscription and invoices.
#[utoipa::path(
    get,
    path = "/api/v1/billing",
    tag = "billing",
    responses(
        (status = 200, description = "Billing state", body = BillingView),
        (status = 401, description = "Unauthorized", body = ApiError),
    )
)]
pub async fn get_billing(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<BillingView>, ApiError> {
    let context = require_auth(&state, &headers).await?;
    let view = billing_view(&state.db, context.organization.id)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(view))
}

/// POST `/api/v1/billing/checkout`: creates a Stripe Checkout session for the
/// organization and returns the URL the browser must open. Only owners and
/// admins may start it.
#[utoipa::path(
    post,
    path = "/api/v1/billing/checkout",
    tag = "billing",
    request_body = CheckoutRequest,
    responses(
        (status = 200, description = "Checkout session", body = CheckoutResponse),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Not an owner or admin", body = ApiError),
        (status = 501, description = "Billing not configured", body = ApiError),
    )
)]
pub async fn create_checkout(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CheckoutRequest>,
) -> Result<Json<CheckoutResponse>, ApiError> {
    let context = require_auth(&state, &headers).await?;
    let config = &state.billing;
    if !config.checkout_ready() {
        return Err(ApiError::not_configured("billing keys are not configured"));
    }
    if !context.role.can_manage_members() {
        return Err(ApiError::forbidden(
            "only owners and admins can manage billing",
        ));
    }
    if payload.organization_id != context.organization.id {
        return Err(ApiError::forbidden("not a member of this organization"));
    }

    let form: Vec<(&str, String)> = vec![
        ("mode", "subscription".to_string()),
        ("success_url", config.success_url.clone()),
        ("cancel_url", config.cancel_url.clone()),
        (
            "line_items[0][price]",
            config.price_monthly.clone().unwrap_or_default(),
        ),
        ("line_items[0][quantity]", "1".to_string()),
        ("client_reference_id", payload.organization_id.to_string()),
        (
            "metadata[organization_id]",
            payload.organization_id.to_string(),
        ),
        (
            "subscription_data[metadata][organization_id]",
            payload.organization_id.to_string(),
        ),
    ];
    let response = config
        .http
        .post("https://api.stripe.com/v1/checkout/sessions")
        .bearer_auth(config.secret_key.clone().unwrap_or_default())
        .header("Stripe-Version", STRIPE_API_VERSION)
        .form(&form)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            tracing::error!(%error, "stripe checkout request failed");
            return Err(ApiError::internal(error));
        }
    };
    let status = response.status();
    let body: serde_json::Value = response.json().await.unwrap_or_default();
    if !status.is_success() {
        let message = body
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .unwrap_or("stripe rejected the checkout")
            .to_string();
        tracing::error!(%status, message, "stripe checkout failed");
        return Err(ApiError::internal(message));
    }
    let session_id = body
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let checkout_url = body
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    crate::audit::audit_best_effort(
        &state.db,
        payload.organization_id,
        crate::audit::NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "billing.checkout_started".to_string(),
            resource_type: "organization".to_string(),
            resource_id: Some(payload.organization_id.to_string()),
            outcome: "success",
            details: format!("stripe checkout session {session_id}"),
        },
    )
    .await;
    Ok(Json(CheckoutResponse {
        checkout_url,
        session_id,
    }))
}

/// POST `/api/v1/billing/webhook`: Stripe's signed callback. Verifies the
/// signature, ignores duplicates, and applies the effect of the event.
#[utoipa::path(
    post,
    path = "/api/v1/billing/webhook",
    tag = "billing",
    request_body(content = serde_json::Value, description = "Raw Stripe event"),
    responses(
        (status = 200, description = "Event accepted", body = WebhookResponse),
        (status = 401, description = "Bad signature"),
        (status = 503, description = "Webhook not configured"),
    )
)]
pub async fn stripe_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: String,
) -> Response {
    let config = &state.billing;
    let Some(secret) = &config.webhook_secret else {
        // Fail closed: without a secret we cannot prove the event came from
        // Stripe, and a forged webhook would flip billing state. 503 so
        // Stripe retries once the key is configured.
        return webhook_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "webhook secret not configured",
        );
    };
    let header = match headers.get("stripe-signature") {
        Some(header) => header.to_str().unwrap_or_default(),
        None => {
            return webhook_error(StatusCode::UNAUTHORIZED, "missing stripe-signature header");
        }
    };
    if let Err(reason) = verify_stripe_signature(secret, header, body.as_bytes(), Utc::now()) {
        tracing::warn!(reason, "rejected stripe webhook");
        return webhook_error(StatusCode::UNAUTHORIZED, "bad signature");
    }
    let raw: serde_json::Value = match serde_json::from_str(&body) {
        Ok(raw) => raw,
        Err(error) => {
            tracing::warn!(%error, "stripe webhook body is not JSON");
            return webhook_error(StatusCode::BAD_REQUEST, "body is not JSON");
        }
    };
    let event_type = raw
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let event_id = raw
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    // Dedupe first: a retried delivery must not apply its effect twice.
    let fresh = record_webhook_delivery(&state.db, &event_id, &event_type, "received", None)
        .await
        .unwrap_or(false);
    if !fresh {
        return Json(WebhookResponse {
            received: true,
            duplicate: true,
        })
        .into_response();
    }
    let event = match parse_stripe_event(&raw) {
        Ok(event) => event,
        Err(reason) => {
            tracing::warn!(reason, "unusable stripe event");
            return Json(WebhookResponse {
                received: true,
                duplicate: false,
            })
            .into_response();
        }
    };
    if let Err(error) = apply_event(&state.db, event).await {
        tracing::error!(%error, "stripe webhook effect failed");
    }
    Json(WebhookResponse {
        received: true,
        duplicate: false,
    })
    .into_response()
}

async fn apply_event(pool: &PgPool, event: StripeEvent) -> Result<(), String> {
    match event {
        StripeEvent::Ignored => Ok(()),
        StripeEvent::CheckoutCompleted {
            organization_id,
            session_id,
            subscription_id,
            customer,
            ..
        } => {
            let Some(organization_id) = organization_id else {
                tracing::warn!(session_id, "checkout event without organization id");
                return Ok(());
            };
            // The subscription id from the event wins; the session id is only
            // a placeholder so the row is unique until the subscription
            // events arrive.
            let subscription_id = subscription_id.unwrap_or(session_id);
            upsert_subscription_for_organization(
                pool,
                organization_id,
                &subscription_id,
                customer.as_deref(),
                "active",
                None,
                false,
                None,
            )
            .await
            .map_err(|e| e.to_string())
        }
        StripeEvent::SubscriptionChanged {
            subscription_id,
            customer,
            status,
            current_period_end,
            cancel_at_period_end,
            price_id,
            organization_id,
            ..
        } => {
            let organization_id = match organization_id {
                Some(id) => Some(id),
                None => {
                    organization_for_subscription(pool, Some(&subscription_id), customer.as_deref())
                        .await
                        .map_err(|e| e.to_string())?
                }
            };
            let Some(organization_id) = organization_id else {
                tracing::warn!(%subscription_id, "subscription event for unknown organization");
                return Ok(());
            };
            upsert_subscription_for_organization(
                pool,
                organization_id,
                &subscription_id,
                customer.as_deref(),
                &status,
                current_period_end,
                cancel_at_period_end,
                price_id.as_deref(),
            )
            .await
            .map_err(|e| e.to_string())
        }
        StripeEvent::InvoiceChanged {
            invoice_id,
            subscription_id,
            status,
            amount,
            currency,
            hosted_url,
            period_end,
            ..
        } => {
            let Some(organization_id) =
                organization_for_subscription(pool, subscription_id.as_deref(), None)
                    .await
                    .map_err(|e| e.to_string())?
            else {
                tracing::warn!(%invoice_id, "invoice for unknown subscription");
                return Ok(());
            };
            upsert_invoice(
                pool,
                organization_id,
                &invoice_id,
                subscription_id.as_deref(),
                &status,
                amount,
                &currency,
                hosted_url.as_deref(),
                period_end,
            )
            .await
            .map_err(|e| e.to_string())?;
            // A paid invoice keeps the subscription active; a failed one marks
            // it past due so the UI can show the real state.
            if let Some(subscription_id) = subscription_id.as_deref() {
                let stripe_status = if status == "paid" {
                    "active"
                } else {
                    "past_due"
                };
                set_subscription_status(pool, subscription_id, stripe_status)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        }
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn sign(secret: &str, timestamp: i64, body: &[u8]) -> String {
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("{timestamp}.").as_bytes());
        mac.update(body);
        hex_encode(&mac.finalize().into_bytes())
    }

    #[test]
    fn hex_encode_matches_known_values() {
        assert_eq!(hex_encode(&[]), "");
        assert_eq!(hex_encode(&[0x00, 0x0f, 0xa5]), "000fa5");
        assert_eq!(hex_encode(b"kepler"), "6b65706c6572");
    }

    #[test]
    fn signature_within_window_verifies() {
        let body = br#"{"id":"evt_1","type":"invoice.paid"}"#;
        let now = Utc.with_ymd_and_hms(2026, 12, 18, 12, 0, 0).unwrap();
        let timestamp = now.timestamp();
        let header = format!("t={timestamp},v1={}", sign("whsec_test", timestamp, body));
        assert!(verify_stripe_signature("whsec_test", &header, body, now).is_ok());
    }

    #[test]
    fn signature_wrong_secret_fails() {
        let body = br#"{"id":"evt_1"}"#;
        let now = Utc::now();
        let header = format!(
            "t={},v1={}",
            now.timestamp(),
            sign("other", now.timestamp(), body)
        );
        assert!(verify_stripe_signature("whsec_test", &header, body, now).is_err());
    }

    #[test]
    fn signature_tampered_body_fails() {
        let body = br#"{"amount":100}"#;
        let now = Utc::now();
        let header = format!(
            "t={},v1={}",
            now.timestamp(),
            sign("s", now.timestamp(), body)
        );
        assert!(verify_stripe_signature("s", &header, b"{\"amount\":999}", now).is_err());
    }

    #[test]
    fn signature_outside_window_fails() {
        let body = b"{}";
        let now = Utc::now();
        let old = now.timestamp() - 301;
        let header = format!("t={old},v1={}", sign("s", old, body));
        assert!(verify_stripe_signature("s", &header, body, now).is_err());
    }

    #[test]
    fn signature_missing_parts_fail() {
        let now = Utc::now();
        assert!(verify_stripe_signature("s", "", b"{}", now).is_err());
        assert!(
            verify_stripe_signature("s", &format!("t={}", now.timestamp()), b"{}", now).is_err(),
            "v1 signature required"
        );
        assert!(
            verify_stripe_signature(
                "s",
                &format!("v1={}", sign("s", now.timestamp(), b"{}")),
                b"{}",
                now
            )
            .is_err(),
            "timestamp required"
        );
    }

    #[test]
    fn signature_accepts_rotated_key_candidates() {
        let body = b"{}";
        let now = Utc::now();
        let stale = sign("old_secret", now.timestamp(), body);
        let fresh = sign("new_secret", now.timestamp(), body);
        let header = format!("t={},v1={stale},v1={fresh}", now.timestamp());
        assert!(verify_stripe_signature("new_secret", &header, body, now).is_ok());
    }

    #[test]
    fn parse_checkout_completed_carries_organization() {
        let raw = serde_json::json!({
            "id": "evt_1",
            "type": "checkout.session.completed",
            "data": {"object": {
                "id": "cs_test_1",
                "client_reference_id": "11111111-1111-1111-1111-111111111111",
                "subscription": "sub_1",
                "customer": "cus_1",
                "metadata": {"organization_id": "11111111-1111-1111-1111-111111111111"}
            }}
        });
        match parse_stripe_event(&raw).unwrap() {
            StripeEvent::CheckoutCompleted {
                event_id,
                organization_id,
                session_id,
                subscription_id,
                customer,
            } => {
                assert_eq!(event_id, "evt_1");
                assert_eq!(session_id, "cs_test_1");
                assert_eq!(
                    organization_id.unwrap().to_string(),
                    "11111111-1111-1111-1111-111111111111"
                );
                assert_eq!(subscription_id.as_deref(), Some("sub_1"));
                assert_eq!(customer.as_deref(), Some("cus_1"));
            }
            other => panic!("expected checkout, got {other:?}"),
        }
    }

    #[test]
    fn parse_subscription_event_carries_fields() {
        let raw = serde_json::json!({
            "id": "evt_2",
            "type": "customer.subscription.updated",
            "data": {"object": {
                "id": "sub_1",
                "customer": "cus_1",
                "status": "past_due",
                "current_period_end": 1767225600,
                "cancel_at_period_end": true,
                "items": {"data": [{"price": {"id": "price_1"}}]}
            }}
        });
        match parse_stripe_event(&raw).unwrap() {
            StripeEvent::SubscriptionChanged {
                subscription_id,
                status,
                current_period_end,
                cancel_at_period_end,
                price_id,
                ..
            } => {
                assert_eq!(subscription_id, "sub_1");
                assert_eq!(status, "past_due");
                assert_eq!(current_period_end, Some(1767225600));
                assert!(cancel_at_period_end);
                assert_eq!(price_id.as_deref(), Some("price_1"));
            }
            other => panic!("expected subscription, got {other:?}"),
        }
    }

    #[test]
    fn parse_subscription_deleted_is_canceled() {
        let raw = serde_json::json!({
            "id": "evt_5",
            "type": "customer.subscription.deleted",
            "data": {"object": {"id": "sub_1", "customer": "cus_1"}}
        });
        match parse_stripe_event(&raw).unwrap() {
            StripeEvent::SubscriptionChanged {
                subscription_id,
                status,
                cancel_at_period_end,
                ..
            } => {
                assert_eq!(subscription_id, "sub_1");
                assert_eq!(status, "canceled");
                assert!(cancel_at_period_end);
            }
            other => panic!("expected subscription, got {other:?}"),
        }
    }

    #[test]
    fn parse_invoice_paid_carries_amount() {
        let raw = serde_json::json!({
            "id": "evt_3",
            "type": "invoice.paid",
            "data": {"object": {
                "id": "in_1",
                "subscription": "sub_1",
                "amount_paid": 3900,
                "currency": "eur",
                "hosted_invoice_url": "https://invoice.stripe.com/i/test",
                "period_end": 1767225600
            }}
        });
        match parse_stripe_event(&raw).unwrap() {
            StripeEvent::InvoiceChanged {
                invoice_id,
                subscription_id,
                status,
                amount,
                currency,
                hosted_url,
                ..
            } => {
                assert_eq!(invoice_id, "in_1");
                assert_eq!(subscription_id.as_deref(), Some("sub_1"));
                assert_eq!(status, "paid");
                assert_eq!(amount, 3900);
                assert_eq!(currency, "eur");
                assert!(hosted_url.is_some());
            }
            other => panic!("expected invoice, got {other:?}"),
        }
    }

    #[test]
    fn unknown_events_are_ignored() {
        let raw = serde_json::json!({"id": "evt_4", "type": "customer.created"});
        assert_eq!(parse_stripe_event(&raw).unwrap(), StripeEvent::Ignored);
    }

    #[test]
    fn status_mapping_covers_stripe_states() {
        assert_eq!(map_subscription_status("trialing"), "trialing");
        assert_eq!(map_subscription_status("active"), "active");
        assert_eq!(map_subscription_status("past_due"), "past_due");
        assert_eq!(map_subscription_status("unpaid"), "unpaid");
        assert_eq!(map_subscription_status("canceled"), "canceled");
        assert_eq!(map_subscription_status("incomplete"), "inactive");
        assert_eq!(map_subscription_status("incomplete_expired"), "inactive");
        assert_eq!(map_subscription_status("paused"), "inactive");
    }
}
