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

pub const COOKIE_NAME: &str = "kepler_session";
pub const CSRF_HEADER: &str = "x-kepler-client";
/// Matches the seven days a session lasts on the server.
const MAX_AGE_SECONDS: u64 = 7 * 24 * 60 * 60;
/// A sign-in answer is a few hundred bytes; anything bigger is not one.
const SIGN_IN_BODY_LIMIT: usize = 64 * 1024;

/// Routes whose success answer carries a new session token.
const SIGN_IN_PATHS: &[&str] = &[
    "/api/v1/auth/register",
    "/api/v1/auth/login",
    "/api/v1/auth/claim",
    "/api/v1/auth/accept-invite",
    "/api/v1/auth/google",
    "/api/v1/auth/oidc/exchange",
];
const SIGN_OUT_PATH: &str = "/api/v1/auth/logout";

fn changes_state(method: &Method) -> bool {
    !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
}

/// The value of our cookie in a `Cookie` header, when it looks like a session token.
pub(crate) fn cookie_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|line| line.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(name, _)| *name == COOKIE_NAME)
        .map(|(_, value)| value.trim().to_string())
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 256
                && value.bytes().all(|b| b.is_ascii_alphanumeric())
        })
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
        Some(site) => matches!(site, "same-origin" | "none"),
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

fn over_https(headers: &HeaderMap) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|proto| proto.eq_ignore_ascii_case("https"))
        || matches!(
            std::env::var("KEPLER_COOKIE_SECURE").as_deref(),
            Ok("true") | Ok("1")
        )
}

fn set_cookie(token: &str, secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{COOKIE_NAME}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={MAX_AGE_SECONDS}{secure}"
    ))
    .expect("a token of letters and digits is a valid header value")
}

fn clear_cookie(secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0{secure}"
    ))
    .expect("a fixed cookie is a valid header value")
}

pub async fn session_cookie(mut request: Request<Body>, next: Next) -> Response {
    let path = request.uri().path().to_string();
    let secure = over_https(request.headers());

    if !request.headers().contains_key(header::AUTHORIZATION) {
        if let Some(token) = cookie_token(request.headers()) {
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
        response
            .headers_mut()
            .append(header::SET_COOKIE, clear_cookie(secure));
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
        assert_eq!(cookie_token(&map).as_deref(), Some("abc123"));
        assert_eq!(cookie_token(&headers(&[("cookie", "theme=dark")])), None);
        assert_eq!(
            cookie_token(&headers(&[("cookie", "kepler_session=")])),
            None
        );
    }

    #[test]
    fn a_cookie_that_is_not_a_plain_token_is_ignored() {
        // Nothing but letters and digits can reach the Authorization header we build from it.
        assert_eq!(
            cookie_token(&headers(&[("cookie", "kepler_session=a b")])),
            None
        );
        assert_eq!(
            cookie_token(&headers(&[("cookie", "kepler_session=a\"b")])),
            None
        );
        assert_eq!(
            cookie_token(&headers(&[("cookie", "kepler_session=a,b")])),
            None
        );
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
            "Max-Age=604800",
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
