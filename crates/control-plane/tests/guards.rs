//! Authentication, role and ownership guards, exercised over HTTP against a real PostgreSQL.
//!
//! Runs only with `KEPLER_TEST_DATABASE_URL`, like the store tests. Every case uses fresh accounts,
//! so a shared database does not change the outcome.

use kepler_control_plane::{api, state::AppState};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

struct Server {
    url: String,
    state: AppState,
    http: reqwest::Client,
}

struct Account {
    user_id: Uuid,
    token: String,
}

struct Work {
    project: String,
    run: String,
    task: String,
    workflow: String,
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

    async fn post(&self, path: &str, who: &Account, body: Value) -> (StatusCode, Value) {
        self.call(Method::POST, path, Some(&who.token), body).await
    }

    async fn created(&self, path: &str, who: &Account, body: Value) -> Value {
        let (status, value) = self.post(path, who, body).await;
        assert!(status.is_success(), "{path}: {status} {value}");
        value
    }

    async fn register(&self) -> Account {
        let email = format!("guards-{}@example.com", Uuid::new_v4());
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
            user_id: text(&value["user"]["id"]).parse().expect("user id"),
            token: text(&value["token"]),
        }
    }

    /// A project with one run, one task and one queued workflow.
    async fn work(&self, who: &Account) -> Work {
        let project = self
            .created("/api/v1/projects", who, json!({ "name": "Guards" }))
            .await;
        let project = text(&project["id"]);
        let run = self
            .created(
                "/api/v1/runs",
                who,
                json!({ "project_id": project, "goal": "guards" }),
            )
            .await;
        let run = text(&run["id"]);
        let task = self
            .created(
                &format!("/api/v1/runs/{run}/tasks"),
                who,
                json!({ "agent": "a", "title": "t", "acceptance_criteria": "c" }),
            )
            .await;
        let task = text(&task["id"]);
        let key = Uuid::new_v4().to_string();
        let workflow = self
            .created(
                "/api/v1/workflows",
                who,
                json!({ "run_id": run, "task_id": task, "workflow_type": "t", "idempotency_key": key }),
            )
            .await;
        Work {
            project,
            run,
            task,
            workflow: text(&workflow["id"]),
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
        state,
        http: reqwest::Client::new(),
    })
}

#[tokio::test]
async fn the_workflow_queue_is_closed_to_other_organizations() {
    let Some(server) = server().await else {
        return;
    };
    let owner = server.register().await;
    let other = server.register().await;
    let theirs = server.work(&owner).await;

    for path in ["/api/v1/workflows/claim", "/api/v1/workflows/recover"] {
        let (status, _) = server
            .call(Method::POST, path, None, json!({ "worker": "w" }))
            .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}");
    }

    // The other organization has nothing queued, while the owner does.
    let (status, body) = server
        .post("/api/v1/workflows/claim", &other, json!({ "worker": "w" }))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");

    // Claiming its own workflow by id returns that one, not the older one of the owner.
    let mine = server.work(&other).await;
    let claimed = server
        .created(
            &format!("/api/v1/workflows/{}/claim", mine.workflow),
            &other,
            json!({}),
        )
        .await;
    assert_eq!(text(&claimed["id"]), mine.workflow);

    let claimed = server
        .created("/api/v1/workflows/claim", &owner, json!({ "worker": "w" }))
        .await;
    assert_eq!(text(&claimed["id"]), theirs.workflow);
}

