//! Registration policy over HTTP against PostgreSQL: open while the workspace has no owner, closed
//! after the first account, and explicitly reopened by KEPLER_ALLOW_SIGNUP=true.
//!
//! Runs only with `KEPLER_TEST_DATABASE_URL`. It creates its own throwaway database because the
//! policy depends on the user table being empty.

use axum::http::StatusCode;
use kepler_control_plane::{api, state::AppState};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

async fn call(
    http: &reqwest::Client,
    url: &str,
    method: Method,
    path: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = http.request(method, format!("{url}{path}"));
    if !body.is_null() {
        request = request.json(&body);
    }
    let response = request.send().await.expect("request");
    let status = response.status();
    (status, response.json().await.unwrap_or(Value::Null))
}

#[tokio::test]
async fn registration_closes_after_the_first_owner_and_reopens_explicitly() {
    let Some(base) = std::env::var("KEPLER_TEST_DATABASE_URL").ok() else {
        return;
    };
    // This binary has a single test, so changing the process environment cannot race another case.
    std::env::remove_var("KEPLER_ALLOW_SIGNUP");

    let (head, _) = base.rsplit_once('/').expect("database url");
    let db_name = format!("kepler_signup_{}", Uuid::new_v4().simple());
    let admin_url = format!("{head}/postgres");
    let admin = sqlx::PgPool::connect(&admin_url)
        .await
        .expect("connect admin database");
    sqlx::query(&format!("CREATE DATABASE \"{db_name}\""))
        .execute(&admin)
        .await
        .expect("create test database");
    let url = format!("{head}/{db_name}");
    let state = AppState::new(&url).await.expect("state");
    let router = api::router(state.clone()).with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let server_url = format!("http://{}", listener.local_addr().expect("addr"));
    tokio::spawn(async move { axum::serve(listener, router).await.expect("serve") });
    let http = reqwest::Client::new();

    let (status, value) = call(
        &http,
        &server_url,
        Method::GET,
        "/api/v1/auth/status",
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["claimed"], false, "{value}");
    assert_eq!(value["signupOpen"], true, "{value}");

    let first = json!({
        "email": format!("owner-{}@example.com", Uuid::new_v4()),
        "password": "kepler-test-pass",
    });
    let (status, value) = call(
        &http,
        &server_url,
        Method::POST,
        "/api/v1/auth/register",
        first,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");

    let (status, value) = call(
        &http,
        &server_url,
        Method::GET,
        "/api/v1/auth/status",
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["claimed"], true, "{value}");
    assert_eq!(value["signupOpen"], false, "{value}");

    let second = json!({
        "email": format!("second-{}@example.com", Uuid::new_v4()),
        "password": "kepler-test-pass",
    });
    let (status, value) = call(
        &http,
        &server_url,
        Method::POST,
        "/api/v1/auth/register",
        second.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");

    std::env::set_var("KEPLER_ALLOW_SIGNUP", "true");
    let (status, value) = call(
        &http,
        &server_url,
        Method::GET,
        "/api/v1/auth/status",
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["signupOpen"], true, "{value}");
    let (status, value) = call(
        &http,
        &server_url,
        Method::POST,
        "/api/v1/auth/register",
        second,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    std::env::remove_var("KEPLER_ALLOW_SIGNUP");

    let _ = sqlx::query(&format!("DROP DATABASE \"{db_name}\" WITH (FORCE)"))
        .execute(&admin)
        .await;
}
