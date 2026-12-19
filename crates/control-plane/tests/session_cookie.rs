//! The browser session lives in an HttpOnly cookie and survives a reload (decision 0003).
//!
//! Runs only with `KEPLER_TEST_DATABASE_URL`, like the other PostgreSQL tests.

use kepler_control_plane::{api, state::AppState};
use reqwest::{header, Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

struct Server {
    url: String,
    http: reqwest::Client,
}

struct Signed {
    token: String,
    cookie: String,
    set_cookie: String,
}

async fn server() -> Option<Server> {
    let database_url = std::env::var("KEPLER_TEST_DATABASE_URL").ok()?;
    let state = AppState::new(&database_url).await.expect("database");
    let router = api::router(state.clone()).with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(listener, router).await.expect("serve") });
    Some(Server {
        url,
        http: reqwest::Client::new(),
    })
}

impl Server {
    fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        self.http.request(method, format!("{}{path}", self.url))
    }

    async fn register(&self) -> Signed {
        let response = self
            .request(Method::POST, "/api/v1/auth/register")
            .json(&json!({
                "email": format!("cookie-{}@example.invalid", Uuid::new_v4()),
                "password": "kepler-test-pass"
            }))
            .send()
            .await
            .expect("register");
        assert_eq!(response.status(), StatusCode::CREATED);
        let set_cookie = response
            .headers()
            .get(header::SET_COOKIE)
            .expect("a sign-in sets the session cookie")
            .to_str()
            .expect("text")
            .to_string();
        let body: Value = response.json().await.expect("json");
        let cookie = set_cookie.split(';').next().expect("pair").to_string();
        Signed {
            token: body["token"].as_str().expect("token").to_string(),
            cookie,
            set_cookie,
        }
    }
}

#[tokio::test]
async fn signing_in_sets_an_http_only_strict_cookie_holding_the_session() {
    let Some(server) = server().await else { return };
    let signed = server.register().await;
    assert_eq!(signed.cookie, format!("kepler_session={}", signed.token));
    for part in ["HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=2592000"] {
        assert!(
            signed.set_cookie.contains(part),
            "{part} in {}",
            signed.set_cookie
        );
    }
    assert!(
        !signed.set_cookie.contains("Secure"),
        "plain http gets no Secure flag"
    );
}

