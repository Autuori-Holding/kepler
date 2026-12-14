pub mod auth;
pub mod guards;
pub mod health;
pub mod projects;

use std::sync::OnceLock;

use axum::{
    body::Body,
    http::{header, HeaderValue, Method, Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};

use crate::{
    agents, automations, brain, creative, knowledge, orchestrator, research, skills,
    state::AppState, swarm, teams, workflow,
};

static CORS_ORIGIN: OnceLock<HeaderValue> = OnceLock::new();

fn cors_origin() -> &'static HeaderValue {
    CORS_ORIGIN.get_or_init(|| {
        std::env::var("KEPLER_CORS_ORIGIN")
            .ok()
            .and_then(|value| HeaderValue::from_str(&value).ok())
            .unwrap_or_else(|| HeaderValue::from_static("http://localhost:3000"))
    })
}

async fn cors(request: Request<Body>, next: Next) -> Response {
    if request.method() == Method::OPTIONS {
        return with_cors(StatusCode::NO_CONTENT.into_response());
    }

    with_cors(next.run(request).await)
}

fn with_cors(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, cors_origin().clone());
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("authorization, content-type"),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("3600"),
    );
    response
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/health", get(health::health))
        .route("/api/v1/health", get(health::health))
        .merge(swarm::api::router())
        .merge(workflow::api::router())
        .merge(brain::api::router())
        .merge(knowledge::router())
        .merge(skills::router())
        .merge(research::router())
        .merge(creative::router())
        .merge(automations::router())
        .merge(orchestrator::api::router())
        .merge(crate::boards::router())
        .merge(agents::api::router())
        .merge(teams::api::router())
        .merge(auth::router())
        .route(
            "/api/v1/projects",
            get(projects::list_projects).post(projects::create_project),
        )
        .layer(middleware::from_fn(cors))
}