#[tokio::test]
async fn an_id_in_the_body_cannot_reach_another_organization() {
    let Some(server) = server().await else {
        return;
    };
    let owner = server.register().await;
    let other = server.register().await;
    let theirs = server.work(&owner).await;
    let mine = server.work(&other).await;

    let cases = [
        (
            "/api/v1/workflows".to_string(),
            json!({ "run_id": mine.run, "task_id": theirs.task, "workflow_type": "t" }),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            format!("/api/v1/tasks/{}/evidence", mine.task),
            json!({ "run_id": theirs.run, "commit_sha": "x", "commands": [], "exit_codes": [], "test_report": "", "passed": true }),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "/api/v1/creative/briefs".to_string(),
            json!({ "project_id": theirs.project, "title": "t", "art_direction": "a", "target_routes": ["/"] }),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "/api/v1/research/reports".to_string(),
            json!({ "project_id": theirs.project, "topic": "t" }),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "/api/v1/automations".to_string(),
            json!({ "project_id": theirs.project, "name": "n", "kind": "daily_self_evolve", "cron_expression": "0 6 * * *", "prompt": "" }),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
    ];
    for (path, body, expected) in cases {
        let (status, value) = server.post(&path, &other, body).await;
        assert_eq!(status, expected, "{path}: {value}");
    }
}

#[tokio::test]
async fn a_viewer_reads_and_changes_nothing() {
    let Some(server) = server().await else {
        return;
    };
    let viewer = server.register().await;
    let work = server.work(&viewer).await;
    sqlx::query("UPDATE memberships SET role = 'viewer' WHERE user_id = $1")
        .bind(viewer.user_id)
        .execute(&server.state.db)
        .await
        .expect("demote");

    let (status, _) = server
        .call(
            Method::GET,
            &format!("/api/v1/runs/{}", work.run),
            Some(&viewer.token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let changes = [
        (
            Method::POST,
            "/api/v1/runs".to_string(),
            json!({ "project_id": work.project, "goal": "g" }),
        ),
        (
            Method::PATCH,
            format!("/api/v1/tasks/{}", work.task),
            json!({ "status": "done" }),
        ),
        (
            Method::POST,
            format!("/api/v1/workflows/{}/cancel", work.workflow),
            json!({}),
        ),
        (
            Method::POST,
            "/api/v1/workflows/claim".to_string(),
            json!({ "worker": "w" }),
        ),
        (
            Method::POST,
            format!("/api/v1/agents/sessions/{}/input", Uuid::new_v4()),
            json!({ "input": "x" }),
        ),
    ];
    for (method, path, body) in changes {
        let (status, value) = server.call(method, &path, Some(&viewer.token), body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {value}");
    }

    let (status, _) = server
        .post("/api/v1/auth/logout", &viewer, Value::Null)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn the_desktop_owner_domain_cannot_be_registered() {
    let Some(server) = server().await else {
        return;
    };
    let email = format!(" Guards-{}@KEPLER.local ", Uuid::new_v4());
    let (status, body) = server
        .call(
            Method::POST,
            "/api/v1/auth/register",
            None,
            json!({ "email": email, "password": "kepler-test-pass" }),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
}

#[tokio::test]
async fn spawn_rejects_ids_that_do_not_pair() {
    let Some(server) = server().await else {
        return;
    };
    let owner = server.register().await;
    let work = server.work(&owner).await;
    let second = server
        .created("/api/v1/projects", &owner, json!({ "name": "Second" }))
        .await;
    let second_project = text(&second["id"]);

    // The run belongs to the first project, not to the second one named in the body.
    let (status, value) = server
        .post(
            "/api/v1/agents/sessions",
            &owner,
            json!({
                "command": "true",
                "prompt": "pairing check",
                "project_id": second_project,
                "run_id": work.run,
            }),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{value}");

    // A task id that is not in the named run is refused before anything spawns.
    let (status, value) = server
        .post(
            "/api/v1/agents/sessions",
            &owner,
            json!({
                "command": "true",
                "prompt": "pairing check",
                "project_id": work.project,
                "run_id": work.run,
                "task_id": Uuid::new_v4().to_string(),
            }),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{value}");

    // A run id that does not exist answers like any other missing run.
    let (status, value) = server
        .post(
            "/api/v1/agents/sessions",
            &owner,
            json!({
                "command": "true",
                "prompt": "pairing check",
                "project_id": work.project,
                "run_id": Uuid::new_v4().to_string(),
            }),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{value}");
}

#[tokio::test]
async fn idempotency_keys_are_scoped_to_the_run() {
    let Some(server) = server().await else {
        return;
    };
    let owner = server.register().await;
    let other = server.register().await;
    let mine = server.work(&owner).await;
    let theirs = server.work(&other).await;
    let key = Uuid::new_v4().to_string();

    let first = server
        .created(
            "/api/v1/workflows",
            &owner,
            json!({ "run_id": mine.run, "workflow_type": "t", "idempotency_key": key }),
        )
        .await;
    let retry = server
        .created(
            "/api/v1/workflows",
            &owner,
            json!({ "run_id": mine.run, "workflow_type": "t", "idempotency_key": key }),
        )
        .await;
    assert_eq!(
        text(&retry["id"]),
        text(&first["id"]),
        "a retry in one run returns the same workflow"
    );

    // The same key in another organization's run is an independent workflow, not a collision.
    let foreign = server
        .created(
            "/api/v1/workflows",
            &other,
            json!({ "run_id": theirs.run, "workflow_type": "t", "idempotency_key": key }),
        )
        .await;
    assert_ne!(text(&foreign["id"]), text(&first["id"]));
}
