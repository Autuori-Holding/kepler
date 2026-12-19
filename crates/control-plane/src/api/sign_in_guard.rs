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
const MAX_KEYS: usize = 50_000;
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

/// Attempts per key inside a window that starts at the first one. A slot is taken before the handler
/// runs and given back unless the attempt failed, so a burst of parallel requests cannot all pass the
/// check before any of them is counted.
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

    /// Takes one slot on every key, or none: the seconds to wait when a key is full.
    fn reserve(&self, keys: &[(String, u32)], now: Instant) -> Result<(), u64> {
        let mut entries = self.lock();
        let mut wait = None;
        for (key, limit) in keys {
            if let Some((count, started)) = entries.get(key) {
                let age = now.saturating_duration_since(*started);
                if age < WINDOW && *count >= *limit {
                    let left = WINDOW.saturating_sub(age).as_secs().max(1);
                    wait = Some(wait.map_or(left, |current: u64| current.max(left)));
                }
            }
        }
        if let Some(wait) = wait {
            return Err(wait);
        }
        for (key, _) in keys {
            if entries.len() >= MAX_KEYS && !entries.contains_key(key) {
                entries.retain(|_, (_, started)| now.saturating_duration_since(*started) < WINDOW);
                if entries.len() >= MAX_KEYS {
                    // Still full of live windows: the oldest goes, so a new key is always counted.
                    if let Some(oldest) = entries
                        .iter()
                        .min_by_key(|(_, (_, started))| *started)
                        .map(|(key, _)| key.clone())
                    {
                        entries.remove(&oldest);
                    }
                }
            }
            let entry = entries.entry(key.clone()).or_insert((0, now));
            if now.saturating_duration_since(entry.1) >= WINDOW {
                *entry = (0, now);
            }
            entry.0 += 1;
        }
        Ok(())
    }

    /// Gives a slot back: the attempt did not fail.
    fn release(&self, key: &str) {
        let mut entries = self.lock();
        if let Some(entry) = entries.get_mut(key) {
            entry.0 = entry.0.saturating_sub(1);
            if entry.0 == 0 {
                entries.remove(key);
            }
        }
    }

    fn clear(&self, key: &str) {
        self.lock().remove(key);
    }
}

fn trust_proxy() -> bool {
    std::env::var("KEPLER_TRUST_PROXY").is_ok_and(|value| value.eq_ignore_ascii_case("true"))
}

fn is_private(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

/// An address as one key. An IPv6 client owns a whole /64, so the prefix is the key.
fn address_label(address: IpAddr) -> String {
    match address {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            let s = v6.segments();
            format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
        }
    }
}

/// The address a limit is counted against, when there is a trustworthy one.
///
/// With `KEPLER_TRUST_PROXY=true` it is the last `X-Forwarded-For` entry of the last header line (the
/// one our own proxy appended). Without it, it is the peer, except when a private peer sends forwarding
/// headers: that is a proxy nobody told us about, every person would look like one address, and one
/// person's failures would lock the others out. Then only the account limit applies.
fn client_address(request: &Request<Body>) -> Option<String> {
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|peer| peer.0.ip());
    if trust_proxy() {
        let forwarded = request
            .headers()
            .get_all("x-forwarded-for")
            .iter()
            .next_back()
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.rsplit(',').next())
            .map(str::trim)
            .and_then(|last| {
                last.parse::<IpAddr>()
                    .ok()
                    .or_else(|| last.parse::<SocketAddr>().ok().map(|socket| socket.ip()))
            });
        if let Some(address) = forwarded {
            return Some(address_label(address));
        }
    }
    let peer = peer?;
    let behind_a_proxy = ["x-forwarded-for", "x-forwarded-proto", "forwarded"]
        .iter()
        .any(|name| request.headers().contains_key(*name));
    if !trust_proxy() && behind_a_proxy && is_private(peer) {
        return None;
    }
    Some(address_label(peer))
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
         WHERE lower(u.email) = lower($1) ORDER BY m.organization_id LIMIT 1",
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

