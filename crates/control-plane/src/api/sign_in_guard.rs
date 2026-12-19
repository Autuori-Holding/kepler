//! Guessing a password or an invite token is slowed down, and every sign-in leaves a line in the
//! audit chain.
//!
//! One layer in front of the sign-in routes:
//!
//! - **Failures are counted, successes are not.** A wrong password, an unknown invite or an expired one
//!   counts against the address it came from and, for a login, against the account named in the body.
//!   Past the limit the answer is `429` with `Retry-After`, before the password is even checked, so
//!   the limit also stops the work of hashing. A good login clears the account's count.
//! - **Counts live in memory.** A restart forgets them, which is fine for a window of fifteen minutes,
//!   and no table or dependency is needed. The map is capped, so a flood of made-up names cannot grow it.
//! - **The address is the peer's**, or the last `X-Forwarded-For` entry when `KEPLER_TRUST_PROXY=true`
//!   (the entry our own proxy appended; the ones before it come from the client). Without that setting
//!   a proxy in front makes every person look like one address, so the account limit is the one that
//!   holds and the address limit is generous.
//! - **The audit line** is written for a sign-in, a refused sign-in of a known account and a blocked
//!   one. An unknown email has no organization to write into, so it is logged and not chained.

use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    extract::{ConnectInfo, State},
    http::{header, HeaderValue, Method, Request, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    audit::{audit_best_effort, NewAudit},
    state::AppState,
};

const WINDOW: Duration = Duration::from_secs(15 * 60);
const PER_ADDRESS: u32 = 30;
const PER_ACCOUNT: u32 = 8;
const MAX_KEYS: usize = 10_000;
const REQUEST_BODY_LIMIT: usize = 16 * 1024;
const RESPONSE_BODY_LIMIT: usize = 64 * 1024;

struct Route {
    path: &'static str,
    action: &'static str,
    counts_failures: bool,
}

const ROUTES: &[Route] = &[
    Route {
        path: "/api/v1/auth/login",
        action: "auth.login",
        counts_failures: true,
    },
    Route {
        path: "/api/v1/auth/claim",
        action: "auth.claim",
        counts_failures: true,
    },
    Route {
        path: "/api/v1/auth/accept-invite",
        action: "auth.accept_invite",
        counts_failures: true,
    },
    Route {
        path: "/api/v1/auth/oidc/exchange",
        action: "auth.oidc_exchange",
        counts_failures: true,
    },
    Route {
        path: "/api/v1/auth/register",
        action: "auth.register",
        counts_failures: false,
    },
];

const LOGIN_PATH: &str = "/api/v1/auth/login";

/// Failed attempts per key inside a window that starts at the first failure.
#[derive(Default)]
pub struct Failures {
    entries: Mutex<HashMap<String, (u32, Instant)>>,
}

impl Failures {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (u32, Instant)>> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Seconds until the key may try again, when it is over the limit.
    fn retry_after(&self, key: &str, limit: u32, now: Instant) -> Option<u64> {
        let entries = self.lock();
        let (count, started) = entries.get(key)?;
        let age = now.saturating_duration_since(*started);
        if age < WINDOW && *count >= limit {
            Some(WINDOW.saturating_sub(age).as_secs().max(1))
        } else {
            None
        }
    }

    fn record(&self, key: String, now: Instant) {
        let mut entries = self.lock();
        if entries.len() >= MAX_KEYS {
            entries.retain(|_, (_, started)| now.saturating_duration_since(*started) < WINDOW);
            if entries.len() >= MAX_KEYS && !entries.contains_key(&key) {
                return;
            }
        }
        let entry = entries.entry(key).or_insert((0, now));
        if now.saturating_duration_since(entry.1) >= WINDOW {
            *entry = (0, now);
        }
        entry.0 += 1;
    }

    fn clear(&self, key: &str) {
        self.lock().remove(key);
    }
}

fn trust_proxy() -> bool {
    std::env::var("KEPLER_TRUST_PROXY").is_ok_and(|value| value.eq_ignore_ascii_case("true"))
}

fn client_address(request: &Request<Body>) -> Option<String> {
    if trust_proxy() {
        let forwarded = request
            .headers()
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.rsplit(',').next())
            .and_then(|last| last.trim().parse::<IpAddr>().ok());
        if let Some(address) = forwarded {
            return Some(address.to_string());
        }
    }
    request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|peer| peer.0.ip().to_string())
}

fn too_many(wait: u64) -> Response {
    let minutes = wait.div_ceil(60);
    let mut response = (
        StatusCode::TOO_MANY_REQUESTS,
        axum::Json(serde_json::json!({
            "error": format!("Too many failed attempts. Try again in {minutes} minute(s)."),
        })),
    )
        .into_response();
    if let Ok(value) = HeaderValue::from_str(&wait.to_string()) {
        response.headers_mut().insert(header::RETRY_AFTER, value);
    }
    response
}

/// The organization, user and role of an account named by its email, when there is one.
async fn account_of(pool: &sqlx::PgPool, email: &str) -> Option<(Uuid, Uuid, String)> {
    sqlx::query_as::<_, (Uuid, Uuid, String)>(
        "SELECT m.organization_id, u.id, m.role::text \
         FROM users u JOIN memberships m ON m.user_id = u.id \
         WHERE lower(u.email) = lower($1) LIMIT 1",
    )
    .bind(email)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()
}

