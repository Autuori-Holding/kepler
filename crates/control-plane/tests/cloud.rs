//! Read-only cloud infrastructure endpoints against a real PostgreSQL.
//! Runs only with `KEPLER_TEST_DATABASE_URL`; skipped otherwise.

use std::time::Duration;

use kepler_control_plane::{api, state::AppState};
use reqwest::StatusCode;
use serde_json::json;

const TEST_TIMEOUT: Duration = Duration::from_secs(120);

macro_rules! guarded_test {
    ($(#[$meta:meta])* async fn $name:ident() $body:block) => {
        $(#[$meta])*
        async fn $name() {
            let name = stringify!($name);
            if tokio::time::timeout(TEST_TIMEOUT, async move $body)
                .await
                .is_err()
            {
                panic!(
                    "test {name} timed out after {} s; report: the test did not finish within the per-test timeout",
                    TEST_TIMEOUT.as_secs()
                );
            }
        }
    };
}

struct Server {
    url: String,
    http: reqwest::Client,
}

impl Server {
    async fn get(&self, path: &str, token: Option<&str>) -> (StatusCode, serde_json::Value) {
        let mut request = self.http.get(format!("{}{path}", self.url));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        let response = request.send().await.expect("request");
        let status = response.status();
        (
            status,
            response.json().await.unwrap_or(serde_json::Value::Null),
        )
    }

    async fn register(&self) -> String {
        let email = format!("cloud-{}@example.com", uuid::Uuid::new_v4());
        let response = self
            .http
            .post(format!("{}/api/v1/auth/register", self.url))
            .json(&json!({ "email": email, "password": "kepler-test-pass" }))
            .send()
            .await
            .expect("request");
        let status = response.status();
        let value: serde_json::Value = response.json().await.expect("json");
        assert_eq!(status, StatusCode::CREATED, "{value}");
        value["token"].as_str().expect("token").to_string()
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

guarded_test! {
#[tokio::test]
async fn cloud_endpoints_are_authenticated_and_read_only() {
    let Some(server) = server().await else {
        return;
    };
    let token = server.register().await;

    // Missing session: the endpoints are protected by bearer auth.
    let (status, _) = server.get("/api/v1/cloud/ovh/status", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = server.get("/api/v1/cloud/ovh/config", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Any authenticated organization member can read OVH state (viewers too).
    let (status, value) = server.get("/api/v1/cloud/ovh/status", Some(&token)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value["status"], "ok");
    for field in [
        "os", "hostname", "kernel", "uptime", "ip", "ram", "disk", "cpu",
        "services", "username",
    ] {
        assert!(value[field].is_object() || value[field].is_string(),
            "missing status field {field}: {value}");
    }
    for service in ["docker", "ssh", "ufw", "fail2ban"] {
        assert!(
            value["services"][service].is_boolean(),
            "services.{service} must be boolean"
        );
    }

    let (status, value) = server.get("/api/v1/cloud/ovh/config", Some(&token)).await;
    assert_eq!(status, StatusCode::OK);
    for field in [
        "hostname", "timezone", "locale", "username", "ssh_key_path", "git_username",
        "git_email", "default_branch", "git_editor", "mirror_country",
    ] {
        assert!(
            value[field].is_string(),
            "missing config field {field}: {value}"
        );
    }
}
}
