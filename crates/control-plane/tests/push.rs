//! Web Push subscriptions, test delivery and expired-subscription removal against real PostgreSQL.
//!
//! Runs only with `KEPLER_TEST_DATABASE_URL`.

use std::sync::{Arc, Mutex};

use axum::{extract::State, http::StatusCode as AxumStatus, routing::post, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use kepler_control_plane::{api, state::AppState};
use reqwest::{Method, StatusCode};
use ring::{
    agreement::{EphemeralPrivateKey, ECDH_P256},
    rand::SystemRandom,
};
use serde_json::{json, Value};
use uuid::Uuid;

struct Server {
    url: String,
    state: AppState,
    http: reqwest::Client,
}

#[derive(Default)]
struct StubState {
    responses: Vec<u16>,
    requests: Vec<CapturedRequest>,
}

struct CapturedRequest {
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

type SharedStub = Arc<Mutex<StubState>>;

async fn stub_sink(
    State(state): State<SharedStub>,
    headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> AxumStatus {
    let mut guard = state.lock().expect("stub");
    let status = if guard.responses.is_empty() {
        201
    } else {
        guard.responses.remove(0)
    };
    guard.requests.push(CapturedRequest {
        headers: headers
            .iter()
            .filter_map(|(name, value)| {
                Some((name.as_str().to_string(), value.to_str().ok()?.to_string()))
            })
            .collect(),
        body: body.to_vec(),
    });
    AxumStatus::from_u16(status).unwrap_or(AxumStatus::CREATED)
}

async fn stub_server(responses: Vec<u16>) -> (String, SharedStub) {
    let shared: SharedStub = Arc::new(Mutex::new(StubState {
        responses,
        requests: Vec::new(),
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind stub");
    let addr = listener.local_addr().expect("stub address");
    let state = shared.clone();
    tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new()
                .route("/push", post(stub_sink))
                .with_state(state),
        )
        .await
        .expect("serve stub");
    });
    (format!("http://{addr}/push"), shared)
}

impl Server {
    async fn call(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut request = self.http.request(method, format!("{}{path}", self.url));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if !body.is_null() {
            request = request.json(&body);
        }
        let response = request.send().await.expect("request");
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        (
            status,
            serde_json::from_str(&text).unwrap_or(Value::String(text)),
        )
    }

    async fn register(&self) -> String {
        let email = format!("push-{}@example.invalid", Uuid::new_v4());
        let (status, value) = self
            .call(
                Method::POST,
                "/api/v1/auth/register",
                None,
                json!({ "email": email, "password": "kepler-test-pass" }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{value}");
        text(&value["token"])
    }
}

fn text(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or_else(|| panic!("not a string: {value}"))
        .to_string()
}

fn subscription(endpoint: &str) -> (Value, EphemeralPrivateKey, Vec<u8>, Vec<u8>) {
    let rng = SystemRandom::new();
    let private = EphemeralPrivateKey::generate(&ECDH_P256, &rng).expect("ua key");
    let public = private
        .compute_public_key()
        .expect("public")
        .as_ref()
        .to_vec();
    let mut auth = [0u8; 16];
    ring::rand::SecureRandom::fill(&rng, &mut auth).expect("auth");
    let payload = json!({
        "endpoint": endpoint,
        "keys": {
            "p256dh": URL_SAFE_NO_PAD.encode(&public),
            "auth": URL_SAFE_NO_PAD.encode(auth),
        },
        "userAgent": "Kepler test phone 390x844"
    });
    (payload, private, public, auth.to_vec())
}

async fn server() -> Option<Server> {
    let database_url = std::env::var("KEPLER_TEST_DATABASE_URL").ok()?;
    std::env::set_var("AUTCIR_ALLOW_PRIVATE_URLS", "true");
    std::env::set_var("KEPLER_PUSH_RETRY_MS", "10");
    let state = AppState::new(&database_url).await.expect("database");
    let router = api::router(state.clone()).with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(listener, router).await.expect("serve") });
    Some(Server {
        url,
        state,
        http: reqwest::Client::new(),
    })
}

#[tokio::test]
async fn push_config_subscribe_list_unsubscribe_and_preferences() {
    let Some(server) = server().await else {
        return;
    };
    let token = server.register().await;
    let (status, config) = server
        .call(Method::GET, "/api/v1/push/config", None, Value::Null)
        .await;
    assert_eq!(status, StatusCode::OK, "{config}");
    assert_eq!(config["enabled"], true, "{config}");
    let public_key = text(&config["publicKey"]);
    assert_eq!(URL_SAFE_NO_PAD.decode(public_key).expect("key").len(), 65);

    let (endpoint, _) = stub_server(vec![201]).await;
    let (body, _, _, _) = subscription(&endpoint);
    let (status, created) = server
        .call(
            Method::POST,
            "/api/v1/push/subscriptions",
            Some(&token),
            body.clone(),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let subscription_id = text(&created["id"]);

    // Upserting the same browser endpoint keeps one device row.
    let (status, again) = server
        .call(
            Method::POST,
            "/api/v1/push/subscriptions",
            Some(&token),
            body,
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{again}");
    assert_eq!(text(&again["id"]), subscription_id);

    let (status, listed) = server
        .call(
            Method::GET,
            "/api/v1/push/subscriptions",
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    assert_eq!(
        listed["subscriptions"].as_array().map(Vec::len),
        Some(1),
        "{listed}"
    );
    assert_eq!(text(&listed["subscriptions"][0]["endpoint"]), endpoint);
    assert_eq!(
        text(&listed["subscriptions"][0]["userAgent"]),
        "Kepler test phone 390x844"
    );

    let (status, prefs) = server
        .call(
            Method::PATCH,
            "/api/v1/push/preferences",
            Some(&token),
            json!({ "runFinished": false, "routineLimit": false }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{prefs}");
    assert_eq!(prefs["preferences"]["runFinished"], false, "{prefs}");
    assert_eq!(prefs["preferences"]["runFailed"], true, "{prefs}");
    assert_eq!(prefs["preferences"]["routineLimit"], false, "{prefs}");
    let (status, fetched) = server
        .call(
            Method::GET,
            "/api/v1/push/preferences",
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{fetched}");
    assert_eq!(fetched["preferences"], prefs["preferences"], "{fetched}");

    let (status, removed) = server
        .call(
            Method::DELETE,
            &format!("/api/v1/push/subscriptions/{subscription_id}"),
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{removed}");
    let (status, removed) = server
        .call(
            Method::DELETE,
            &format!("/api/v1/push/subscriptions/{subscription_id}"),
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{removed}");
}

#[tokio::test]
async fn expired_subscription_is_deleted_on_the_first_410_and_retry_uses_backoff() {
    let Some(server) = server().await else {
        return;
    };
    let token = server.register().await;

    // 410 removes the device immediately, without a retry.
    let (endpoint, stub) = stub_server(vec![410, 201, 201]).await;
    let (body, _, _, _) = subscription(&endpoint);
    let (status, created) = server
        .call(
            Method::POST,
            "/api/v1/push/subscriptions",
            Some(&token),
            body,
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let subscription_id = text(&created["id"]);
    let (status, test_push) = server
        .call(Method::POST, "/api/v1/push/test", Some(&token), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{test_push}");
    assert_eq!(test_push["sent"], 0, "{test_push}");
    assert_eq!(test_push["gone"], 1, "{test_push}");
    {
        let guard = stub.lock().expect("stub");
        assert_eq!(
            guard.requests.len(),
            1,
            "a 410 is final and must not be retried"
        );
        let headers = &guard.requests[0].headers;
        assert!(headers.iter().any(|(k, v)| {
            k.eq_ignore_ascii_case("authorization")
                && v.starts_with("vapid t=")
                && v.contains(", k=")
        }));
        assert!(headers
            .iter()
            .any(|(k, v)| { k.eq_ignore_ascii_case("content-encoding") && v == "aes128gcm" }));
        assert!(guard.requests[0].body.len() > 86);
    }
    let (status, listed) = server
        .call(
            Method::GET,
            "/api/v1/push/subscriptions",
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    assert_eq!(
        listed["subscriptions"].as_array().map(Vec::len),
        Some(0),
        "410 must remove the subscription on the first response: {listed}"
    );
    let remaining: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM push_subscriptions WHERE id = $1")
            .bind(subscription_id.parse::<Uuid>().expect("uuid"))
            .fetch_one(&server.state.db)
            .await
            .expect("count");
    assert_eq!(remaining, 0);

    // A transient 503 is retried with backoff and then delivered.
    let (endpoint, stub) = stub_server(vec![503, 201]).await;
    let (body, _, _, _) = subscription(&endpoint);
    let (status, created) = server
        .call(
            Method::POST,
            "/api/v1/push/subscriptions",
            Some(&token),
            body,
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let (status, test_push) = server
        .call(Method::POST, "/api/v1/push/test", Some(&token), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{test_push}");
    assert_eq!(test_push["sent"], 1, "{test_push}");
    assert_eq!(test_push["failed"], 0, "{test_push}");
    assert_eq!(stub.lock().expect("stub").requests.len(), 2);
}

#[tokio::test]
async fn push_payload_carries_no_repository_or_task_content() {
    let Some(server) = server().await else {
        return;
    };
    let token = server.register().await;
    let (endpoint, stub) = stub_server(vec![201]).await;
    let (body, _, _, _) = subscription(&endpoint);
    let (status, created) = server
        .call(
            Method::POST,
            "/api/v1/push/subscriptions",
            Some(&token),
            body,
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");

    // A project with a secret-looking title goes through the approval event, which queues a push.
    let (status, project) = server
        .call(
            Method::POST,
            "/api/v1/projects",
            Some(&token),
            json!({ "name": "Push privacy project" }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{project}");
    let project_id = text(&project["id"]);
    let marker = format!("REPO-SECRET-{}", Uuid::new_v4().simple());
    let (status, approval) = server
        .call(
            Method::POST,
            "/api/v1/approvals",
            Some(&token),
            json!({
                "title": format!("Deploy repository file {marker}"),
                "resource": format!("repo/{marker}.rs"),
                "type": "deployment",
                "riskLevel": "high",
                "projectId": project_id,
            }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{approval}");

    let mut captured = None;
    for _ in 0..40 {
        if let Some(request) = stub.lock().expect("stub").requests.pop() {
            captured = Some(request);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let captured = captured.expect("approval event push reaches the stub");
    // The plaintext is encrypted; the marker must not appear in headers or raw body either.
    let raw = String::from_utf8_lossy(&captured.body);
    assert!(!raw.contains(&marker), "raw push body leaked content");
    for (_, value) in &captured.headers {
        assert!(!value.contains(&marker), "push header leaked content");
    }
    let payload = kepler_control_plane::push::event_payload(
        "needs_decision",
        text(&approval["approval"]["id"])
            .parse::<Uuid>()
            .expect("approval id"),
    );
    assert_eq!(payload["title"], "A decision is waiting");
    assert!(!payload.to_string().contains(&marker));
    assert_eq!(payload.as_object().expect("object").len(), 2);
}

#[tokio::test]
async fn event_preferences_are_opt_in_per_event() {
    let Some(server) = server().await else {
        return;
    };
    let token = server.register().await;
    let (endpoint, stub) = stub_server(vec![201, 201]).await;
    let (body, _, _, _) = subscription(&endpoint);
    let (status, created) = server
        .call(
            Method::POST,
            "/api/v1/push/subscriptions",
            Some(&token),
            body,
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");

    let (status, project) = server
        .call(
            Method::POST,
            "/api/v1/projects",
            Some(&token),
            json!({ "name": "Push opt-in project" }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{project}");
    let project_id = text(&project["id"]);

    let (status, patched) = server
        .call(
            Method::PATCH,
            "/api/v1/push/preferences",
            Some(&token),
            json!({ "needsDecision": false }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    let (status, approval) = server
        .call(
            Method::POST,
            "/api/v1/approvals",
            Some(&token),
            json!({
                "title": "Needs a decision",
                "resource": "deploy",
                "type": "deployment",
                "riskLevel": "high",
                "projectId": project_id,
            }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{approval}");
    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    assert_eq!(
        stub.lock().expect("stub").requests.len(),
        0,
        "a disabled event must not push"
    );

    let (status, patched) = server
        .call(
            Method::PATCH,
            "/api/v1/push/preferences",
            Some(&token),
            json!({ "needsDecision": true }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    let (status, approval) = server
        .call(
            Method::POST,
            "/api/v1/approvals",
            Some(&token),
            json!({
                "title": "Needs a decision again",
                "resource": "deploy",
                "type": "deployment",
                "riskLevel": "high",
                "projectId": project_id,
            }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{approval}");
    let mut delivered = false;
    for _ in 0..40 {
        if !stub.lock().expect("stub").requests.is_empty() {
            delivered = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(delivered, "the enabled event reaches the push stub");
}
