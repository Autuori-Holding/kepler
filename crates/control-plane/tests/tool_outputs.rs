//! Tool output persistence, retrieval, search, scoping and purge against PostgreSQL.
//!
//! Runs only with `KEPLER_TEST_DATABASE_URL`. The engine case also proves that the full output is
//! written to `tool_outputs` before the swarm engine builds its bounded preview and retry handle.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use kepler_agent_adapters::GENERIC_CLI_RUNTIME;
use kepler_agent_runtime::AgentRuntimeManager;
use kepler_control_plane::{
    api,
    state::AppState,
    tool_outputs::{ControlPlaneOutputSink, NewToolOutput, ToolOutputRecord},
};
use kepler_swarm_engine::{
    AgentLaunch, OutputKind, PlannedTask, SwarmConfig, SwarmEngine, SwarmPlan, TaskOutcome,
    TaskReport, WorktreeManager,
};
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
    organization_id: Uuid,
}

struct Work {
    project: Uuid,
    run: Uuid,
    task: Uuid,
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

    async fn get(&self, path: &str, who: &Account) -> (StatusCode, Value) {
        self.call(Method::GET, path, Some(&who.token), Value::Null)
            .await
    }

    async fn post(&self, path: &str, who: &Account, body: Value) -> (StatusCode, Value) {
        self.call(Method::POST, path, Some(&who.token), body).await
    }

