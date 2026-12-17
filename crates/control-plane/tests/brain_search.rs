//! Project brain search over HTTP against a real PostgreSQL.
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

struct Account {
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
        let text = response.text().await.unwrap_or_default();
        (
            status,
            serde_json::from_str(&text).unwrap_or(Value::String(text)),
        )
    }

    async fn register(&self) -> Account {
        let email = format!("defense-{}@example.invalid", Uuid::new_v4());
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
            token: text(&value["token"]),
        }
    }
}

fn text(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or_else(|| panic!("not a string: {value}"))
        .to_string()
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
        http: reqwest::Client::new(),
    })
}

#[tokio::test]
async fn project_brain_search_finds_active_scoped_entries_by_title_and_body() {
    let Some(server) = server().await else {
        return;
    };
    let owner = server.register().await;
    let marker = Uuid::new_v4().simple().to_string();

    let (status, project) = server
        .call(
            Method::POST,
            "/api/v1/projects",
            Some(&owner.token),
            json!({ "name": format!("search-{marker}") }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{project}");
    let project_id = text(&project["id"]);

    let (status, entry) = server
        .call(
            Method::POST,
            "/api/v1/brain/entries",
            Some(&owner.token),
            json!({
                "scope": "project",
                "scope_id": project_id,
                "kind": "context",
                "title": format!("title-{marker}"),
                "content": format!("body about worktree {marker}"),
            }),
        )
        .await;
    assert!(status.is_success(), "{entry}");
    let entry_id = text(&entry["id"]);

    // A draft is not injected anywhere, so it is not found either.
    let path = format!("/api/v1/projects/{project_id}/brain/search?q={marker}");
    let (status, value) = server
        .call(Method::GET, &path, Some(&owner.token), Value::Null)
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(
        value["entries"].as_array().map(Vec::len),
        Some(0),
        "{value}"
    );

    let (status, value) = server
        .call(
            Method::PATCH,
            &format!("/api/v1/brain/entries/{entry_id}"),
            Some(&owner.token),
            json!({ "status": "active" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");

    let (status, value) = server
        .call(Method::GET, &path, Some(&owner.token), Value::Null)
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let entries = value["entries"].as_array().expect("entries array");
    assert_eq!(entries.len(), 1, "{value}");
    assert_eq!(text(&entries[0]["id"]), entry_id);
}
