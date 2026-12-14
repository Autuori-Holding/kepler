use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    auth::{AuthContext, Role},
    error::ApiError,
    state::AppState,
};

#[derive(Debug, Deserialize, ToSchema)]
pub struct RegisterPayload {
    pub email: String,
    pub password: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct LoginPayload {
    pub email: String,
    pub password: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct AuthResponse {
    pub user: crate::auth::User,
    pub organization: crate::auth::Organization,
    pub role: String,
    pub token: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CurrentUserResponse {
    pub user: crate::auth::User,
    pub organization: crate::auth::Organization,
    pub role: String,
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(|value| value.to_string())
}

pub(crate) async fn require_auth(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, ApiError> {
    let token =
        bearer_token(headers).ok_or_else(|| ApiError::unauthorized("Missing bearer token"))?;

    state
        .auth
        .authenticate(&token)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::unauthorized("Invalid or expired session"))
}

#[utoipa::path(
    post,
    path = "/api/v1/auth/register",
    tag = "auth",
    request_body = RegisterPayload,
    responses(
        (status = 201, description = "User registered", body = AuthResponse),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn register(
    State(state): State<AppState>,
    Json(payload): Json<RegisterPayload>,
) -> Result<(StatusCode, Json<AuthResponse>), ApiError> {
    // The desktop sidecar signs in as an account in this domain without a password. Whoever
    // registered that address first would share its organization.
    if is_reserved_email(&payload.email) {
        return Err(ApiError::validation("This email domain is reserved"));
    }

    let (user, organization) = state
        .auth
        .register(&payload.email, &payload.password)
        .await
        .map_err(|error| match error.downcast_ref::<sqlx::Error>() {
            Some(_) => ApiError::internal(error),
            None => ApiError::validation(error.to_string()),
        })?;

    let token = state
        .auth
        .login(&payload.email, &payload.password)
        .await
        .map_err(ApiError::internal)?;

    Ok((
        StatusCode::CREATED,
        Json(AuthResponse {
            user,
            organization,
            role: Role::Owner.as_str().to_string(),
            token,
        }),
    ))
}

#[utoipa::path(
    post,
    path = "/api/v1/auth/login",
    tag = "auth",
    request_body = LoginPayload,
    responses(
        (status = 200, description = "Session created", body = AuthResponse),
        (status = 401, description = "Invalid credentials", body = ApiError)
    )
)]
pub async fn login(
    State(state): State<AppState>,
    Json(payload): Json<LoginPayload>,
) -> Result<Json<AuthResponse>, ApiError> {
    let token = state
        .auth
        .login(&payload.email, &payload.password)
        .await
        .map_err(|_| ApiError::unauthorized("Invalid credentials"))?;

    let context = state
        .auth
        .authenticate(&token)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::unauthorized("Invalid credentials"))?;

    Ok(Json(AuthResponse {
        user: context.user,
        organization: context.organization,
        role: context.role.as_str().to_string(),
        token,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/auth/logout",
    tag = "auth",
    responses(
        (status = 204, description = "Session revoked"),
        (status = 401, description = "Invalid session", body = ApiError)
    )
)]
pub async fn logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let token =
        bearer_token(&headers).ok_or_else(|| ApiError::unauthorized("Missing bearer token"))?;

    let removed = state
        .auth
        .logout(&token)
        .await
        .map_err(ApiError::internal)?;

    if removed {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::unauthorized("Invalid session"))
    }
}

#[utoipa::path(
    get,
    path = "/api/v1/auth/me",
    tag = "auth",
    responses(
        (status = 200, description = "Current user", body = CurrentUserResponse),
        (status = 401, description = "Unauthorized", body = ApiError)
    )
)]
pub async fn me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CurrentUserResponse>, ApiError> {
    let context = require_auth(&state, &headers).await?;

    Ok(Json(CurrentUserResponse {
        user: context.user,
        organization: context.organization,
        role: context.role.as_str().to_string(),
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/desktop/session",
    tag = "auth",
    responses(
        (status = 200, description = "Desktop sidecar session created", body = AuthResponse),
        (status = 403, description = "Invalid desktop credential", body = ApiError)
    )
)]
pub async fn desktop_session(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<AuthResponse>, ApiError> {
    let expected = std::env::var("KEPLER_DESKTOP_CREDENTIAL").ok();
    let provided = headers
        .get("x-kepler-desktop-credential")
        .or_else(|| headers.get("x-vdo-desktop"))
        .and_then(|value| value.to_str().ok());

    match (expected.as_deref(), provided) {
        (Some(exp), Some(prov)) if !exp.is_empty() && credentials_match(exp, prov) => {}
        _ => return Err(ApiError::forbidden("Invalid desktop sidecar credential")),
    }

    let (context, token) = state
        .auth
        .issue_desktop_session()
        .await
        .map_err(ApiError::internal)?;

    Ok(Json(AuthResponse {
        user: context.user,
        organization: context.organization,
        role: context.role.as_str().to_string(),
        token,
    }))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/auth/register", post(register))
        .route("/api/v1/auth/login", post(login))
        .route("/api/v1/auth/logout", post(logout))
        .route("/api/v1/auth/me", get(me))
        .route("/api/v1/desktop/session", post(desktop_session))
}

fn is_reserved_email(email: &str) -> bool {
    email.trim().to_lowercase().ends_with("@kepler.local")
}

/// Compares the desktop credential without leaking where it differs.
///
/// Both sides are hashed first: the digests have a fixed length, so the loop runs the same number of
/// times whatever the caller sent, and a shorter or longer header cannot short-circuit the compare.
/// The caller still has to reject an empty credential; this only makes the equality silent.
fn credentials_match(expected: &str, provided: &str) -> bool {
    use sha2::{Digest, Sha256};
    let expected = Sha256::digest(expected.as_bytes());
    let provided = Sha256::digest(provided.as_bytes());
    let mut difference = 0u8;
    for (left, right) in expected.iter().zip(provided.iter()) {
        difference |= left ^ right;
    }
    difference == 0
}

#[cfg(test)]
mod tests {
    use super::credentials_match;

    #[test]
    fn the_desktop_credential_is_compared_by_value_not_by_length() {
        assert!(credentials_match("kepler-credential", "kepler-credential"));
        assert!(!credentials_match("kepler-credential", "kepler-credentiaX"));
        assert!(!credentials_match("kepler-credential", "kepler"));
        assert!(!credentials_match("kepler", "kepler-credential"));
        assert!(!credentials_match("", "kepler"));
    }
}
