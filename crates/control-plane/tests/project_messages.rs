//! Hub phase B: project handoffs with read receipts over HTTP against PostgreSQL.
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
    async fn start(database_url: &str) -> Server {
        let state = AppState::new(database_url).await.expect("database");
        let router = api::router(state).with_state(api_state(database_url).await);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let url = format!("http://{}", listener.local_addr().expect("address"));
        tokio::spawn(async move { axum::serve(listener, router).await.expect("serve") });
        Server {
            url,
            http: reqwest::Client::new(),
        }
    }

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

    async fn register(&self) -> String {
        let email = format!("hub-b-{}@example.com", Uuid::new_v4());
        let (status, value) = self
            .call(
                Method::POST,
                "/api/v1/auth/register",
                None,
                json!({ "email": email, "password": "kepler-test-pass" }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{value}");
        value["token"].as_str().expect("token").to_string()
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
            .expect("project")
            .parse()
            .expect("uuid")
    }

    async fn create_task(&self, token: &str, project_id: Uuid, title: &str) -> Uuid {
        let (status, value) = self
            .call(
                Method::POST,
                "/api/v1/tasks",
                Some(token),
                json!({ "projectId": project_id, "title": title, "status": "todo" }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{value}");
        value["task"]["id"]
            .as_str()
            .expect("task")
            .parse()
            .expect("uuid")
    }

    async fn start_session(
        &self,
        token: &str,
        project_id: Option<Uuid>,
        name: &str,
    ) -> (String, String) {
        let pane = format!("w{}:p1", &Uuid::new_v4().simple().to_string()[..6]);
        let mut body =
            json!({ "paneId": pane, "name": name, "cliId": "claude-code", "state": "working" });
        if let Some(project_id) = project_id {
            body["projectId"] = json!(project_id);
        }
        let (status, value) = self
            .call(Method::POST, "/api/v1/herdr/sessions", Some(token), body)
            .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        (
            value["session"]["id"]
                .as_str()
                .expect("session id")
                .to_string(),
            value["session"]["paneId"]
                .as_str()
                .expect("pane id")
                .to_string(),
        )
    }
}

async fn api_state(database_url: &str) -> AppState {
    AppState::new(database_url).await.expect("database")
}

#[tokio::test]
async fn handoff_reaches_session_b_and_its_read_receipt_is_visible() {
    let Some(database_url) = std::env::var("KEPLER_TEST_DATABASE_URL").ok() else {
        return;
    };
    let server = Server::start(&database_url).await;
    let token = server.register().await;
    let project = server.create_project(&token, "Hub B project").await;
    let other_project = server.create_project(&token, "Hub B other").await;
    let task_id = server
        .create_task(&token, project, "Ship the handoff board")
        .await;
    let (session_a, _pane_a) = server
        .start_session(&token, Some(project), "session A")
        .await;
    let (session_b, pane_b) = server
        .start_session(&token, Some(project), "session B")
        .await;
    let (session_c, _pane_c) = server
        .start_session(&token, Some(other_project), "session C")
        .await;

    let (status, created) = server
        .call(
            Method::POST,
            &format!("/api/v1/projects/{project}/messages"),
            Some(&token),
            json!({
                "taskId": task_id,
                "fromSessionId": session_a,
                "toSessionId": session_b,
                "subject": "Take the board task",
                "body": "The card is ready for review."
            }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let message_id = created["message"]["id"].as_str().expect("id").to_string();
    assert_eq!(created["message"]["taskId"], task_id.to_string());
    assert_eq!(created["message"]["fromSessionId"], session_a.as_str());
    assert_eq!(created["message"]["toSessionId"], session_b.as_str());
    assert!(created["message"].get("readAt").is_none());

    let (status, inbox_b) = server
        .call(
            Method::GET,
            &format!("/api/v1/projects/{project}/messages?sessionId={session_b}"),
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{inbox_b}");
    assert_eq!(inbox_b["unreadCount"], 1);
    assert_eq!(inbox_b["messages"].as_array().expect("messages").len(), 1);
    assert_eq!(inbox_b["messages"][0]["id"], message_id.as_str());

    let (status, inbox_a) = server
        .call(
            Method::GET,
            &format!("/api/v1/projects/{project}/messages?sessionId={session_a}"),
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{inbox_a}");
    assert_eq!(inbox_a["unreadCount"], 0);
    assert!(inbox_a["messages"].as_array().expect("messages").is_empty());

    let (status, read) = server
        .call(
            Method::POST,
            &format!("/api/v1/projects/{project}/messages/{message_id}/read"),
            Some(&token),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{read}");
    let read_at = read["message"]["readAt"]
        .as_str()
        .expect("readAt")
        .to_string();
    let (status, read_again) = server
        .call(
            Method::PATCH,
            &format!("/api/v1/projects/{project}/messages/{message_id}"),
            Some(&token),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{read_again}");
    assert_eq!(read_again["message"]["readAt"], read_at.as_str());

    let (_, inbox_b_after) = server
        .call(
            Method::GET,
            &format!("/api/v1/projects/{project}/messages?sessionId={session_b}&unreadOnly=true"),
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(inbox_b_after["unreadCount"], 0);
    assert!(inbox_b_after["messages"]
        .as_array()
        .expect("messages")
        .is_empty());

    let (_, board) = server
        .call(
            Method::GET,
            &format!("/api/v1/projects/{project}/messages"),
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(board["messages"][0]["readAt"], read_at.as_str());

    let (_, tasks) = server
        .call(Method::GET, "/api/v1/tasks", Some(&token), Value::Null)
        .await;
    let card = tasks["tasks"]
        .as_array()
        .expect("tasks")
        .iter()
        .find(|item| item["id"] == task_id.to_string())
        .expect("task");
    assert!(card["events"]
        .as_array()
        .expect("events")
        .iter()
        .any(|event| event["type"] == "handoff"));

    let (status, refused) = server
        .call(
            Method::POST,
            &format!("/api/v1/projects/{project}/messages"),
            Some(&token),
            json!({
                "fromSessionId": session_a,
                "toSessionId": session_c,
                "subject": "Cross project",
                "body": "Must be refused."
            }),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");

    let other_task = server
        .create_task(&token, other_project, "Other project task")
        .await;
    let (status, refused_task) = server
        .call(
            Method::POST,
            &format!("/api/v1/projects/{project}/messages"),
            Some(&token),
            json!({
                "taskId": other_task,
                "fromSessionId": session_a,
                "toSessionId": pane_b,
                "subject": "Wrong task",
                "body": "Must be refused."
            }),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused_task}");

    // A second control plane on the same database reads the same message and task.
    let restarted = Server::start(&database_url).await;
    let (status, persisted) = restarted
        .call(
            Method::GET,
            &format!("/api/v1/projects/{project}/messages"),
            Some(&token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{persisted}");
    assert!(persisted["messages"]
        .as_array()
        .expect("messages")
        .iter()
        .any(|item| item["id"] == message_id.as_str()));
    let (_, tasks_after) = restarted
        .call(Method::GET, "/api/v1/tasks", Some(&token), Value::Null)
        .await;
    assert!(tasks_after["tasks"]
        .as_array()
        .expect("tasks")
        .iter()
        .any(|item| item["id"] == task_id.to_string()));
}