async fn write_audit(
    state: &AppState,
    action: &str,
    outcome: &'static str,
    email: &str,
    address: Option<&str>,
    reason: &str,
) {
    let Some((organization_id, user_id, role)) = account_of(&state.db, email).await else {
        tracing::warn!(action, reason, "a sign-in for an unknown account");
        return;
    };
    audit_best_effort(
        &state.db,
        organization_id,
        NewAudit {
            actor_user_id: Some(user_id),
            actor_email: email.to_string(),
            actor_role: role,
            action: action.to_string(),
            resource_type: "session".to_string(),
            resource_id: None,
            outcome,
            details: format!("ip={}; {reason}", address.unwrap_or("unknown")),
        },
    )
    .await;
}

pub async fn sign_in_guard(
    State((state, failures)): State<(AppState, Arc<Failures>)>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let path = request.uri().path().to_string();
    let Some(route) = ROUTES.iter().find(|route| route.path == path) else {
        return next.run(request).await;
    };
    if request.method() != Method::POST {
        return next.run(request).await;
    }

    let address = client_address(&request);
    let (request, email) = if path == LOGIN_PATH {
        let (parts, body) = request.into_parts();
        let Ok(bytes) = axum::body::to_bytes(body, REQUEST_BODY_LIMIT).await else {
            return StatusCode::PAYLOAD_TOO_LARGE.into_response();
        };
        let email = serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| {
                value
                    .get("email")
                    .and_then(Value::as_str)
                    .map(|email| email.trim().to_lowercase())
            })
            .filter(|email| !email.is_empty() && email.len() <= 254);
        (Request::from_parts(parts, Body::from(bytes)), email)
    } else {
        (request, None)
    };

    let address_key = address
        .as_ref()
        .map(|address| format!("{}:address:{address}", route.action));
    let account_key = email
        .as_ref()
        .map(|email| format!("{}:account:{email}", route.action));

    if route.counts_failures {
        let now = Instant::now();
        let blocked = [(&address_key, PER_ADDRESS), (&account_key, PER_ACCOUNT)]
            .into_iter()
            .filter_map(|(key, limit)| {
                key.as_ref()
                    .and_then(|key| failures.retry_after(key, limit, now))
            })
            .max();
        if let Some(wait) = blocked {
            if let Some(email) = &email {
                write_audit(
                    &state,
                    route.action,
                    "denied",
                    email,
                    address.as_deref(),
                    "blocked: too many failed attempts",
                )
                .await;
            }
            return too_many(wait);
        }
    }

    let response = next.run(request).await;
    let status = response.status();

    if route.counts_failures
        && matches!(
            status,
            StatusCode::UNAUTHORIZED
                | StatusCode::FORBIDDEN
                | StatusCode::NOT_FOUND
                | StatusCode::GONE
        )
    {
        let now = Instant::now();
        for key in [&address_key, &account_key].into_iter().flatten() {
            failures.record(key.clone(), now);
        }
        if let Some(email) = &email {
            write_audit(
                &state,
                route.action,
                "denied",
                email,
                address.as_deref(),
                "refused",
            )
            .await;
        }
        return response;
    }

    if !status.is_success() {
        return response;
    }
    if let Some(key) = &account_key {
        failures.clear(key);
    }

    // A success is written with the account the answer names, so claim and invite are covered too.
    let (parts, body) = response.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, RESPONSE_BODY_LIMIT).await else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            "sign-in answer too large",
        )
            .into_response();
    };
    if let Some(user) = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|value| value.get("user").cloned())
    {
        if let Some(email) = user.get("email").and_then(Value::as_str) {
            write_audit(
                &state,
                route.action,
                "success",
                email,
                address.as_deref(),
                "signed in",
            )
            .await;
        }
    }
    Response::from_parts(parts, Body::from(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_is_blocked_at_the_limit_and_free_after_the_window() {
        let failures = Failures::default();
        let start = Instant::now();
        for _ in 0..PER_ACCOUNT - 1 {
            failures.record("k".into(), start);
        }
        assert_eq!(failures.retry_after("k", PER_ACCOUNT, start), None);
        failures.record("k".into(), start);
        let wait = failures
            .retry_after("k", PER_ACCOUNT, start)
            .expect("blocked at the limit");
        assert!(wait > 0 && wait <= WINDOW.as_secs());
        assert_eq!(
            failures.retry_after("k", PER_ACCOUNT, start + WINDOW + Duration::from_secs(1)),
            None
        );
    }

    #[test]
    fn a_new_window_starts_after_the_old_one_ends() {
        let failures = Failures::default();
        let start = Instant::now();
        for _ in 0..PER_ACCOUNT {
            failures.record("k".into(), start);
        }
        let later = start + WINDOW + Duration::from_secs(1);
        failures.record("k".into(), later);
        assert_eq!(failures.retry_after("k", PER_ACCOUNT, later), None);
    }

    #[test]
    fn clearing_a_key_forgets_its_failures() {
        let failures = Failures::default();
        let now = Instant::now();
        for _ in 0..PER_ACCOUNT {
            failures.record("k".into(), now);
        }
        failures.clear("k");
        assert_eq!(failures.retry_after("k", PER_ACCOUNT, now), None);
    }

    #[test]
    fn the_map_never_grows_past_its_cap() {
        let failures = Failures::default();
        let now = Instant::now();
        for index in 0..MAX_KEYS + 50 {
            failures.record(format!("key-{index}"), now);
        }
        assert_eq!(failures.lock().len(), MAX_KEYS);
    }
}
