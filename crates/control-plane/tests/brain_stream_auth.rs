//! The chat stream takes pictures in its body, so who may send one is decided before the body is read.
//!
//! Runs only with `KEPLER_TEST_DATABASE_URL`, like the other PostgreSQL tests.

use futures::StreamExt;
use kepler_control_plane::{api, state::AppState};
use reqwest::StatusCode;

#[tokio::test]
async fn a_caller_who_is_not_signed_in_is_refused_before_the_body_is_read() {
    let Ok(database_url) = std::env::var("KEPLER_TEST_DATABASE_URL") else {
        return;
    };
    let state = AppState::new(&database_url).await.expect("database");
    let router = api::router(state.clone()).with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(listener, router).await.expect("serve") });

    // A body that starts and never ends. A server that read it before checking who sent it would
    // wait here for good; the 401 within seconds proves the sign-in check came first.
    let chunks = futures::stream::iter(vec![Ok::<_, std::io::Error>(b"{\"prompt\":\"".to_vec())])
        .chain(futures::stream::pending());
    let response = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        reqwest::Client::new()
            .post(format!("{url}/api/v1/brain/stream"))
            .header("content-type", "application/json")
            .body(reqwest::Body::wrap_stream(chunks))
            .send(),
    )
    .await
    .expect("the server answered without waiting for the body")
    .expect("an answer");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}
