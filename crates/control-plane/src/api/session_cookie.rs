//! The browser keeps its session in an `HttpOnly` cookie, so a page reload does not sign the person
//! out and no script can read the credential at rest (decision 0003).
//!
//! The cookie holds the same token a bearer client sends. This layer does two things and nothing else:
//!
//! - A request with no `Authorization` header but with the cookie gets the header added, so every route
//!   authenticates exactly as before. A request that can change something must also prove it comes from
//!   our own page: the `x-kepler-client` header (the client already sends it; a custom header is one a cross-site page cannot send
//!   without a CORS preflight that this server refuses) and, when the browser says so, a same-origin
//!   `Sec-Fetch-Site` or an `Origin` that matches `Host`.
//! - A successful sign-in sets the cookie; sign-out clears it.
//!
//! A request that carries `Authorization` is never touched, so API clients and the desktop app are
//! unchanged.

use axum::{
    body::Body,
    http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde_json::Value;

/// Over HTTPS the cookie takes the `__Host-` prefix: a browser then refuses one that carries a `Domain`
/// or comes from a plain-HTTP page, so a sibling site cannot plant a session of its own.
const COOKIE_NAME: &str = "kepler_session";
const SECURE_COOKIE_NAME: &str = "__Host-kepler_session";

fn cookie_name(secure: bool) -> &'static str {
    if secure {
        SECURE_COOKIE_NAME
    } else {
        COOKIE_NAME
    }
}
pub const CSRF_HEADER: &str = "x-kepler-client";
/// Matches the days a session lasts on the server after its last use.
const MAX_AGE_SECONDS: u64 = crate::auth::SESSION_DAYS as u64 * 24 * 60 * 60;
/// A sign-in answer is a few hundred bytes; anything bigger is not one.
const SIGN_IN_BODY_LIMIT: usize = 64 * 1024;

/// Routes whose success answer carries a new session token. The OIDC exchange is not one of them: it
/// sets the cookie itself, and only when the code was begun in the browser that spends it.
const SIGN_IN_PATHS: &[&str] = &[
    "/api/v1/auth/register",
    "/api/v1/auth/login",
    "/api/v1/auth/claim",
    "/api/v1/auth/accept-invite",
    "/api/v1/auth/google",
];
const SIGN_OUT_PATH: &str = "/api/v1/auth/logout";
const SESSION_PATH: &str = "/api/v1/auth/session";

fn changes_state(method: &Method) -> bool {
    !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
}

/// The value of the cookie `name` in a `Cookie` header, when it looks like a token of letters and
/// digits. Two cookies of that name mean someone planted one from another site, so there is none.
pub(crate) fn named_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let mut values = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|line| line.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .filter(|(found, _)| *found == name)
        .map(|(_, value)| value.trim());
    let first = values.next()?;
    if values.next().is_some() {
        return None;
    }
    Some(first.to_string()).filter(|value| {
        !value.is_empty() && value.len() <= 256 && value.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}

/// The session token in our cookie.
pub(crate) fn cookie_token(headers: &HeaderMap, secure: bool) -> Option<String> {
    named_cookie(headers, cookie_name(secure))
}

/// Whether a request that can change state comes from our own page.
pub(crate) fn from_own_page(headers: &HeaderMap) -> bool {
    if !headers.contains_key(CSRF_HEADER) {
        return false;
    }
    match headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
    {
        // `none` is a person typing the address; that is a GET, never a request that changes state.
        Some(site) => site == "same-origin",
        None => match headers
            .get(header::ORIGIN)
            .and_then(|value| value.to_str().ok())
        {
            None => true,
            Some(origin) => {
                let host = headers
                    .get(header::HOST)
                    .and_then(|value| value.to_str().ok());
                let origin_host = origin.split_once("://").map(|(_, rest)| rest);
                matches!((origin_host, host), (Some(a), Some(b)) if a.eq_ignore_ascii_case(b))
            }
        },
    }
}

/// Whether the cookie should be `Secure`: the proxy says the request came over HTTPS (first value of
/// `X-Forwarded-Proto`, as a chain of proxies lists them), or the operator says so.
pub(crate) fn over_https(headers: &HeaderMap) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .is_some_and(|proto| proto.trim().eq_ignore_ascii_case("https"))
        || matches!(
            std::env::var("KEPLER_COOKIE_SECURE").as_deref(),
            Ok("true") | Ok("1")
        )
}

