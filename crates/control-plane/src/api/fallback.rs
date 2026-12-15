//! One origin, Rust only (decision 0022, completed by R8.3).
//!
//! The control plane serves the built Command Center from `KEPLER_WEB_DIR`. Every
//! `/api/v1` route has a Rust handler; anything else under `/api/v1` is a plain 404.
//! The Node fallback proxy that carried the migration is gone.

use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderValue, Method, Request, StatusCode},
    response::Response,
};
use std::path::{Component, Path, PathBuf};

use crate::{error::ApiError, state::AppState};

use axum::response::IntoResponse;

pub async fn handle(State(_state): State<AppState>, request: Request<Body>) -> Response {
    let path = request.uri().path();
    if path == "/api/v1" || path.starts_with("/api/v1/") {
        ApiError::not_found("Not found").into_response()
    } else {
        serve_static(request).await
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
}
