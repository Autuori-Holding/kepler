//! Memory defense policy and write choke points over HTTP against a real PostgreSQL.
//!
//! Runs only with `KEPLER_TEST_DATABASE_URL`, like the other PostgreSQL tests. Every case uses
//! fresh accounts and unique markers so a shared database does not change the outcome.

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
            user_id: text(&value["user"]["id"]).parse().expect("user id"),
            organization_id: text(&value["organization"]["id"])
                .parse()
                .expect("organization id"),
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
        state,
        http: reqwest::Client::new(),
    })
}

async fn audit_entries(server: &Server, account: &Account) -> Vec<Value> {
    let (status, value) = server
        .call(
            Method::GET,
            "/api/v1/audit-logs",
            Some(&account.token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    value["auditLogs"].as_array().cloned().unwrap_or_default()
}

#[tokio::test]
async fn policy_endpoints_redaction_block_exclusion_and_audit_never_echo_raw_secrets() {
    let Some(server) = server().await else {
        return;
    };
    let owner = server.register().await;
    let marker = Uuid::new_v4().simple().to_string();
    let github_secret = ["ghp", "_", "1234567890abcdef"].concat();
    let db_secret = "sup3rsecretpass";

    // Default policy: enabled, redact, no excluded labels.
    let (status, value) = server
        .call(
            Method::GET,
            "/api/v1/memory/defense-policy",
            Some(&owner.token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["enabled"], true);
    assert_eq!(value["action"], "redact");
    assert_eq!(value["excludedLabels"], json!([]));

    // A write with a token and a database URL is redacted before storage.
    let title = format!("Deploy note {marker}");
    let (status, value) = server
        .call(
            Method::POST,
            "/api/v1/memory",
            Some(&owner.token),
            json!({
                "title": title,
                "content": format!("token {github_secret} and postgres://app:{db_secret}@db.example.invalid/app"),
            }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    let entry_id = text(&value["entry"]["id"]);
    let content = text(&value["entry"]["content"]);
    assert!(!content.contains(&github_secret), "{content}");
    assert!(!content.contains(db_secret), "{content}");
    assert!(content.contains("[REDACTED_GITHUB_TOKEN]"), "{content}");
    assert!(
        content.contains("postgres://[REDACTED]@db.example.invalid/app"),
        "{content}"
    );

    let stored: Vec<String> = sqlx::query_scalar(
        "SELECT content FROM scoped_brain_entries WHERE organization_id = $1 AND title = $2",
    )
    .bind(owner.organization_id)
    .bind(&title)
    .fetch_all(&server.state.db)
    .await
    .expect("stored rows");
    assert_eq!(stored.len(), 1);
    assert!(!stored[0].contains(&github_secret) && !stored[0].contains(db_secret));
    let versions: Vec<String> = sqlx::query_scalar(
        "SELECT v.content FROM scoped_brain_entry_versions v \
         JOIN scoped_brain_entries e ON e.id = v.entry_id \
         WHERE e.organization_id = $1 AND e.title = $2",
    )
    .bind(owner.organization_id)
    .bind(&title)
    .fetch_all(&server.state.db)
    .await
    .expect("version rows");
    assert!(!versions.is_empty());
    assert!(versions
        .iter()
        .all(|text| !text.contains(&github_secret) && !text.contains(db_secret)));

    // The redaction audit carries labels and fingerprints only.
    let logs = audit_entries(&server, &owner).await;
    let redacted = logs
        .iter()
        .find(|entry| entry["action"] == "memory_defense.redacted")
        .expect("redaction audit entry");
    let details = text(&redacted["details"]);
    assert!(details.contains("github_token"), "{details}");
    assert!(details.contains("sha256:"), "{details}");
    assert!(!details.contains(&github_secret), "{details}");
    assert!(!details.contains(db_secret), "{details}");

    // Only an owner/admin can change the policy; a viewer still reads it.
    let viewer = server.register().await;
    sqlx::query("UPDATE memberships SET role = 'viewer' WHERE user_id = $1")
        .bind(viewer.user_id)
        .execute(&server.state.db)
        .await
        .expect("demote viewer");
    let (status, value) = server
        .call(
            Method::PUT,
            "/api/v1/memory/defense-policy",
            Some(&viewer.token),
            json!({ "action": "block" }),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");
    let (status, _) = server
        .call(
            Method::GET,
            "/api/v1/memory/defense-policy",
            Some(&viewer.token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Switch to block and exclude email PII.
    let (status, value) = server
        .call(
            Method::PUT,
            "/api/v1/memory/defense-policy",
            Some(&owner.token),
            json!({ "enabled": true, "action": "block", "excludedLabels": ["pii_email"] }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["action"], "block");
    assert_eq!(value["excludedLabels"], json!(["pii_email"]));
    assert!(value["updatedAt"].is_string(), "{value}");
    let logs = audit_entries(&server, &owner).await;
    let updated = logs
        .iter()
        .find(|entry| entry["action"] == "memory_defense.policy_updated")
        .expect("policy audit entry");
    let details = text(&updated["details"]);
    assert!(details.contains("policyFingerprint"), "{details}");

    // Unknown labels and actions are validation errors.
    let (status, _) = server
        .call(
            Method::PUT,
            "/api/v1/memory/defense-policy",
            Some(&owner.token),
            json!({ "excludedLabels": ["not_a_real_label"] }),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, _) = server
        .call(
            Method::PUT,
            "/api/v1/memory/defense-policy",
            Some(&owner.token),
            json!({ "action": "allow" }),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // Block refuses the write with 422, does not echo the secret, and stores nothing.
    let blocked_secret = "sk-abcdefghijklmnopqrstuvwx";
    let blocked_title = format!("Blocked note {marker}");
    let (status, value) = server
        .call(
            Method::POST,
            "/api/v1/memory",
            Some(&owner.token),
            json!({ "title": blocked_title, "content": format!("key {blocked_secret}") }),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{value}");
    let body = value.to_string();
    assert!(!body.contains(blocked_secret), "{body}");
    assert!(body.contains("api_key"), "{body}");
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scoped_brain_entries WHERE organization_id = $1 AND title = $2",
    )
    .bind(owner.organization_id)
    .bind(&blocked_title)
    .fetch_one(&server.state.db)
    .await
    .expect("count");
    assert_eq!(count, 0);
    let logs = audit_entries(&server, &owner).await;
    let blocked = logs
        .iter()
        .find(|entry| entry["action"] == "memory_defense.blocked")
        .expect("blocked audit entry");
    let details = text(&blocked["details"]);
    assert!(details.contains("sha256:"), "{details}");
    assert!(!details.contains(blocked_secret), "{details}");

    // Excluded label: an email-only write succeeds while block is active.
    let contact_email = format!("person-{marker}@example.invalid");
    let (status, value) = server
        .call(
            Method::POST,
            "/api/v1/memory",
            Some(&owner.token),
            json!({
                "title": format!("Contact note {marker}"),
                "content": format!("write to {contact_email}"),
            }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    assert!(text(&value["entry"]["content"]).contains(&contact_email));

    // Block also refuses an update; the old redacted content stays and no raw secret appears.
    let patch_secret = ["ghp", "_", "abcdef1234567890"].concat();
    let (status, value) = server
        .call(
            Method::PATCH,
            &format!("/api/v1/memory/{entry_id}"),
            Some(&owner.token),
            json!({ "content": format!("updated token {patch_secret}") }),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{value}");
    assert!(!value.to_string().contains(&patch_secret));
    let still: String = sqlx::query_scalar(
        "SELECT content FROM scoped_brain_entries WHERE organization_id = $1 AND id = $2",
    )
    .bind(owner.organization_id)
    .bind(entry_id.parse::<Uuid>().expect("entry id"))
    .fetch_one(&server.state.db)
    .await
    .expect("content");
    assert!(!still.contains(&patch_secret), "{still}");
    assert!(still.contains("[REDACTED_GITHUB_TOKEN]"), "{still}");

    // Back to redact: the update is stored redacted, in the row and its new version.
    let (status, value) = server
        .call(
            Method::PUT,
            "/api/v1/memory/defense-policy",
            Some(&owner.token),
            json!({ "action": "redact" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let (status, value) = server
        .call(
            Method::PATCH,
            &format!("/api/v1/memory/{entry_id}"),
            Some(&owner.token),
            json!({ "content": format!("updated token {patch_secret}") }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let patched = text(&value["entry"]["content"]);
    assert!(!patched.contains(&patch_secret), "{patched}");
    assert!(patched.contains("[REDACTED_GITHUB_TOKEN]"), "{patched}");
    let all_contents: Vec<String> = sqlx::query_scalar(
        "SELECT content FROM scoped_brain_entries WHERE organization_id = $1 \
         UNION ALL \
         SELECT v.content FROM scoped_brain_entry_versions v \
         JOIN scoped_brain_entries e ON e.id = v.entry_id WHERE e.organization_id = $1",
    )
    .bind(owner.organization_id)
    .fetch_all(&server.state.db)
    .await
    .expect("all contents");
    assert!(all_contents
        .iter()
        .all(|text| !text.contains(&patch_secret) && !text.contains(&github_secret)));
}
