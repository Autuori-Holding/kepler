//! GitHub inbound connector, exercised over HTTP against PostgreSQL and a local mock
//! GitHub API. Runs only with `KEPLER_TEST_DATABASE_URL`, like the other store tests.

use std::sync::{Arc, LazyLock, Mutex};

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use kepler_control_plane::{api, state::AppState};
use reqwest::Method;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

static ENV_LOCK: LazyLock<AsyncMutex<()>> = LazyLock::new(|| AsyncMutex::new(()));

struct Server {
    url: String,
    state: AppState,
    http: reqwest::Client,
}

struct Account {
    organization_id: Uuid,
    token: String,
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
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn register(&self) -> Account {
        let email = format!("github-{}@example.com", Uuid::new_v4());
        let (status, value) = self
            .call(
                Method::POST,
                "/api/v1/auth/register",
                None,
                json!({ "email": email, "password": "kepler-test-pass" }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{value}");
        Account {
            organization_id: text(&value["organization"]["id"])
                .parse()
                .expect("organization id"),
            token: text(&value["token"]),
        }
    }

    async fn project(&self, who: &Account, name: &str) -> Uuid {
        let (status, value) = self
            .call(
                Method::POST,
                "/api/v1/projects",
                Some(&who.token),
                json!({ "name": name }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{value}");
        text(&value["project"]["id"]).parse().expect("project id")
    }

    async fn repository(&self, who: &Account, project: Uuid, full_name: &str) -> Uuid {
        let id = Uuid::new_v4();
        let (owner, name) = full_name.split_once('/').expect("owner/name");
        sqlx::query(
            "INSERT INTO repositories \
                (id, organization_id, project_id, provider, owner, name, full_name, url) \
             VALUES ($1, $2, $3, 'github', $4, $5, $6, $7)",
        )
        .bind(id)
        .bind(who.organization_id)
        .bind(project)
        .bind(owner)
        .bind(name)
        .bind(full_name)
        .bind(format!("https://github.com/{full_name}"))
        .execute(&self.state.db)
        .await
        .expect("repository row");
        id
    }

    async fn webhook(
        &self,
        event: &str,
        delivery: &str,
        secret: &str,
        payload: &Value,
    ) -> (StatusCode, Value) {
        let raw = serde_json::to_vec(payload).expect("json");
        let signature = format!("sha256={}", hex(&hmac_sha256(secret.as_bytes(), &raw)));
        let response = self
            .http
            .post(format!("{}/api/v1/webhooks/github", self.url))
            .header("content-type", "application/json")
            .header("x-github-event", event)
            .header("x-github-delivery", delivery)
            .header("x-hub-signature-256", signature)
            .body(raw)
            .send()
            .await
            .expect("webhook request");
        let status = response.status();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn webhook_raw_signature(
        &self,
        event: &str,
        delivery: &str,
        signature: &str,
        payload: &Value,
    ) -> StatusCode {
        let raw = serde_json::to_vec(payload).expect("json");
        let response = self
            .http
            .post(format!("{}/api/v1/webhooks/github", self.url))
            .header("content-type", "application/json")
            .header("x-github-event", event)
            .header("x-github-delivery", delivery)
            .header("x-hub-signature-256", signature)
            .body(raw)
            .send()
            .await
            .expect("webhook request");
        response.status()
    }

    async fn set_integration_endpoint(&self, organization_id: Uuid, endpoint: &str) {
        sqlx::query(
            "INSERT INTO integrations \
                (organization_id, id, name, tier, description, status, endpoint_url, capabilities) \
             VALUES ($1, 'github', 'GitHub REST API', 'P0', '', 'unverified', $2, '{}') \
             ON CONFLICT (organization_id, id) DO UPDATE SET endpoint_url = EXCLUDED.endpoint_url",
        )
        .bind(organization_id)
        .bind(endpoint)
        .execute(&self.state.db)
        .await
        .expect("integration endpoint");
    }

    async fn count_requests(&self, organization_id: Uuid) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM github_requests WHERE organization_id = $1")
            .bind(organization_id)
            .fetch_one(&self.state.db)
            .await
            .expect("count requests")
    }
}

fn text(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or_else(|| panic!("not a string: {value}"))
        .to_string()
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(block.iter().map(|byte| byte ^ 0x36).collect::<Vec<_>>());
    inner.update(message);
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(block.iter().map(|byte| byte ^ 0x5c).collect::<Vec<_>>());
    outer.update(inner_hash);
    outer.finalize().into()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

async fn server() -> Option<Server> {
    let database_url = std::env::var("KEPLER_TEST_DATABASE_URL").ok()?;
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

fn set_webhook_env(secret: &str, token: Option<&str>) {
    std::env::set_var("GITHUB_WEBHOOK_SECRET", secret);
    std::env::remove_var("KEPLER_GITHUB_TOKEN");
    match token {
        Some(token) => std::env::set_var("GITHUB_TOKEN", token),
        None => std::env::remove_var("GITHUB_TOKEN"),
    }
}

fn issue_payload(
    repo: &str,
    number: i64,
    action: &str,
    title: &str,
    body: &str,
    sender_login: &str,
    sender_type: &str,
) -> Value {
    json!({
        "action": action,
        "repository": { "full_name": repo },
        "sender": { "login": sender_login, "id": 9001, "type": sender_type },
        "issue": {
            "number": number,
            "title": title,
            "body": body,
            "html_url": format!("https://github.com/{repo}/issues/{number}"),
            "assignees": []
        }
    })
}

fn comment_payload(
    repo: &str,
    issue_number: i64,
    comment_id: i64,
    body: &str,
    sender_login: &str,
) -> Value {
    json!({
        "action": "created",
        "repository": { "full_name": repo },
        "sender": { "login": sender_login, "id": 9002, "type": "User" },
        "issue": {
            "number": issue_number,
            "title": "Issue title",
            "body": "Issue body",
            "html_url": format!("https://github.com/{repo}/issues/{issue_number}")
        },
        "comment": {
            "id": comment_id,
            "body": body,
            "html_url": format!("https://github.com/{repo}/issues/{issue_number}#issuecomment-{comment_id}")
        }
    })
}

#[derive(Clone)]
struct MockState {
    calls: Arc<Mutex<Vec<MockCall>>>,
    status: Arc<Mutex<u16>>,
    id: Arc<Mutex<i64>>,
    fail_message: Arc<Mutex<String>>,
    expected_token: String,
}

#[derive(Debug, Clone)]
struct MockCall {
    repo: String,
    number: String,
    auth_ok: bool,
    body: Value,
}

async fn mock_comment(
    State(state): State<MockState>,
    Path((owner, repo, number)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let auth_ok = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value == format!("Bearer {}", state.expected_token));
    state.calls.lock().expect("calls").push(MockCall {
        repo: format!("{owner}/{repo}"),
        number: number.clone(),
        auth_ok,
        body,
    });
    let status = *state.status.lock().expect("status");
    if status == 500 {
        let message = state.fail_message.lock().expect("message").clone();
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "message": message })),
        )
            .into_response();
    }
    let id = {
        let mut counter = state.id.lock().expect("id");
        *counter += 1;
        *counter
    };
    let full_name = format!("{owner}/{repo}");
    (
        StatusCode::CREATED,
        Json(json!({
            "id": id,
            "html_url": format!("https://github.com/{full_name}/issues/{number}#issuecomment-{id}")
        })),
    )
        .into_response()
}

async fn mock_github(status: u16, expected_token: &str) -> (String, MockState) {
    let state = MockState {
        calls: Arc::new(Mutex::new(Vec::new())),
        status: Arc::new(Mutex::new(status)),
        id: Arc::new(Mutex::new(700)),
        fail_message: Arc::new(Mutex::new(
            "upstream failed with fixture-github-token".to_string(),
        )),
        expected_token: expected_token.to_string(),
    };
    let router = Router::new()
        .route(
            "/repos/{owner}/{repo}/issues/{number}/comments",
            post(mock_comment),
        )
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock");
    let url = format!("http://{}", listener.local_addr().expect("mock address"));
    tokio::spawn(async move { axum::serve(listener, router).await.expect("serve mock") });
    (url, state)
}

#[tokio::test]
async fn hmac_allowlist_defaults_idempotency_and_tenant_isolation() {
    let _guard = ENV_LOCK.lock().await;
    set_webhook_env("whsec_test", None);
    let Some(server) = server().await else {
        return;
    };
    let owner = server.register().await;
    let other = server.register().await;
    let project = server.project(&owner, "Connector A").await;
    let other_project = server.project(&other, "Connector B").await;
    let suffix = Uuid::new_v4().simple().to_string();
    let repo_name = format!("acme/app-{}", &suffix[..8]);
    server.repository(&owner, project, &repo_name).await;
    // The other organization also watches the same repository name, but has the
    // connector disabled, so tenant isolation still has to hold.
    server.repository(&other, other_project, &repo_name).await;

    let (status, _) = server
        .call(Method::GET, "/api/v1/github/connector", None, Value::Null)
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, settings) = server
        .call(
            Method::GET,
            "/api/v1/github/connector",
            Some(&owner.token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{settings}");
    assert_eq!(settings["connector"]["enabled"], json!(false));
    assert_eq!(settings["connector"]["allowedUsers"], json!([]));
    assert_eq!(settings["connector"]["replyConfigured"], json!(false));

    // Bad signature is rejected before the connector sees anything.
    let payload = issue_payload(
        &repo_name,
        101,
        "opened",
        "Broken build",
        "Please @kepler fix this",
        "alice",
        "User",
    );
    let status = server
        .webhook_raw_signature("issues", "bad-signature", "sha256=deadbeef", &payload)
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(server.count_requests(owner.organization_id).await, 0);

    // Enabled defaults are off: a signed webhook changes nothing.
    let (status, _) = server
        .webhook("issues", "d-disabled", "whsec_test", &payload)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(server.count_requests(owner.organization_id).await, 0);

    // Enabled without an allowlist still rejects everyone.
    let (status, updated) = server
        .call(
            Method::PUT,
            "/api/v1/github/connector",
            Some(&owner.token),
            json!({ "enabled": true }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["connector"]["enabled"], json!(true));
    assert_eq!(updated["connector"]["allowedUsers"], json!([]));
    let (status, _) = server
        .webhook("issues", "d-empty-allowlist", "whsec_test", &payload)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(server.count_requests(owner.organization_id).await, 0);

    // Allowlist alice: bob, bots and mentions-free text are ignored.
    let (status, updated) = server
        .call(
            Method::PUT,
            "/api/v1/github/connector",
            Some(&owner.token),
            json!({ "allowedUsers": ["Alice", "@alice"] }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["connector"]["allowedUsers"], json!(["alice"]));

    let bob = issue_payload(
        &repo_name,
        102,
        "opened",
        "From bob",
        "@kepler please",
        "bob",
        "User",
    );
    let (status, _) = server.webhook("issues", "d-bob", "whsec_test", &bob).await;
    assert_eq!(status, StatusCode::OK);
    let bot = issue_payload(
        &repo_name,
        103,
        "opened",
        "From bot",
        "@kepler please",
        "dependabot[bot]",
        "Bot",
    );
    let (status, _) = server.webhook("issues", "d-bot", "whsec_test", &bot).await;
    assert_eq!(status, StatusCode::OK);
    let no_mention = issue_payload(
        &repo_name,
        104,
        "opened",
        "Plain issue",
        "no handle here",
        "alice",
        "User",
    );
    let (status, _) = server
        .webhook("issues", "d-no-mention", "whsec_test", &no_mention)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(server.count_requests(owner.organization_id).await, 0);

    // Alice's mention creates one request and one linked project task card.
    let (status, _) = server
        .webhook("issues", "d-alice", "whsec_test", &payload)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(server.count_requests(owner.organization_id).await, 1);
    let (status, listing) = server
        .call(
            Method::GET,
            "/api/v1/github/requests?state=linked",
            Some(&owner.token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{listing}");
    let requests = listing["requests"].as_array().expect("requests");
    assert_eq!(requests.len(), 1);
    let request = &requests[0];
    assert_eq!(request["kind"], json!("issue"));
    assert_eq!(request["number"], json!(101));
    assert_eq!(request["state"], json!("linked"));
    assert_eq!(request["requestedByLogin"], json!("alice"));
    assert_eq!(request["repositoryFullName"], json!(repo_name));
    assert!(request["replyError"]
        .as_str()
        .unwrap_or_default()
        .contains("token is not configured"));
    let request_id = text(&request["id"]);
    let card_id = text(&request["linkedTaskCardId"]);

    let (status, card) = server
        .call(
            Method::GET,
            "/api/v1/tasks",
            Some(&owner.token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let tasks = card["tasks"].as_array().expect("tasks");
    let created_card = tasks
        .iter()
        .find(|item| item["id"] == json!(card_id))
        .expect("linked card");
    assert_eq!(created_card["sourceProvider"], json!("github"));
    assert!(created_card["sourceUrl"]
        .as_str()
        .unwrap_or_default()
        .contains(&format!("github.com/{repo_name}/issues/101")));
    assert_eq!(created_card["sourceRef"], json!("issue:101"));
    assert!(created_card["description"]
        .as_str()
        .unwrap_or_default()
        .contains("Requested by @alice on GitHub"));

    // Redelivery and an edited mention stay idempotent.
    let (status, _) = server
        .webhook("issues", "d-alice-again", "whsec_test", &payload)
        .await;
    assert_eq!(status, StatusCode::OK);
    let edited = issue_payload(
        &repo_name,
        101,
        "edited",
        "Broken build",
        "Please @kepler fix this now",
        "alice",
        "User",
    );
    let (status, _) = server
        .webhook("issues", "d-alice-edited", "whsec_test", &edited)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(server.count_requests(owner.organization_id).await, 1);
    let card_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM project_task_cards WHERE organization_id = $1")
            .bind(owner.organization_id)
            .fetch_one(&server.state.db)
            .await
            .expect("card count");
    assert_eq!(card_count, 1);

    // Comments trigger on a mention in the comment body and are idempotent by comment id.
    let comment = comment_payload(&repo_name, 101, 555, "Hey @kepler take a look", "alice");
    let (status, _) = server
        .webhook("issue_comment", "d-comment", "whsec_test", &comment)
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = server
        .webhook("issue_comment", "d-comment-again", "whsec_test", &comment)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(server.count_requests(owner.organization_id).await, 2);

    // A repository that is not attached creates nothing.
    let unknown = issue_payload(
        "acme/unknown",
        1,
        "opened",
        "Unknown repo",
        "@kepler",
        "alice",
        "User",
    );
    let (status, _) = server
        .webhook("issues", "d-unknown", "whsec_test", &unknown)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(server.count_requests(owner.organization_id).await, 2);

    // Tenant isolation: the other organization sees none of A's requests and cannot touch them.
    assert_eq!(server.count_requests(other.organization_id).await, 0);
    let (status, _) = server
        .call(
            Method::GET,
            &format!("/api/v1/github/requests/{request_id}"),
            Some(&other.token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = server
        .call(
            Method::POST,
            &format!("/api/v1/github/requests/{request_id}/link"),
            Some(&other.token),
            json!({ "taskCardId": card_id }),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Management link/close/retry on A's own request.
    let (status, manual) = server
        .call(
            Method::POST,
            "/api/v1/tasks",
            Some(&owner.token),
            json!({ "title": "Manual card", "projectId": project.to_string() }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{manual}");
    let manual_id = text(&manual["task"]["id"]);
    let (status, linked) = server
        .call(
            Method::POST,
            &format!("/api/v1/github/requests/{request_id}/link"),
            Some(&owner.token),
            json!({ "taskCardId": manual_id }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{linked}");
    assert_eq!(linked["request"]["linkedTaskCardId"], json!(manual_id));
    assert_eq!(linked["request"]["state"], json!("linked"));

    let (status, closed) = server
        .call(
            Method::POST,
            &format!("/api/v1/github/requests/{request_id}/close"),
            Some(&owner.token),
            json!({ "state": "done" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{closed}");
    assert_eq!(closed["request"]["state"], json!("done"));

    let (status, retried) = server
        .call(
            Method::POST,
            &format!("/api/v1/github/requests/{request_id}/retry-reply"),
            Some(&owner.token),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{retried}");
    assert!(retried["request"]["replyError"]
        .as_str()
        .unwrap_or_default()
        .contains("token is not configured"));

    let (status, _) = server
        .call(
            Method::PUT,
            "/api/v1/github/connector",
            Some(&owner.token),
            json!({ "workspaceUrl": "javascript:alert(1)" }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn outbound_reply_uses_mock_fetch_and_failure_keeps_request() {
    let _guard = ENV_LOCK.lock().await;
    let token = "fixture-github-token";
    set_webhook_env("whsec_reply", Some(token));
    let Some(server) = server().await else {
        return;
    };
    let (mock_url, mock) = mock_github(201, token).await;
    let owner = server.register().await;
    let project = server.project(&owner, "Reply Project").await;
    let suffix = Uuid::new_v4().simple().to_string();
    let repo_name = format!("acme/reply-{}", &suffix[..8]);
    server.repository(&owner, project, &repo_name).await;
    server
        .set_integration_endpoint(owner.organization_id, &mock_url)
        .await;
    let (status, updated) = server
        .call(
            Method::PUT,
            "/api/v1/github/connector",
            Some(&owner.token),
            json!({
                "enabled": true,
                "allowedUsers": ["alice"],
                "workspaceUrl": "https://kepler.example"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["connector"]["replyConfigured"], json!(true));

    let first = issue_payload(
        &repo_name,
        5,
        "opened",
        "Needs work",
        "@kepler please handle",
        "alice",
        "User",
    );
    let (status, _) = server
        .webhook("issues", "reply-d1", "whsec_reply", &first)
        .await;
    assert_eq!(status, StatusCode::OK);

    let (_, listing) = server
        .call(
            Method::GET,
            "/api/v1/github/requests?state=linked",
            Some(&owner.token),
            Value::Null,
        )
        .await;
    let requests = listing["requests"].as_array().expect("requests");
    assert_eq!(requests.len(), 1);
    let request = &requests[0];
    let card_id = text(&request["linkedTaskCardId"]);
    let request_id = text(&request["id"]);
    assert_eq!(request["replyCommentId"], json!(701));
    assert!(request["replyCommentUrl"]
        .as_str()
        .unwrap_or_default()
        .contains("#issuecomment-701"));
    assert!(request["repliedAt"].is_string());
    assert!(request["replyError"].is_null());

    {
        let calls = mock.calls.lock().expect("calls");
        assert_eq!(calls.len(), 1);
        let call = &calls[0];
        assert_eq!(call.repo, repo_name);
        assert_eq!(call.number, "5");
        assert!(call.auth_ok, "reply must send the integration token");
        let body = call.body["body"].as_str().expect("comment body");
        assert!(body.contains("Kepler created task "));
        assert!(body.contains(&format!("https://kepler.example/tasks/{card_id}")));
        assert!(!body.contains(token));
        // No secret in the stored request either.
        let stored = serde_json::to_string(request).expect("request json");
        assert!(!stored.contains(token));
    }

    // Redelivery does not post a second comment.
    let (status, _) = server
        .webhook("issues", "reply-d1-repeat", "whsec_reply", &first)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(mock.calls.lock().expect("calls").len(), 1);

    // A failing GitHub API still creates and links the request, records a redacted error.
    *mock.status.lock().expect("status") = 500;
    let second = issue_payload(
        &repo_name,
        6,
        "opened",
        "Second issue",
        "@kepler look here",
        "alice",
        "User",
    );
    let (status, _) = server
        .webhook("issues", "reply-d2", "whsec_reply", &second)
        .await;
    assert_eq!(status, StatusCode::OK);
    let row = sqlx::query_as::<_, (String, Option<i64>, Option<String>)>(
        "SELECT state, reply_comment_id, reply_error FROM github_requests \
         WHERE organization_id = $1 AND number = 6",
    )
    .bind(owner.organization_id)
    .fetch_one(&server.state.db)
    .await
    .expect("failed reply row");
    assert_eq!(row.0, "linked");
    assert_eq!(row.1, None);
    let error = row.2.expect("reply error recorded");
    assert!(error.contains("500"), "{error}");
    assert!(
        !error.contains(token),
        "token leaked into reply error: {error}"
    );

    let second_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM github_requests WHERE organization_id = $1 AND number = 6",
    )
    .bind(owner.organization_id)
    .fetch_one(&server.state.db)
    .await
    .expect("second request id");
    *mock.status.lock().expect("status") = 201;
    let (status, retried) = server
        .call(
            Method::POST,
            &format!("/api/v1/github/requests/{second_id}/retry-reply"),
            Some(&owner.token),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{retried}");
    assert!(retried["request"]["replyCommentId"].is_number());
    assert!(retried["request"]["replyError"].is_null());
    assert_eq!(mock.calls.lock().expect("calls").len(), 3);

    // Retry on a request whose card was deleted cannot reply.
    let (status, _) = server
        .call(
            Method::DELETE,
            &format!("/api/v1/tasks/{card_id}"),
            Some(&owner.token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = server
        .call(
            Method::POST,
            &format!("/api/v1/github/requests/{request_id}/retry-reply"),
            Some(&owner.token),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
}
