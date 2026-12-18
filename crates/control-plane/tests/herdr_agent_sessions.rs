//! Hub phase A: Herdr sessions as live Kepler agents over HTTP against PostgreSQL.
//! Runs only with KEPLER_TEST_DATABASE_URL.

use kepler_control_plane::{api, state::AppState};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

struct Server {
    url: String,
    http: reqwest::Client,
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

    async fn register(&self) -> (String, String) {
        let email = format!("hub-a-{}@example.com", Uuid::new_v4());
        let (status, value) = self
            .call(
                Method::POST,
                "/api/v1/auth/register",
                None,
                json!({ "email": email, "password": "kepler-test-pass" }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{value}");
        (
            value["token"].as_str().expect("token").to_string(),
            value["user"]["id"].as_str().expect("user").to_string(),
        )
    }

    async fn create_project(&self, token: &str, name: &str) -> Uuid {
        let (status, value) = self
            .call(
                Method::POST,
                "/api/v1/projects",
                Some(token),
                json!({ "name": name }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{value}");
        value["project"]["id"]
            .as_str()
            .expect("project id")
            .parse()
            .expect("uuid")
    }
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
async fn session_hook_records_start_heartbeat_and_end_with_history() {
    let Some(server) = server().await else {
        return;
    };
    let (token, _user) = server.register().await;
    let project_id = server.create_project(&token, "Hub A project").await;
    let pane = format!("w{}:p1", &Uuid::new_v4().simple().to_string()[..6]);

    let (status, started) = server
        .call(
            Method::POST,
            "/api/v1/herdr/sessions",
            Some(&token),
            json!({
                "paneId": pane,
                "name": "backend worker",
                "projectId": project_id,
                "cliId": "claude-code",
                "model": "claude-sonnet",
                "workingDirectory": "/tmp/project",
                "state": "working"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    assert_eq!(started["session"]["name"], "backend worker");
    assert_eq!(started["session"]["paneId"], pane.as_str());
    assert_eq!(started["session"]["projectId"], project_id.to_string());
    assert_eq!(started["session"]["state"], "working");
    assert_eq!(started["session"]["model"], "claude-sonnet");
    assert!(started["session"]["lastHeartbeatAt"].is_string());
    let session_id = started["session"]["id"].as_str().expect("id").to_string();

    let (status, listed) = server
        .call(
            Method::GET,
            "/api/v1/herdr/sessions",
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let sessions = listed["sessions"].as_array().expect("sessions");
    assert!(sessions
        .iter()
        .any(|item| item["id"] == session_id.as_str()));

    let (status, alias) = server
        .call(
            Method::GET,
            "/api/v1/agents/sessions/herdr",
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{alias}");
    assert!(alias["sessions"]
        .as_array()
        .expect("alias sessions")
        .iter()
        .any(|item| item["id"] == session_id.as_str()));

    let (status, blocked) = server
        .call(
            Method::POST,
            &format!("/api/v1/herdr/sessions/{pane}/heartbeat"),
            Some(&token),
            json!({ "state": "blocked" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{blocked}");
    assert_eq!(blocked["session"]["state"], "blocked");

    let heartbeat_before = blocked["session"]["lastHeartbeatAt"]
        .as_str()
        .expect("heartbeat")
        .to_string();
    let (status, ended) = server
        .call(
            Method::POST,
            &format!("/api/v1/herdr/sessions/{pane}/end"),
            Some(&token),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{ended}");
    assert_eq!(ended["session"]["state"], "offline");
    assert!(ended["session"]["endedAt"].is_string());
    assert_eq!(ended["session"]["lastHeartbeatAt"], heartbeat_before);
}

#[tokio::test]
async fn a_session_without_project_stays_unassigned_and_foreign_projects_are_refused() {
    let Some(server) = server().await else {
        return;
    };
    let (token, _user) = server.register().await;
    let (other_token, _other_user) = server.register().await;
    let foreign_project = server
        .create_project(&other_token, "Other org project")
        .await;
    let pane = format!("w{}:p2", &Uuid::new_v4().simple().to_string()[..6]);

    let (status, started) = server
        .call(
            Method::POST,
            "/api/v1/herdr/sessions",
            Some(&token),
            json!({ "paneId": pane, "name": "unassigned", "state": "idle" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    assert!(started["session"].get("projectId").is_none(), "{started}");
    assert_eq!(started["session"]["state"], "idle");

    let (status, refused) = server
        .call(
            Method::POST,
            "/api/v1/herdr/sessions",
            Some(&token),
            json!({ "paneId": format!("{pane}-bad"), "projectId": foreign_project }),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
}