#[tokio::test]
async fn a_reloaded_page_gets_its_session_back_from_the_cookie_alone() {
    let Some(server) = server().await else { return };
    let signed = server.register().await;

    let me = server
        .request(Method::GET, "/api/v1/auth/me")
        .header(header::COOKIE, &signed.cookie)
        .send()
        .await
        .expect("me");
    assert_eq!(me.status(), StatusCode::OK, "a read works with the cookie");

    let restored = server
        .request(Method::POST, "/api/v1/auth/session")
        .header(header::COOKIE, &signed.cookie)
        .header("x-kepler-client", "1")
        .send()
        .await
        .expect("restore");
    assert_eq!(restored.status(), StatusCode::OK);
    // A page that comes back renews the cookie's age along with the session's.
    let renewed = restored
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    assert!(renewed.starts_with(&signed.cookie), "{renewed}");
    assert!(renewed.contains("Max-Age=2592000"), "{renewed}");
    let body: Value = restored.json().await.expect("json");
    assert_eq!(body["token"], signed.token);
    assert!(body["user"]["email"].as_str().is_some());

    let none = server
        .request(Method::POST, "/api/v1/auth/session")
        .header("x-kepler-client", "1")
        .send()
        .await
        .expect("restore without a session");
    assert_eq!(none.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_cookie_cannot_change_anything_unless_the_request_comes_from_our_page() {
    let Some(server) = server().await else { return };
    let signed = server.register().await;
    let create = |extra: Option<(&'static str, &'static str)>| {
        let mut request = server
            .request(Method::POST, "/api/v1/projects")
            .header(header::COOKIE, &signed.cookie)
            .json(&json!({ "name": format!("cookie-{}", Uuid::new_v4()) }));
        if let Some((name, value)) = extra {
            request = request.header(name, value);
        }
        request
    };

    // No custom header: a form posted from another site looks like this.
    let bare = create(None).send().await.expect("bare");
    assert_eq!(bare.status(), StatusCode::FORBIDDEN);

    // The header alone is not enough when the browser says the request is cross-site.
    let cross = create(Some(("x-kepler-client", "1")))
        .header("sec-fetch-site", "cross-site")
        .send()
        .await
        .expect("cross");
    assert_eq!(cross.status(), StatusCode::FORBIDDEN);

    let ours = create(Some(("x-kepler-client", "1")))
        .header("sec-fetch-site", "same-origin")
        .send()
        .await
        .expect("ours");
    assert_eq!(ours.status(), StatusCode::CREATED);
}

#[tokio::test]
async fn a_bearer_client_needs_no_csrf_header_and_a_stale_cookie_does_not_override_it() {
    let Some(server) = server().await else { return };
    let signed = server.register().await;
    let response = server
        .request(Method::POST, "/api/v1/projects")
        .bearer_auth(&signed.token)
        .header(header::COOKIE, "kepler_session=deadbeef")
        .json(&json!({ "name": format!("bearer-{}", Uuid::new_v4()) }))
        .send()
        .await
        .expect("bearer");
    assert_eq!(response.status(), StatusCode::CREATED);
}

#[tokio::test]
async fn signing_out_clears_the_cookie_and_ends_the_session() {
    let Some(server) = server().await else { return };
    let signed = server.register().await;
    let out = server
        .request(Method::POST, "/api/v1/auth/logout")
        .header(header::COOKIE, &signed.cookie)
        .header("x-kepler-client", "1")
        .send()
        .await
        .expect("logout");
    assert_eq!(out.status(), StatusCode::NO_CONTENT);
    let cleared = out
        .headers()
        .get(header::SET_COOKIE)
        .expect("the cookie is cleared")
        .to_str()
        .expect("text");
    assert!(
        cleared.starts_with("kepler_session=;") && cleared.contains("Max-Age=0"),
        "{cleared}"
    );

    let after = server
        .request(Method::GET, "/api/v1/auth/me")
        .header(header::COOKIE, &signed.cookie)
        .send()
        .await
        .expect("me after logout");
    assert_eq!(after.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn two_session_cookies_are_no_session_at_all() {
    let Some(server) = server().await else { return };
    let signed = server.register().await;
    let both = format!("{}; {}", signed.cookie, "kepler_session=0000");
    let response = server
        .request(Method::GET, "/api/v1/auth/me")
        .header(header::COOKIE, both)
        .send()
        .await
        .expect("me");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn signing_out_also_ends_the_session_the_cookie_holds() {
    let Some(server) = server().await else { return };
    let first = server.register().await;
    let second = server.register().await;
    // A tab signed in as the first account, a cookie left by the second.
    let out = server
        .request(Method::POST, "/api/v1/auth/logout")
        .bearer_auth(&first.token)
        .header(header::COOKIE, &second.cookie)
        .send()
        .await
        .expect("logout");
    assert_eq!(out.status(), StatusCode::NO_CONTENT);
    for token in [&first.token, &second.token] {
        let me = server
            .request(Method::GET, "/api/v1/auth/me")
            .bearer_auth(token)
            .send()
            .await
            .expect("me");
        assert_eq!(me.status(), StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn a_failed_sign_out_keeps_the_cookie() {
    let Some(server) = server().await else { return };
    let response = server
        .request(Method::POST, "/api/v1/auth/logout")
        .bearer_auth("0".repeat(64))
        .send()
        .await
        .expect("logout");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(response.headers().get(header::SET_COOKIE).is_none());
}

#[tokio::test]
async fn the_session_answers_are_never_cached() {
    let Some(server) = server().await else { return };
    let signed = server.register().await;
    let restored = server
        .request(Method::POST, "/api/v1/auth/session")
        .header(header::COOKIE, &signed.cookie)
        .header("x-kepler-client", "1")
        .send()
        .await
        .expect("restore");
    assert_eq!(
        restored
            .headers()
            .get(header::CACHE_CONTROL)
            .map(|v| v.to_str().unwrap()),
        Some("no-store")
    );
}

#[tokio::test]
async fn another_origin_is_never_allowed_to_send_the_page_header() {
    // The header is the proof that a request comes from our page. If the server ever allowed it
    // cross-origin, a foreign page could send it and the defence would be gone.
    let Some(server) = server().await else { return };
    let preflight = server
        .request(Method::OPTIONS, "/api/v1/projects")
        .header(header::ORIGIN, "https://evil.example")
        .header("access-control-request-method", "POST")
        .header(
            "access-control-request-headers",
            "x-kepler-client, content-type",
        )
        .send()
        .await
        .expect("preflight");
    let allowed = preflight
        .headers()
        .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
        .map(|v| v.to_str().unwrap().to_ascii_lowercase())
        .unwrap_or_default();
    assert!(!allowed.contains("x-kepler-client"), "{allowed}");
    assert!(preflight
        .headers()
        .get(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
        .is_none());
}