/// Writes the audit line without making the person wait for it. A refused sign-in answers as fast as
/// a refused one for an account that does not exist.
fn audit_later(
    state: &AppState,
    action: &'static str,
    outcome: &'static str,
    email: String,
    address: Option<String>,
    reason: &'static str,
) {
    let state = state.clone();
    tokio::spawn(async move {
        write_audit(&state, action, outcome, &email, address.as_deref(), reason).await;
    });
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

    // One slot per key is taken now and given back unless the attempt fails.
    let mut keys: Vec<(String, u32)> = Vec::new();
    let mut account_key = None;
    if route.counts_failures {
        if let Some(address) = &address {
            keys.push((format!("{}:address:{address}", route.action), PER_ADDRESS));
        }
        if let Some(email) = &email {
            let key = format!("{}:account:{email}", route.action);
            keys.push((key.clone(), PER_ACCOUNT));
            account_key = Some(key);
        }
        if let Err(wait) = failures.reserve(&keys, Instant::now()) {
            // One line per account and window: a flood of blocked requests must not flood the chain.
            if let (Some(email), Some(key)) = (&email, &account_key) {
                let once = (format!("logged:{key}"), 1);
                if failures.reserve(&[once], Instant::now()).is_ok() {
                    audit_later(
                        &state,
                        route.action,
                        "denied",
                        email.clone(),
                        address.clone(),
                        "blocked: too many failed attempts",
                    );
                }
            }
            return too_many(wait);
        }
    }

    let response = next.run(request).await;
    let status = response.status();

    let failed = matches!(
        status,
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND | StatusCode::GONE
    );
    if route.counts_failures && failed {
        if let Some(email) = &email {
            audit_later(
                &state,
                route.action,
                "denied",
                email.clone(),
                address.clone(),
                "refused",
            );
        }
        return response;
    }
    // Not a failure: the slots go back, and a good sign-in forgets the account's failures.
    for (key, _) in &keys {
        failures.release(key);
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
            audit_later(
                &state,
                route.action,
                "success",
                email.to_string(),
                address.clone(),
                "signed in",
            );
        }
    }
    Response::from_parts(parts, Body::from(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(name: &str, limit: u32) -> Vec<(String, u32)> {
        vec![(name.to_string(), limit)]
    }

    #[test]
    fn a_key_is_blocked_at_the_limit_and_free_after_the_window() {
        let failures = Failures::default();
        let start = Instant::now();
        for _ in 0..PER_ACCOUNT {
            assert!(failures.reserve(&key("k", PER_ACCOUNT), start).is_ok());
        }
        let wait = failures
            .reserve(&key("k", PER_ACCOUNT), start)
            .expect_err("blocked at the limit");
        assert!(wait > 0 && wait <= WINDOW.as_secs());
        let later = start + WINDOW + Duration::from_secs(1);
        assert!(failures.reserve(&key("k", PER_ACCOUNT), later).is_ok());
    }

    #[test]
    fn parallel_attempts_cannot_all_pass_before_any_is_counted() {
        let failures = Failures::default();
        let now = Instant::now();
        let passed = (0..100)
            .filter(|_| failures.reserve(&key("k", PER_ACCOUNT), now).is_ok())
            .count();
        assert_eq!(passed, PER_ACCOUNT as usize);
    }

    #[test]
    fn a_slot_given_back_is_free_again_and_a_blocked_key_takes_nothing() {
        let failures = Failures::default();
        let now = Instant::now();
        assert!(failures.reserve(&key("a", 1), now).is_ok());
        failures.release("a");
        assert!(failures.reserve(&key("a", 1), now).is_ok());
        // `a` is full, so a request that also names `b` takes nothing on `b`.
        let both = vec![("a".to_string(), 1), ("b".to_string(), 1)];
        assert!(failures.reserve(&both, now).is_err());
        assert!(failures.reserve(&key("b", 1), now).is_ok());
    }

    #[test]
    fn clearing_a_key_forgets_its_failures() {
        let failures = Failures::default();
        let now = Instant::now();
        for _ in 0..PER_ACCOUNT {
            assert!(failures.reserve(&key("k", PER_ACCOUNT), now).is_ok());
        }
        failures.clear("k");
        assert!(failures.reserve(&key("k", PER_ACCOUNT), now).is_ok());
    }

    #[test]
    fn a_full_map_drops_its_oldest_key_and_still_counts_the_new_one() {
        let failures = Failures::default();
        let start = Instant::now();
        for index in 0..MAX_KEYS {
            let at = start + Duration::from_millis(index as u64);
            assert!(failures
                .reserve(&key(&format!("key-{index}"), 1), at)
                .is_ok());
        }
        let now = start + Duration::from_secs(1);
        assert!(failures.reserve(&key("fresh", 1), now).is_ok());
        assert_eq!(failures.lock().len(), MAX_KEYS);
        assert!(failures.reserve(&key("fresh", 1), now).is_err(), "counted");
        assert!(
            failures.lock().get("key-0").is_none(),
            "the oldest was dropped"
        );
    }

    #[test]
    fn an_ipv6_client_is_counted_by_its_prefix() {
        let a: IpAddr = "2001:db8:1:2:aaaa::1".parse().expect("address");
        let b: IpAddr = "2001:db8:1:2:bbbb::9".parse().expect("address");
        let c: IpAddr = "2001:db8:1:3::1".parse().expect("address");
        assert_eq!(address_label(a), address_label(b));
        assert_ne!(address_label(a), address_label(c));
        assert_eq!(
            address_label("192.0.2.7".parse().expect("address")),
            "192.0.2.7"
        );
    }

    #[test]
    fn a_private_peer_that_forwards_is_a_proxy_nobody_told_us_about() {
        let mut request = Request::new(Body::empty());
        request.extensions_mut().insert(ConnectInfo(
            "10.0.0.5:4000".parse::<SocketAddr>().expect("peer"),
        ));
        assert_eq!(client_address(&request).as_deref(), Some("10.0.0.5"));
        request
            .headers_mut()
            .insert("x-forwarded-for", HeaderValue::from_static("203.0.113.9"));
        assert_eq!(
            client_address(&request),
            None,
            "one address for everyone: no address limit"
        );

        // A public peer that sends the header is only a client that sends a header.
        let mut direct = Request::new(Body::empty());
        direct.extensions_mut().insert(ConnectInfo(
            "198.51.100.4:4000".parse::<SocketAddr>().expect("peer"),
        ));
        direct
            .headers_mut()
            .insert("x-forwarded-for", HeaderValue::from_static("203.0.113.9"));
        assert_eq!(client_address(&direct).as_deref(), Some("198.51.100.4"));
    }
}
