//! One origin while the Node interface server still exists (decision 0022, step 2).
//!
//! The control plane serves the built Command Center from `KEPLER_WEB_DIR` and forwards every
//! `/api/v1` route it does not own yet to the Node server named by `KEPLER_NODE_FALLBACK_URL`.
//! A route family moves exactly once: when its Rust handler lands, the router matches it first
//! and the fallback never sees it again.

use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderValue, Method, Request, StatusCode},
    response::Response,
};
use futures::StreamExt;

use crate::{error::ApiError, state::AppState};

use axum::response::IntoResponse;

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn client() -> &'static reqwest::Client {
    CLIENT.get_or_init(reqwest::Client::new)
}

/// Bodies forwarded to Node are buffered whole, so they stay bounded.
const MAX_FORWARD_BODY: usize = 25 * 1024 * 1024;

pub async fn handle(State(_state): State<AppState>, request: Request<Body>) -> Response {
    let path = request.uri().path();
    if path == "/api/v1" || path.starts_with("/api/v1/") {
        proxy(request).await
    } else {
        serve_static(request).await
    }
}

fn forward_target(base: &str, path_and_query: &str) -> String {
    format!("{}{}", base.trim_end_matches('/'), path_and_query)
}

async fn proxy(request: Request<Body>) -> Response {
    let Some(base) = std::env::var("KEPLER_NODE_FALLBACK_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
    else {
        return ApiError::not_configured(
            "route not on the control plane and no node fallback configured",
        )
        .into_response();
    };

    let (parts, body) = request.into_parts();
    let target = forward_target(
        &base,
        parts
            .uri
            .path_and_query()
            .map(|pq| pq.as_str())
            .unwrap_or_else(|| parts.uri.path()),
    );
    let bytes = match axum::body::to_bytes(body, MAX_FORWARD_BODY).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return ApiError::validation("request body too large or unreadable").into_response()
        }
    };

    let mut forwarded = client().request(parts.method, &target).body(bytes);
    for (name, value) in parts.headers.iter() {
        if name == header::HOST || name == header::CONTENT_LENGTH {
            continue;
        }
        forwarded = forwarded.header(name, value);
    }

    let response = match forwarded.send().await {
        Ok(response) => response,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let status =
        StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut builder = axum::http::Response::builder().status(status);
    for (name, value) in response.headers().iter() {
        if name == header::CONTENT_LENGTH || name == header::TRANSFER_ENCODING {
            continue;
        }
        builder = builder.header(name, value);
    }
    let stream = response
        .bytes_stream()
        .map(|item| item.map_err(std::io::Error::other));
    match builder.body(Body::from_stream(stream)) {
        Ok(response) => response,
        Err(error) => ApiError::internal(error).into_response(),
    }
}

/// Joins a URL path onto the web root, refusing anything that would escape it.
fn resolve_static_path(root: &Path, url_path: &str) -> Option<PathBuf> {
    let mut resolved = root.to_path_buf();
    for component in Path::new(url_path.trim_start_matches('/')).components() {
        match component {
            Component::Normal(part) => resolved.push(part),
            _ => return None,
        }
    }
    Some(resolved)
}

fn content_type(path: &Path) -> HeaderValue {
    let value = match path.extension().and_then(|ext| ext.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") | Some("map") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("ico") => "image/x-icon",
        Some("webp") => "image/webp",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    };
    HeaderValue::from_static(value)
}

async fn serve_static(request: Request<Body>) -> Response {
    let method = request.method().clone();
    if !matches!(method, Method::GET | Method::HEAD) {
        return ApiError::not_found("Not found").into_response();
    }
    let Some(root) = std::env::var("KEPLER_WEB_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
    else {
        return ApiError::not_configured("no built interface configured (KEPLER_WEB_DIR)")
            .into_response();
    };
    let root = PathBuf::from(root);
    let url_path = request.uri().path().to_string();
    let Some(candidate) = resolve_static_path(&root, &url_path) else {
        return ApiError::not_found("Not found").into_response();
    };

    // An extensionless path is a client-side route: the shell answers it.
    let file = if candidate.is_file() {
        candidate
    } else if Path::new(&url_path)
        .extension()
        .is_none_or(|ext| ext.is_empty())
    {
        root.join("index.html")
    } else {
        return ApiError::not_found("Not found").into_response();
    };

    let bytes = match tokio::fs::read(&file).await {
        Ok(bytes) => bytes,
        Err(_) => return ApiError::not_found("Not found").into_response(),
    };
    let response = axum::http::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type(&file))
        .header(header::CONTENT_LENGTH, bytes.len());
    if method == Method::HEAD {
        return response
            .body(Body::empty())
            .unwrap_or_else(|error| ApiError::internal(error).into_response());
    }
    match response.body(Body::from(bytes)) {
        Ok(response) => response,
        Err(error) => ApiError::internal(error).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_paths_stay_inside_the_root() {
        let root = Path::new("web");
        assert_eq!(
            resolve_static_path(root, "/assets/app.js"),
            Some(PathBuf::from("web/assets/app.js"))
        );
        assert_eq!(resolve_static_path(root, "/../secrets.env"), None);
        assert_eq!(resolve_static_path(root, "/a/../../escape"), None);
        assert_eq!(resolve_static_path(root, "/"), Some(PathBuf::from("web")));
    }

    #[test]
    fn forward_targets_join_without_extra_slashes() {
        assert_eq!(
            forward_target("http://127.0.0.1:3000/", "/api/v1/runs?x=1"),
            "http://127.0.0.1:3000/api/v1/runs?x=1"
        );
        assert_eq!(
            forward_target("http://127.0.0.1:3000", "/api/v1/runs"),
            "http://127.0.0.1:3000/api/v1/runs"
        );
    }
}