pub(crate) fn set_cookie(token: &str, secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{name}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={MAX_AGE_SECONDS}{secure}",
        name = cookie_name(!secure.is_empty())
    ))
    .expect("a token of letters and digits is a valid header value")
}

fn clear_cookie(secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0{secure}",
        name = cookie_name(!secure.is_empty())
    ))
    .expect("a fixed cookie is a valid header value")
}

pub async fn session_cookie(mut request: Request<Body>, next: Next) -> Response {
    let path = request.uri().path().to_string();
    let secure = over_https(request.headers());
    // The session the cookie carried, so a reload that restores it can renew the cookie's age.
    let mut cookie_session: Option<String> = None;

    if !request.headers().contains_key(header::AUTHORIZATION) {
        if let Some(token) = cookie_token(request.headers(), secure) {
            cookie_session = Some(token.clone());
            if changes_state(request.method()) && !from_own_page(request.headers()) {
                return (
                    StatusCode::FORBIDDEN,
                    axum::Json(serde_json::json!({
                        "error": "This request did not come from the Kepler page"
                    })),
                )
                    .into_response();
            }
            if let Ok(value) = HeaderValue::from_str(&format!("Bearer {token}")) {
                request.headers_mut().insert(header::AUTHORIZATION, value);
            }
        }
    }

    let mut response = next.run(request).await;

    if path == SIGN_OUT_PATH {
        // Cleared only when the session really ended; a failed sign-out keeps the person signed in.
        if response.status().is_success() {
            response
                .headers_mut()
                .append(header::SET_COOKIE, clear_cookie(secure));
        }
        return response;
    }
    if path == SESSION_PATH {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        // The server pushed the session's end out when it found it valid: the cookie follows, so a
        // browser that comes back every few weeks is not signed out by the cookie's first date.
        if response.status().is_success() {
            if let Some(token) = cookie_session {
                response
                    .headers_mut()
                    .append(header::SET_COOKIE, set_cookie(&token, secure));
            }
        }
        return response;
    }
    if SIGN_IN_PATHS.contains(&path.as_str()) && response.status().is_success() {
        let (parts, body) = response.into_parts();
        let Ok(bytes) = axum::body::to_bytes(body, SIGN_IN_BODY_LIMIT).await else {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "sign-in answer too large",
            )
                .into_response();
        };
        let mut response = Response::from_parts(parts, Body::from(bytes.clone()));
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        let token = serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| {
                value
                    .get("token")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .filter(|token| !token.is_empty() && token.bytes().all(|b| b.is_ascii_alphanumeric()));
        if let Some(token) = token {
            response
                .headers_mut()
                .append(header::SET_COOKIE, set_cookie(&token, secure));
        }
        return response;
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(
                header::HeaderName::from_bytes(name.as_bytes()).expect("name"),
                HeaderValue::from_str(value).expect("value"),
            );
        }
        map
    }

    #[test]
    fn the_session_is_read_from_among_other_cookies() {
        let map = headers(&[("cookie", "theme=dark; kepler_session=abc123; other=1")]);
        assert_eq!(cookie_token(&map, false).as_deref(), Some("abc123"));
        assert_eq!(
            cookie_token(&headers(&[("cookie", "theme=dark")]), false),
            None
        );
        assert_eq!(
            cookie_token(&headers(&[("cookie", "kepler_session=")]), false),
            None
        );
    }

    #[test]
    fn a_cookie_that_is_not_a_plain_token_is_ignored() {
        // Nothing but letters and digits can reach the Authorization header we build from it.
        for value in ["a b", "a\"b", "a,b"] {
            let map = headers(&[("cookie", &format!("kepler_session={value}"))]);
            assert_eq!(cookie_token(&map, false), None, "{value}");
        }
    }

    #[test]
    fn two_cookies_of_that_name_mean_no_session() {
        // One of them was planted from a sibling site; neither is trusted.
        let planted = headers(&[("cookie", "kepler_session=aaa; kepler_session=bbb")]);
        assert_eq!(cookie_token(&planted, false), None);
        let split = headers(&[
            ("cookie", "kepler_session=aaa"),
            ("cookie", "kepler_session=bbb"),
        ]);
        assert_eq!(cookie_token(&split, false), None);
    }

    #[test]
    fn over_https_only_the_host_prefixed_cookie_counts() {
        let plain = headers(&[("cookie", "kepler_session=abc")]);
        assert_eq!(
            cookie_token(&plain, true),
            None,
            "a plain cookie is not accepted over HTTPS"
        );
        let prefixed = headers(&[("cookie", "__Host-kepler_session=abc")]);
        assert_eq!(cookie_token(&prefixed, true).as_deref(), Some("abc"));
        assert_eq!(cookie_token(&prefixed, false), None);
        assert!(set_cookie("abc", true)
            .to_str()
            .expect("text")
            .starts_with("__Host-kepler_session=abc;"));
    }

    #[test]
    fn a_chain_of_proxies_is_read_by_its_first_value() {
        assert!(over_https(&headers(&[(
            "x-forwarded-proto",
            "https, http"
        )])));
        assert!(over_https(&headers(&[("x-forwarded-proto", " HTTPS ")])));
        assert!(!over_https(&headers(&[(
            "x-forwarded-proto",
            "http, https"
        )])));
    }

    #[test]
    fn a_state_change_needs_the_custom_header() {
        assert!(!from_own_page(&headers(&[(
            "sec-fetch-site",
            "same-origin"
        )])));
        assert!(from_own_page(&headers(&[
            ("x-kepler-client", "1"),
            ("sec-fetch-site", "same-origin")
        ])));
    }

    #[test]
    fn a_cross_site_request_is_refused_even_with_the_header() {
        assert!(!from_own_page(&headers(&[
            ("x-kepler-client", "1"),
            ("sec-fetch-site", "cross-site")
        ])));
        assert!(!from_own_page(&headers(&[
            ("x-kepler-client", "1"),
            ("sec-fetch-site", "same-site")
        ])));
        assert!(!from_own_page(&headers(&[
            ("x-kepler-client", "1"),
            ("sec-fetch-site", "none")
        ])));
        assert!(!from_own_page(&headers(&[
            ("x-kepler-client", "1"),
            ("sec-fetch-site", "none")
        ])));
    }

    #[test]
    fn without_fetch_metadata_the_origin_must_match_the_host() {
        let ours = [("x-kepler-client", "1"), ("host", "kepler.test:3000")];
        assert!(from_own_page(&headers(&ours)));
        let mut matching = ours.to_vec();
        matching.push(("origin", "http://kepler.test:3000"));
        assert!(from_own_page(&headers(&matching)));
        let mut foreign = ours.to_vec();
        foreign.push(("origin", "http://evil.test"));
        assert!(!from_own_page(&headers(&foreign)));
    }

    #[test]
    fn the_cookie_cannot_be_read_by_a_script_or_sent_from_another_site() {
        let value = set_cookie("abc123", true);
        let text = value.to_str().expect("text");
        for part in [
            "HttpOnly",
            "SameSite=Strict",
            "Path=/",
            "Max-Age=2592000",
            "Secure",
        ] {
            assert!(text.contains(part), "{part} in {text}");
        }
        assert!(!set_cookie("abc123", false)
            .to_str()
            .expect("text")
            .contains("Secure"));
        assert!(clear_cookie(false)
            .to_str()
            .expect("text")
            .contains("Max-Age=0"));
    }
}
