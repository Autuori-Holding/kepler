//! Failed sign-ins are limited and every sign-in is written to the audit chain.
//!
//! Runs only with `KEPLER_TEST_DATABASE_URL`, like the other PostgreSQL tests.

use kepler_control_plane::{api, state::AppState};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

struct Server {
    url: String,
    http: reqwest::Client,
}

async fn server() -> Option<Server> {
    let database_url = std::env::var("KEPLER_TEST_DATABASE_URL").ok()?;
    let state = AppState::new(&database_url).await.expect("database");
    let router = api::router(state.clone()).with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    // The real server hands the peer address to the layer; the tests do the same.
    tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .expect("serve")
    });
    Some(Server {
        url,
        http: reqwest::Client::new(),
    })
}

const PASSWORD: &str = "kepler-test-pass";

impl Server {
    async fn register(&self) -> (String, String) {
        let email = format!("guard-{}@example.invalid", Uuid::new_v4());
        let response = self
            .http
            .post(format!("{}/api/v1/auth/register", self.url))
            .json(&json!({ "email": email, "password": PASSWORD }))
            .send()
            .await
            .expect("register");
        assert_eq!(response.status(), StatusCode::CREATED);
        let body: Value = response.json().await.expect("json");
        (email, body["token"].as_str().expect("token").to_string())
    }

    async fn login(&self, email: &str, password: &str) -> reqwest::Response {
        self.http
            .post(format!("{}/api/v1/auth/login", self.url))
            .json(&json!({ "email": email, "password": password }))
            .send()
            .await
            .expect("login")
    }

    async fn audit(&self, token: &str) -> Vec<Value> {
        let response = self
            .http
            .request(Method::GET, format!("{}/api/v1/audit-logs", self.url))
            .bearer_auth(token)
            .send()
            .await
            .expect("audit");
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value = response.json().await.expect("json");
        body["auditLogs"].as_array().cloned().unwrap_or_default()
    }
}

#[tokio::test]
async fn an_account_is_blocked_after_too_many_wrong_passwords_even_for_the_right_one() {
    let Some(server) = server().await else { return };
    let (email, _) = server.register().await;
    let (other_email, _) = server.register().await;

    for _ in 0..8 {
        let response = server.login(&email, "wrong-password-1").await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    let blocked = server.login(&email, PASSWORD).await;
    assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
    let wait: u64 = blocked
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .expect("a Retry-After in seconds");
    assert!(wait > 0 && wait <= 15 * 60);

    // The block names the account, not the server: a neighbour signs in as before.
    let other = server.login(&other_email, PASSWORD).await;
    assert_eq!(other.status(), StatusCode::OK);
}

#[tokio::test]
async fn a_good_sign_in_clears_the_count_of_failures() {
    let Some(server) = server().await else { return };
    let (email, _) = server.register().await;
    for _ in 0..5 {
        server.login(&email, "wrong-password-1").await;
    }
    assert_eq!(
        server.login(&email, PASSWORD).await.status(),
        StatusCode::OK
    );
    for _ in 0..5 {
        let response = server.login(&email, "wrong-password-1").await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn guessing_invite_tokens_is_limited_by_address() {
    let Some(server) = server().await else { return };
    let mut last = StatusCode::OK;
    for _ in 0..31 {
        last = server
            .http
            .post(format!("{}/api/v1/auth/accept-invite", server.url))
            .json(&json!({
                "inviteToken": format!("guess-{}", Uuid::new_v4().simple()),
                "name": "Guesser",
                "password": "kepler-test-pass"
            }))
            .send()
            .await
            .expect("accept")
            .status();
    }
    assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn every_sign_in_leaves_a_line_in_the_audit_chain() {
    let Some(server) = server().await else { return };
    let (email, token) = server.register().await;
    server.login(&email, "wrong-password-1").await;
    assert_eq!(
        server.login(&email, PASSWORD).await.status(),
        StatusCode::OK
    );

    // The lines are written after the answer is sent, so wait for them.
    let mut entries = server.audit(&token).await;
    for _ in 0..30 {
        if entries
            .iter()
            .any(|entry| entry["action"] == "auth.login" && entry["outcome"] == "success")
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        entries = server.audit(&token).await;
    }
    let line = |action: &str, outcome: &str| {
        entries.iter().any(|entry| {
            entry["action"] == action
                && entry["outcome"] == outcome
                && entry["actorEmail"] == email.as_str()
        })
    };
    assert!(line("auth.register", "success"), "{entries:?}");
    assert!(line("auth.login", "denied"), "{entries:?}");
    assert!(line("auth.login", "success"), "{entries:?}");
    let details = entries
        .iter()
        .filter_map(|entry| entry["details"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(details.contains("ip=127.0.0.1"), "{details}");
    assert!(!details.contains(PASSWORD), "a password is never logged");
}

#[tokio::test]
async fn a_burst_of_parallel_guesses_cannot_all_pass_before_any_is_counted() {
    let Some(server) = server().await else { return };
    let (email, _) = server.register().await;
    let attempts = (0..40).map(|_| server.login(&email, "wrong-password-1"));
    let statuses: Vec<StatusCode> = futures::future::join_all(attempts)
        .await
        .into_iter()
        .map(|response| response.status())
        .collect();
    let refused = statuses
        .iter()
        .filter(|status| **status == StatusCode::UNAUTHORIZED)
        .count();
    assert!(refused <= 8, "{refused} guesses reached the password check");
    assert!(statuses.contains(&StatusCode::TOO_MANY_REQUESTS));
}

#[tokio::test]
async fn a_flood_of_blocked_requests_writes_one_audit_line() {
    let Some(server) = server().await else { return };
    let (email, token) = server.register().await;
    for _ in 0..30 {
        server.login(&email, "wrong-password-1").await;
    }
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    let entries = server.audit(&token).await;
    let blocked = entries
        .iter()
        .filter(|entry| {
            entry["details"]
                .as_str()
                .is_some_and(|details| details.contains("blocked"))
        })
        .count();
    assert_eq!(blocked, 1, "{entries:?}");
}