    async fn register(&self) -> Account {
        let email = format!("tool-outputs-{}@example.com", Uuid::new_v4());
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
            organization_id: text(&value["organization"]["id"])
                .parse()
                .expect("organization id"),
        }
    }

    async fn work(&self, who: &Account) -> Work {
        let (status, project) = self
            .post("/api/v1/projects", who, json!({ "name": "Tool outputs" }))
            .await;
        assert!(status.is_success(), "{status} {project}");
        let project: Uuid = text(&project["id"]).parse().expect("project id");
        let (status, run) = self
            .post(
                "/api/v1/runs",
                who,
                json!({ "project_id": project, "goal": "keep the full output" }),
            )
            .await;
        assert!(status.is_success(), "{status} {run}");
        let run: Uuid = text(&run["id"]).parse().expect("run id");
        let (status, task) = self
            .post(
                &format!("/api/v1/runs/{run}/tasks"),
                who,
                json!({ "agent": "a", "title": "worker", "acceptance_criteria": "it works" }),
            )
            .await;
        assert!(status.is_success(), "{status} {task}");
        let task: Uuid = text(&task["id"]).parse().expect("task id");
        Work { project, run, task }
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

#[allow(clippy::too_many_arguments)]
async fn insert_output(
    server: &Server,
    organization_id: Uuid,
    project_id: Option<Uuid>,
    run_id: Option<Uuid>,
    task_id: Option<Uuid>,
    kind: &str,
    label: &str,
    content: &str,
    truncated: bool,
    total_bytes: u64,
) -> ToolOutputRecord {
    server
        .state
        .tool_outputs
        .create(NewToolOutput {
            organization_id,
            project_id,
            run_id,
            task_id,
            kind: kind.to_string(),
            label: label.to_string(),
            content: content.to_string(),
            total_bytes,
            truncated,
        })
        .await
        .expect("insert tool output")
}

#[tokio::test]
async fn retrieval_paginates_searches_scopes_and_marks_truncation() {
    let Some(server) = server().await else {
        return;
    };
    let owner = server.register().await;
    let other = server.register().await;
    let work = server.work(&owner).await;
    let other_work = server.work(&other).await;

    let mut content = String::from("BEGIN-TOOL-OUTPUT ");
    for index in 0..900 {
        content.push_str(&format!("line-{index:03} padding padding padding\n"));
    }
    content.push_str("needleaftertailxyz\nEND-TOOL-OUTPUT");
    let record = insert_output(
        &server,
        owner.organization_id,
        Some(work.project),
        Some(work.run),
        Some(work.task),
        "worker",
        "worker: attempt 1",
        &content,
        false,
        content.len() as u64,
    )
    .await;
    assert_eq!(record.bytes, content.len() as i64);
    assert_eq!(record.sha256.len(), 64);

    // The full output is returned in bounded chunks; no chunk is silently dropped or repeated.
    let mut assembled = String::new();
    let mut offset = 0usize;
    let mut pages = 0;
    loop {
        let (status, body) = server
            .get(
                &format!(
                    "/api/v1/tool-outputs/{}?offset={offset}&limit=4000",
                    record.handle
                ),
                &owner,
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(text(&body["handle"]), record.handle);
        assert_eq!(body["truncated"], false);
        assert_eq!(body["bytes"], content.len());
        let chunk = text(&body["content"]);
        assert!(chunk.chars().count() <= 4000);
        assembled.push_str(&chunk);
        pages += 1;
        match body["nextOffset"].as_u64() {
            Some(next) => offset = next as usize,
            None => break,
        }
    }
    assert!(pages >= 3, "the output must need several pages: {pages}");
    assert_eq!(assembled, content);

    let (status, body) = server
        .get(
            &format!("/api/v1/tool-outputs/{}?limit=999999", record.handle),
            &owner,
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");

    // Search finds the marker in the middle of the output, well past the old tail cutoff.
    let (status, found) = server
        .get(
            &format!(
                "/api/v1/tool-outputs/search?q=needleaftertailxyz&runId={}&projectId={}",
                work.run, work.project
            ),
            &owner,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{found}");
    let items = found["items"].as_array().expect("items");
    assert_eq!(items.len(), 1, "{found}");
    assert_eq!(text(&items[0]["handle"]), record.handle);
    assert_eq!(text(&items[0]["kind"]), "worker");
    assert!(
        text(&items[0]["snippet"]).contains("needleaftertailxyz"),
        "{found}"
    );
    assert!(text(&items[0]["snippet"]).chars().count() <= 400);

    // Search can also match by kind and by a substring through the parameterized fallback.
    let (status, found) = server
        .get(
            "/api/v1/tool-outputs/search?q=BEGIN-TOOL-OUTPUT&kind=verify",
            &owner,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert_eq!(found["items"].as_array().expect("items").len(), 0);
    let (status, invalid) = server
        .get("/api/v1/tool-outputs/search?q=needle&kind=sqlite", &owner)
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{invalid}");

    // Another organization cannot read, search or filter by the owner's output.
    let (status, _) = server
        .get(&format!("/api/v1/tool-outputs/{}", record.handle), &other)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, found) = server
        .get("/api/v1/tool-outputs/search?q=needleaftertailxyz", &other)
        .await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert_eq!(found["items"].as_array().expect("items").len(), 0);
    let (status, _) = server
        .get(
            &format!(
                "/api/v1/tool-outputs/{}?projectId={}",
                record.handle, other_work.project
            ),
            &owner,
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, _) = server
        .get(
            &format!(
                "/api/v1/tool-outputs/search?q=needleaftertailxyz&runId={}",
                other_work.run
            ),
            &owner,
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // A row created with explicit truncation metadata keeps the flag and both byte sizes.
    let truncated = insert_output(
        &server,
        owner.organization_id,
        Some(work.project),
        Some(work.run),
        Some(work.task),
        "verify",
        "verify: attempt 1",
        "TRUNCATED-HEAD\n... [9000 bytes omitted] ...\nTRUNCATED-TAIL",
        true,
        12000,
    )
    .await;
    let (status, body) = server
        .get(
            &format!("/api/v1/tool-outputs/{}", truncated.handle),
            &owner,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["truncated"], true);
    assert_eq!(body["bytes"], truncated.content.len());
    assert_eq!(body["totalBytes"], 12000);
    assert_eq!(text(&body["kind"]), "verify");
    let (status, found) = server
        .get("/api/v1/tool-outputs/search?q=TRUNCATED-HEAD", &owner)
        .await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert!(found["items"]
        .as_array()
        .expect("items")
        .iter()
        .any(|item| item["truncated"] == true));
}

#[tokio::test]
async fn purge_retention_removes_by_age_and_size_and_writes_an_audit_entry() {
    let Some(server) = server().await else {
        return;
    };
    let owner = server.register().await;
    let other = server.register().await;
    let work = server.work(&owner).await;
    let other_work = server.work(&other).await;

    let old = insert_output(
        &server,
        owner.organization_id,
        Some(work.project),
        Some(work.run),
        Some(work.task),
        "worker",
        "old",
        "old output content",
        false,
        18,
    )
    .await;
    sqlx::query("UPDATE tool_outputs SET created_at = now() - interval '40 days' WHERE id = $1")
        .bind(old.id)
        .execute(&server.state.db)
        .await
        .expect("age row");
    let recent = insert_output(
        &server,
        owner.organization_id,
        Some(work.project),
        Some(work.run),
        Some(work.task),
        "worker",
        "recent",
        "recent output content",
        false,
        21,
    )
    .await;
    let foreign = insert_output(
        &server,
        other.organization_id,
        Some(other_work.project),
        Some(other_work.run),
        Some(other_work.task),
        "worker",
        "foreign",
        "foreign output content",
        false,
        22,
    )
    .await;

    // A viewer cannot purge.
    let viewer = server.register().await;
    sqlx::query("UPDATE memberships SET role = 'viewer' WHERE user_id = $1")
        .bind(viewer.user_id)
        .execute(&server.state.db)
        .await
        .expect("demote viewer");
    let (status, body) = server
        .post(
            "/api/v1/tool-outputs/purge",
            &viewer,
            json!({ "olderThanDays": 0 }),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    // The other organization's explicit purge removes only its own row.
    let (status, body) = server
        .post("/api/v1/tool-outputs/purge", &other, json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _) = server
        .get(&format!("/api/v1/tool-outputs/{}", foreign.handle), &other)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    for kept in [&old, &recent] {
        let (status, body) = server
            .get(&format!("/api/v1/tool-outputs/{}", kept.handle), &owner)
            .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "purge is scoped by organization: {body}"
        );
    }

    let (status, body) = server
        .post(
            "/api/v1/tool-outputs/purge",
            &owner,
            json!({ "olderThanDays": 30 }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["deleted"], 1, "{body}");
    let (status, _) = server
        .get(&format!("/api/v1/tool-outputs/{}", old.handle), &owner)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = server
        .get(&format!("/api/v1/tool-outputs/{}", recent.handle), &owner)
        .await;
    assert_eq!(status, StatusCode::OK);

    // Size cap keeps the newest rows that fit and deletes the older ones.
    let first = insert_output(
        &server,
        owner.organization_id,
        Some(work.project),
        Some(work.run),
        Some(work.task),
        "worker",
        "first",
        &"a".repeat(100),
        false,
        100,
    )
    .await;
    let second = insert_output(
        &server,
        owner.organization_id,
        Some(work.project),
        Some(work.run),
        Some(work.task),
        "worker",
        "second",
        &"b".repeat(100),
        false,
        100,
    )
    .await;
    let (status, body) = server
        .post(
            "/api/v1/tool-outputs/purge",
            &owner,
            json!({ "maxBytes": 150 }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["deleted"], 2, "{body}");

    let (status, first_get) = server
        .get(&format!("/api/v1/tool-outputs/{}", first.handle), &owner)
        .await;
    let (status_second, second_get) = server
        .get(&format!("/api/v1/tool-outputs/{}", second.handle), &owner)
        .await;
    assert_eq!(status_second, StatusCode::OK, "{second_get}");
    assert_eq!(status, StatusCode::NOT_FOUND, "{first_get}");

    let audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_events WHERE organization_id = $1 AND action = 'tool_output:purge'",
    )
    .bind(owner.organization_id)
    .fetch_one(&server.state.db)
    .await
    .expect("audit count");
    assert!(audit_count >= 2, "purge is audited: {audit_count}");

    // Explicit empty purge removes the whole organization bucket.
    let (status, body) = server
        .post("/api/v1/tool-outputs/purge", &owner, json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["deleted"].as_u64().unwrap_or(0) >= 1);
    let (status, _) = server
        .get(&format!("/api/v1/tool-outputs/{}", second.handle), &owner)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

fn unique_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("kepler-tool-outputs-{label}-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn git(dir: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args([
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .expect("git");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).to_string()
}

fn init_repo() -> PathBuf {
    let dir = unique_dir("repo");
    git(&dir, &["init", "-q"]);
    std::fs::write(dir.join("README.md"), "seed\n").expect("write");
    git(&dir, &["add", "-A"]);
    git(&dir, &["commit", "-q", "-m", "seed"]);
    dir
}

fn task_report_has_reference(report: &TaskReport) -> bool {
    let Some(handle) = report.worker_output_id.as_deref() else {
        return false;
    };
    report.worker_output.contains(&format!(
        "[output {handle}: {} B",
        report.worker_output_bytes
    ))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn engine_persists_the_full_output_before_the_preview_tail_and_verify_reference() {
    let Some(server) = server().await else {
        return;
    };
    let owner = server.register().await;
    let work = server.work(&owner).await;

    let repo = init_repo();
    let worktrees = unique_dir("worktrees");
    let script = "echo x > a.txt; printf 'BEGIN-MARKER\\n'; i=0; while [ $i -lt 300 ]; do \
        if [ $i -eq 120 ]; then printf 'needleaftertailxyz\\n'; fi; \
        printf 'line-%03d padding padding padding\\n' $i; i=$((i + 1)); done; \
        printf 'END-MARKER\\n'";
    let mut task = PlannedTask {
        id: "a".to_string(),
        prompt: script.to_string(),
        owned_paths: vec!["a.txt".to_string()],
        depends_on: Vec::new(),
        launch: None,
        verify: None,
        read_only: false,
    };
    task.verify = Some("printf 'VERIFY-NEEDLE'; printf ' verification padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding padding' ".to_string());
    let mut config = SwarmConfig::new(AgentLaunch {
        runtime: GENERIC_CLI_RUNTIME.to_string(),
        command: "sh".to_string(),
        base_args: vec!["-c".to_string()],
        model: None,
        fallbacks: Vec::new(),
        timeout_secs: Some(30),
        env: BTreeMap::new(),
    });
    config.inject_guidance = false;
    config.max_retries = 0;
    config.output_limit = 500;
    // The engine tests run on runners without user namespaces; the sandbox has its own test.
    config.verify_sandbox = false;

    let sink = std::sync::Arc::new(ControlPlaneOutputSink::new(
        server.state.tool_outputs.clone(),
        owner.organization_id,
        work.project,
        work.run,
        BTreeMap::from([("a".to_string(), work.task)]),
        None,
    ));
    let engine = SwarmEngine::new(
        AgentRuntimeManager::new(),
        WorktreeManager::new(&repo, &worktrees),
        config,
    )
    .with_output_sink(sink)
    .with_output_kind(OutputKind::Worker);

    let report = engine
        .run(SwarmPlan {
            goal: "tool outputs".to_string(),
            tasks: vec![task],
        })
        .await
        .expect("swarm runs");
    let result = &report.tasks[0];
    assert_eq!(result.outcome, TaskOutcome::Succeeded, "{result:?}");
    assert!(task_report_has_reference(result), "{result:?}");
    let worker_handle = result
        .worker_output_id
        .clone()
        .expect("worker output handle");
    assert!(
        result.worker_output.contains("BEGIN-MARKER"),
        "preview keeps the start: {}",
        result.worker_output
    );
    assert!(
        result.worker_output.contains("END-MARKER"),
        "preview keeps the end: {}",
        result.worker_output
    );
    assert!(
        !result.worker_output.contains("needleaftertailxyz"),
        "the middle is not in the bounded preview: {}",
        result.worker_output
    );
    assert!(
        result.worker_output.chars().count() < 900,
        "preview plus handle is bounded: {}",
        result.worker_output.chars().count()
    );
    assert!(!result.worker_output_truncated);
    assert!(
        result.verify_output_id.is_some(),
        "verify output has a handle"
    );
    assert!(result
        .verify_output
        .as_deref()
        .unwrap_or_default()
        .contains("VERIFY-NEEDLE"));

    let full_worker = server
        .state
        .tool_outputs
        .full_content(owner.organization_id, &worker_handle)
        .await
        .expect("read stored worker output")
        .expect("worker output row");
    assert!(full_worker.starts_with("BEGIN-MARKER"));
    assert!(full_worker.contains("needleaftertailxyz"));
    assert!(full_worker.ends_with("END-MARKER\n"));
    assert!(
        full_worker.len() > 8000,
        "the full output is far past the tail"
    );
    assert_eq!(
        full_worker.len() as i64,
        result.worker_output_bytes as i64,
        "the stored full output is the size reported on the handle line"
    );

    let stored_row: (String, String, Option<Uuid>, Option<Uuid>, bool) = sqlx::query_as(
        "SELECT kind, label, run_id, task_id, truncated FROM tool_outputs WHERE handle = $1",
    )
    .bind(&worker_handle)
    .fetch_one(&server.state.db)
    .await
    .expect("stored row");
    assert_eq!(stored_row.0, "worker");
    assert!(stored_row.1.contains("worker"));
    assert_eq!(stored_row.2, Some(work.run));
    assert_eq!(stored_row.3, Some(work.task));
    assert!(!stored_row.4);

    let verify_handle = result.verify_output_id.clone().expect("verify handle");
    let stored_verify: (String, String) =
        sqlx::query_as("SELECT kind, content FROM tool_outputs WHERE handle = $1")
            .bind(&verify_handle)
            .fetch_one(&server.state.db)
            .await
            .expect("stored verify row");
    assert_eq!(stored_verify.0, "verify");
    assert!(stored_verify.1.contains("VERIFY-NEEDLE"));

    // The HTTP search finds the middle marker from the stored full text, not from the preview.
    let (status, found) = server
        .get(
            &format!(
                "/api/v1/tool-outputs/search?q=needleaftertailxyz&runId={}",
                work.run
            ),
            &owner,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{found}");
    let items = found["items"].as_array().expect("items");
    assert_eq!(items.len(), 1, "{found}");
    assert_eq!(text(&items[0]["handle"]), worker_handle);

    // The evidence writer receives the bounded preview/reference, not the full output.
    let evidence = server
        .post(
            &format!("/api/v1/tasks/{}/evidence", work.task),
            &owner,
            json!({
                "run_id": work.run,
                "commit_sha": "abc",
                "commands": ["true"],
                "exit_codes": [0],
                "test_report": result.worker_output.clone(),
                "passed": true
            }),
        )
        .await;
    assert_eq!(evidence.0, StatusCode::OK, "{evidence:?}");

    let _ = std::fs::remove_dir_all(&repo);
    let _ = std::fs::remove_dir_all(&worktrees);
}
