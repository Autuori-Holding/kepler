use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    auth::{
        AuthContext, ClaimError, InviteError, PublicUser, Role, ServiceToken, ServiceTokenContext,
        TeamInvite, RUNNER_TOKEN_PREFIX,
    },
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
    pub user: PublicUser,
    pub organization: crate::auth::Organization,
    pub role: String,
    pub token: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CurrentUserResponse {
    pub user: PublicUser,
    pub organization: crate::auth::Organization,
    pub role: String,
    /// Workspace teams belong to the Node store until their family moves; the Rust me
    /// route answers an empty list instead of inventing memberships.
    pub teams: Vec<Value>,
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

/// Resolves a runner service token from the Authorization header. `Ok(None)` means the header
/// carries no service token (a session token or nothing), so the caller falls back to session
/// auth. A token with the runner prefix that is unknown or revoked is a 401, never a fallback.
pub(crate) async fn runner_token_context(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<ServiceTokenContext>, ApiError> {
    let Some(token) = bearer_token(headers) else {
        return Ok(None);
    };
    if !token.starts_with(RUNNER_TOKEN_PREFIX) {
        return Ok(None);
    }
    let context = state
        .auth
        .authenticate_service_token(&token)
        .await
        .map_err(ApiError::internal)?;
    let Some(context) = context else {
        return Err(ApiError::unauthorized("Invalid or revoked service token"));
    };
    if context.role != "runner" {
        return Err(ApiError::unauthorized("Invalid service token role"));
    }
    Ok(Some(context))
}

/// `KEPLER_ALLOW_SIGNUP`: registration stays open unless the value says no, so existing
/// installations keep working; a server that runs agents on its own models should set it to
/// `false` after creating the owner account.
pub(crate) fn signup_allowed(value: Option<&str>) -> bool {
    !matches!(
        value.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("false" | "0" | "no" | "off")
    )
}

#[utoipa::path(
    post,
    path = "/api/v1/auth/register",
    tag = "auth",
    request_body = RegisterPayload,
    responses(
        (status = 201, description = "User registered", body = AuthResponse),
        (status = 403, description = "Registration is closed (KEPLER_ALLOW_SIGNUP=false)", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn register(
    State(state): State<AppState>,
    Json(payload): Json<RegisterPayload>,
) -> Result<(StatusCode, Json<AuthResponse>), ApiError> {
    if !signup_allowed(std::env::var("KEPLER_ALLOW_SIGNUP").ok().as_deref()) {
        return Err(ApiError::forbidden(
            "Registration is closed on this server (KEPLER_ALLOW_SIGNUP=false)",
        ));
    }

    // The desktop sidecar signs in as an account in this domain without a password. Whoever
    // registered that address first would share its organization.
    if is_reserved_email(&payload.email) {
        return Err(ApiError::validation("This email domain is reserved"));
    }

    let (user, organization) = state
        .auth
        .register(&payload.email, &payload.password)
        .await
        .map_err(ApiError::from_store_error)?;

    let token = state
        .auth
        .login(&payload.email, &payload.password)
        .await
        .map_err(ApiError::internal)?;

    let context = crate::auth::AuthContext {
        user,
        organization: organization.clone(),
        role: Role::Owner,
    };
    let public = public_user_or_fallback(&state, &context).await?;

    Ok((
        StatusCode::CREATED,
        Json(AuthResponse {
            user: public,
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
    let public = public_user_or_fallback(&state, &context).await?;

    Ok(Json(AuthResponse {
        user: public,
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
    let user = public_user_or_fallback(&state, &context).await?;

    Ok(Json(CurrentUserResponse {
        user,
        organization: context.organization,
        role: context.role.as_str().to_string(),
        teams: Vec::new(),
    }))
}

/// The Command Center's public user for a resolved session, with a context-only fallback
/// for the brief moment between membership creation and the identity row being readable.
async fn public_user_or_fallback(
    state: &AppState,
    context: &AuthContext,
) -> Result<PublicUser, ApiError> {
    match state
        .auth
        .public_user(context.user.id)
        .await
        .map_err(ApiError::internal)?
    {
        Some(user) => Ok(user),
        None => Ok(PublicUser {
            id: context.user.id,
            organization_id: context.organization.id,
            email: context.user.email.clone(),
            name: String::new(),
            role: context.role.as_str().to_string(),
            team_ids: Vec::new(),
            status: "active".to_string(),
            created_at: context.user.created_at,
            created_at_camel: context.user.created_at,
            last_login_at: None,
        }),
    }
}

/// The moved Command Center auth routes answer in the Node error shape (`{ "error": … }`),
/// which is what its client reads.
pub(crate) fn node_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

async fn require_manager(state: &AppState, headers: &HeaderMap) -> Result<AuthContext, Response> {
    let context = require_auth(state, headers)
        .await
        .map_err(|_| node_error(StatusCode::UNAUTHORIZED, "Authentication required"))?;
    if !context.role.can_manage_members() {
        return Err(node_error(
            StatusCode::FORBIDDEN,
            "Insufficient role permissions (governance:write required)",
        ));
    }
    Ok(context)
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
    let public = public_user_or_fallback(&state, &context).await?;

    Ok(Json(AuthResponse {
        user: public,
        organization: context.organization,
        role: context.role.as_str().to_string(),
        token,
    }))
}

#[derive(Debug, Serialize, ToSchema)]
pub struct NodeErrorBody {
    pub error: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct OidcProviderPublic {
    pub id: String,
    pub label: String,
    pub configured: bool,
    #[serde(rename = "issuerUrl", skip_serializing_if = "Option::is_none")]
    pub issuer_url: Option<String>,
    #[serde(rename = "clientId", skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
}

fn oidc_providers() -> Vec<OidcProviderPublic> {
    let env = |name: &str| std::env::var(name).ok().filter(|v| !v.trim().is_empty());
    let github = (
        env("OIDC_GITHUB_CLIENT_ID"),
        env("OIDC_GITHUB_CLIENT_SECRET"),
    );
    let google = (
        env("OIDC_GOOGLE_CLIENT_ID"),
        env("OIDC_GOOGLE_CLIENT_SECRET"),
    );
    let okta_issuer = env("OIDC_OKTA_ISSUER_URL");
    let okta = (env("OIDC_OKTA_CLIENT_ID"), env("OIDC_OKTA_CLIENT_SECRET"));
    vec![
        OidcProviderPublic {
            id: "github".to_string(),
            label: "GitHub OAuth / OIDC".to_string(),
            configured: github.0.is_some() && github.1.is_some(),
            issuer_url: Some("https://github.com/login/oauth".to_string()),
            client_id: github.0,
        },
        OidcProviderPublic {
            id: "google".to_string(),
            label: "Google Workspace OIDC".to_string(),
            configured: google.0.is_some() && google.1.is_some(),
            issuer_url: Some("https://accounts.google.com".to_string()),
            client_id: google.0,
        },
        OidcProviderPublic {
            id: "okta".to_string(),
            label: "Okta Enterprise OIDC".to_string(),
            configured: okta_issuer.is_some() && okta.0.is_some() && okta.1.is_some(),
            issuer_url: okta_issuer,
            client_id: okta.0,
        },
    ]
}

#[derive(Debug, Serialize, ToSchema)]
pub struct AuthStatusResponse {
    pub claimed: bool,
    #[serde(rename = "passcodeEnabled")]
    pub passcode_enabled: bool,
    #[serde(rename = "organizationName")]
    pub organization_name: String,
    #[serde(rename = "erosConfigured")]
    pub eros_configured: bool,
    #[serde(rename = "ephemeralEncryptionKey")]
    pub ephemeral_encryption_key: bool,
    #[serde(rename = "oidcProviders")]
    pub oidc_providers: Vec<OidcProviderPublic>,
    /// False when `KEPLER_ALLOW_SIGNUP` closes registration, so a client can hide the form.
    #[serde(rename = "signupOpen")]
    pub signup_open: bool,
}

#[utoipa::path(
    get,
    path = "/api/v1/auth/status",
    tag = "auth",
    responses(
        (status = 200, description = "Workspace auth status", body = AuthStatusResponse)
    )
)]
pub async fn status(State(state): State<AppState>) -> Result<Json<AuthStatusResponse>, ApiError> {
    let claimed = state.auth.user_count().await.map_err(ApiError::internal)? > 0;
    let organization_name = state
        .auth
        .first_organization_name()
        .await
        .map_err(ApiError::internal)?
        .unwrap_or_default();
    Ok(Json(AuthStatusResponse {
        claimed,
        passcode_enabled: std::env::var("AUTCIR_ADMIN_PASSCODE")
            .is_ok_and(|value| !value.trim().is_empty()),
        organization_name,
        eros_configured: false,
        ephemeral_encryption_key: crate::store_core::secrets::is_using_ephemeral_encryption_key(),
        oidc_providers: oidc_providers(),
        signup_open: signup_allowed(std::env::var("KEPLER_ALLOW_SIGNUP").ok().as_deref()),
    }))
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct ClaimPayload {
    pub email: String,
    pub name: String,
    pub password: String,
    #[serde(rename = "organizationName", default)]
    pub organization_name: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ClaimResponse {
    pub token: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: DateTime<Utc>,
    pub user: PublicUser,
}

#[utoipa::path(
    post,
    path = "/api/v1/auth/claim",
    tag = "auth",
    request_body = ClaimPayload,
    responses(
        (status = 201, description = "Workspace claimed by its first owner", body = ClaimResponse),
        (status = 400, description = "Validation error", body = NodeErrorBody),
        (status = 409, description = "Workspace already initialized", body = NodeErrorBody)
    )
)]
pub async fn claim(State(state): State<AppState>, Json(payload): Json<ClaimPayload>) -> Response {
    let email = payload.email.trim().to_lowercase();
    if email.is_empty() || !email.contains('@') {
        return node_error(StatusCode::BAD_REQUEST, "Valid work email is required");
    }
    if payload.name.trim().len() < 2 {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Full name must be at least 2 characters",
        );
    }
    if payload.password.len() < 10 {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Password must be at least 10 characters",
        );
    }
    match state
        .auth
        .claim(
            &email,
            &payload.name,
            &payload.password,
            payload.organization_name.as_deref().unwrap_or(""),
        )
        .await
    {
        Ok(Ok((context, token, expires_at))) => {
            match public_user_or_fallback(&state, &context).await {
                Ok(user) => (
                    StatusCode::CREATED,
                    Json(ClaimResponse {
                        token,
                        expires_at,
                        user,
                    }),
                )
                    .into_response(),
                Err(error) => error.into_response(),
            }
        }
        Ok(Err(ClaimError::AlreadyInitialized)) => node_error(
            StatusCode::CONFLICT,
            "Workspace has already been initialized. Sign in with your account.",
        ),
        Err(error) => ApiError::internal(error).into_response(),
    }
}

static OIDC_STATES: OnceLock<Mutex<HashMap<String, (String, Instant)>>> = OnceLock::new();

fn oidc_states() -> &'static Mutex<HashMap<String, (String, Instant)>> {
    OIDC_STATES.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Serialize, ToSchema)]
pub struct OidcStartResponse {
    pub ok: bool,
    pub provider: String,
    #[serde(rename = "authorizationUrl")]
    pub authorization_url: String,
    pub state: String,
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Starts an OIDC sign-in. The callback half never existed on the Node server either (the
/// redirect is constructed here and nowhere received), so parity stops at the authorize URL.
#[utoipa::path(
    get,
    path = "/api/v1/auth/oidc/start/{provider}",
    tag = "auth",
    params(("provider" = String, Path, description = "github, google or okta")),
    responses(
        (status = 200, description = "Authorization URL", body = OidcStartResponse),
        (status = 404, description = "Unsupported provider", body = NodeErrorBody),
        (status = 503, description = "Provider not configured", body = NodeErrorBody)
    )
)]
pub async fn oidc_start(headers: HeaderMap, Path(provider): Path<String>) -> Response {
    let providers = oidc_providers();
    let Some(found) = providers.iter().find(|p| p.id == provider) else {
        return node_error(StatusCode::NOT_FOUND, "Unsupported OIDC provider");
    };
    if !found.configured || found.client_id.is_none() {
        let upper = provider.to_uppercase();
        return node_error(
            StatusCode::SERVICE_UNAVAILABLE,
            format!(
                "{} is not configured on this server. Export OIDC_{upper}_CLIENT_ID and OIDC_{upper}_CLIENT_SECRET.",
                found.label
            ),
        );
    }
    let client_id = found
        .client_id
        .clone()
        .expect("configured provider has a client id");
    let state_token = Uuid::new_v4().simple().to_string();
    {
        let mut states = oidc_states().lock().expect("oidc states lock");
        let cutoff = Instant::now() - Duration::from_secs(600);
        states.retain(|_, (_, created)| *created >= cutoff);
        states.insert(state_token.clone(), (provider.clone(), Instant::now()));
    }
    let secure = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|proto| proto.trim().eq_ignore_ascii_case("https"));
    let host = headers
        .get("x-forwarded-host")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(',').next().unwrap_or(value).trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            headers
                .get(header::HOST)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "localhost:3000".to_string());
    let redirect_uri = format!(
        "{}://{host}/api/v1/auth/oidc/callback/{provider}",
        if secure { "https" } else { "http" }
    );
    let authorize_base = match provider.as_str() {
        "github" => "https://github.com/login/oauth/authorize".to_string(),
        "google" => "https://accounts.google.com/o/oauth2/v2/auth".to_string(),
        _ => format!(
            "{}/v1/authorize",
            found
                .issuer_url
                .clone()
                .unwrap_or_default()
                .trim_end_matches('/')
        ),
    };
    let scope = if provider == "github" {
        "read:user user:email"
    } else {
        "openid email profile"
    };
    let authorization_url = format!(
        "{authorize_base}?client_id={}&redirect_uri={}&response_type=code&scope={}&state={}",
        percent_encode(&client_id),
        percent_encode(&redirect_uri),
        percent_encode(scope),
        percent_encode(&state_token),
    );
    Json(OidcStartResponse {
        ok: true,
        provider,
        authorization_url,
        state: state_token,
    })
    .into_response()
}

#[derive(Debug, Serialize, ToSchema)]
pub struct InviteListResponse {
    pub invites: Vec<TeamInvite>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreateInvitePayload {
    pub email: String,
    pub role: String,
    #[serde(default, alias = "ttlHours")]
    pub expires_in_hours: Option<i64>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CreateInviteResponse {
    pub invite: TeamInvite,
    #[serde(rename = "inviteToken")]
    pub invite_token: String,
}

#[utoipa::path(
    get,
    path = "/api/v1/auth/invites",
    tag = "auth",
    responses(
        (status = 200, description = "Team invites", body = InviteListResponse),
        (status = 401, description = "Authentication required", body = NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = NodeErrorBody)
    )
)]
pub async fn list_invites(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let context = match require_manager(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    match state.auth.list_invites(context.organization.id).await {
        Ok(invites) => Json(InviteListResponse { invites }).into_response(),
        Err(error) => ApiError::internal(error).into_response(),
    }
}

#[utoipa::path(
    post,
    path = "/api/v1/auth/invites",
    tag = "auth",
    request_body = CreateInvitePayload,
    responses(
        (status = 201, description = "Invite created", body = CreateInviteResponse),
        (status = 400, description = "Validation error", body = NodeErrorBody),
        (status = 401, description = "Authentication required", body = NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = NodeErrorBody),
        (status = 409, description = "Email already exists", body = NodeErrorBody)
    )
)]
pub async fn create_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateInvitePayload>,
) -> Response {
    let context = match require_manager(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    let email = payload.email.trim().to_lowercase();
    if email.is_empty() || !email.contains('@') {
        return node_error(StatusCode::BAD_REQUEST, "Valid work email is required");
    }
    let role = match payload.role.as_str() {
        "admin" => Role::Admin,
        "member" => Role::Member,
        "viewer" => Role::Viewer,
        _ => {
            return node_error(
                StatusCode::BAD_REQUEST,
                "Valid non-owner role is required for team invites",
            )
        }
    };
    let existing: Option<Uuid> = match sqlx::query_scalar("SELECT id FROM users WHERE email = $1")
        .bind(&email)
        .fetch_optional(&state.db)
        .await
    {
        Ok(existing) => existing,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    if existing.is_some() {
        return node_error(
            StatusCode::CONFLICT,
            "User with this email already exists in the workspace",
        );
    }
    let ttl_hours = payload.expires_in_hours.unwrap_or(72).clamp(1, 168);
    match state
        .auth
        .create_invite(
            context.organization.id,
            context.user.id,
            &context.user.email,
            &email,
            role,
            ttl_hours,
        )
        .await
    {
        Ok((invite, invite_token)) => (
            StatusCode::CREATED,
            Json(CreateInviteResponse {
                invite,
                invite_token,
            }),
        )
            .into_response(),
        Err(error) => ApiError::internal(error).into_response(),
    }
}

#[derive(Debug, Serialize, ToSchema)]
pub struct OkResponse {
    pub ok: bool,
}

#[utoipa::path(
    delete,
    path = "/api/v1/auth/invites/{invite_id}",
    tag = "auth",
    params(("invite_id" = String, Path, description = "Invite identifier")),
    responses(
        (status = 200, description = "Invite revoked", body = OkResponse),
        (status = 401, description = "Authentication required", body = NodeErrorBody),
        (status = 403, description = "Insufficient permissions", body = NodeErrorBody),
        (status = 404, description = "Invite not found", body = NodeErrorBody)
    )
)]
pub async fn revoke_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(invite_id): Path<String>,
) -> Response {
    let context = match require_manager(&state, &headers).await {
        Ok(context) => context,
        Err(response) => return response,
    };
    let Ok(invite_uuid) = invite_id.parse::<Uuid>() else {
        return node_error(StatusCode::NOT_FOUND, "Invite not found");
    };
    match state
        .auth
        .revoke_invite(context.organization.id, invite_uuid)
        .await
    {
        Ok(true) => Json(OkResponse { ok: true }).into_response(),
        Ok(false) => node_error(StatusCode::NOT_FOUND, "Invite not found"),
        Err(error) => ApiError::internal(error).into_response(),
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreateServiceTokenPayload {
    pub name: String,
    #[serde(default = "default_service_token_role")]
    pub role: String,
}

fn default_service_token_role() -> String {
    "runner".to_string()
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CreateServiceTokenResponse {
    pub service_token: ServiceToken,
    /// The only time the raw token is returned; the server stores its SHA-256 hash.
    pub token: String,
}

async fn require_token_manager(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, ApiError> {
    let context = require_auth(state, headers).await?;
    if !context.role.can_manage_members() {
        return Err(ApiError::forbidden(
            "Owner or admin role required to manage service tokens",
        ));
    }
    Ok(context)
}

#[utoipa::path(
    get,
    path = "/api/v1/auth/service-tokens",
    tag = "auth",
    responses(
        (status = 200, description = "Service tokens of the caller's organization", body = Vec<ServiceToken>),
        (status = 401, description = "Authentication required", body = ApiError),
        (status = 403, description = "Insufficient permissions", body = ApiError)
    )
)]
pub async fn list_service_tokens(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ServiceToken>>, ApiError> {
    let context = require_token_manager(&state, &headers).await?;
    let tokens = state
        .auth
        .list_service_tokens(context.organization.id)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(tokens))
}

#[utoipa::path(
    post,
    path = "/api/v1/auth/service-tokens",
    tag = "auth",
    request_body = CreateServiceTokenPayload,
    responses(
        (status = 201, description = "Service token created; the raw token is returned once", body = CreateServiceTokenResponse),
        (status = 401, description = "Authentication required", body = ApiError),
        (status = 403, description = "Insufficient permissions", body = ApiError),
        (status = 422, description = "Validation error", body = ApiError)
    )
)]
pub async fn create_service_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateServiceTokenPayload>,
) -> Result<(StatusCode, Json<CreateServiceTokenResponse>), ApiError> {
    let context = require_token_manager(&state, &headers).await?;
    let name = payload.name.trim();
    if name.is_empty() || name.len() > 120 {
        return Err(ApiError::validation(
            "Token name is required and must be at most 120 characters",
        ));
    }
    if payload.role != "runner" {
        return Err(ApiError::validation("Service token role must be runner"));
    }
    let (service_token, token) = state
        .auth
        .create_service_token(context.organization.id, context.user.id, name)
        .await
        .map_err(ApiError::internal)?;
    Ok((
        StatusCode::CREATED,
        Json(CreateServiceTokenResponse {
            service_token,
            token,
        }),
    ))
}

#[utoipa::path(
    delete,
    path = "/api/v1/auth/service-tokens/{token_id}",
    tag = "auth",
    params(("token_id" = Uuid, Path, description = "Service token identifier")),
    responses(
        (status = 204, description = "Service token revoked"),
        (status = 401, description = "Authentication required", body = ApiError),
        (status = 403, description = "Insufficient permissions", body = ApiError),
        (status = 404, description = "Service token not found", body = ApiError)
    )
)]
pub async fn revoke_service_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let context = require_token_manager(&state, &headers).await?;
    let revoked = state
        .auth
        .revoke_service_token(context.organization.id, token_id)
        .await
        .map_err(ApiError::internal)?;
    if revoked {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found("Service token not found"))
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct AcceptInvitePayload {
    #[serde(default, rename = "inviteToken", alias = "invite_token")]
    pub invite_token: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
    pub name: String,
    pub password: String,
}

#[utoipa::path(
    post,
    path = "/api/v1/auth/accept-invite",
    tag = "auth",
    request_body = AcceptInvitePayload,
    responses(
        (status = 201, description = "Invite accepted, account created", body = ClaimResponse),
        (status = 400, description = "Validation error", body = NodeErrorBody),
        (status = 404, description = "Invalid invite token", body = NodeErrorBody),
        (status = 409, description = "Email already exists", body = NodeErrorBody),
        (status = 410, description = "Invite expired", body = NodeErrorBody)
    )
)]
pub async fn accept_invite(
    State(state): State<AppState>,
    Json(payload): Json<AcceptInvitePayload>,
) -> Response {
    let token = payload
        .invite_token
        .filter(|value| !value.is_empty())
        .or(payload.token);
    let token =
        match token {
            Some(token) => token,
            None => return node_error(
                StatusCode::BAD_REQUEST,
                "Invite token, full name (min 2 chars), and password (min 10 chars) are required",
            ),
        };
    if payload.name.trim().len() < 2 || payload.password.len() < 10 {
        return node_error(
            StatusCode::BAD_REQUEST,
            "Invite token, full name (min 2 chars), and password (min 10 chars) are required",
        );
    }
    match state
        .auth
        .accept_invite(&token, &payload.name, &payload.password)
        .await
    {
        Ok(Ok((context, session_token, expires_at))) => {
            match public_user_or_fallback(&state, &context).await {
                Ok(user) => (
                    StatusCode::CREATED,
                    Json(ClaimResponse {
                        token: session_token,
                        expires_at,
                        user,
                    }),
                )
                    .into_response(),
                Err(error) => error.into_response(),
            }
        }
        Ok(Err(InviteError::Invalid)) => node_error(
            StatusCode::NOT_FOUND,
            "Invite token is invalid or has already been used",
        ),
        Ok(Err(InviteError::Expired)) => node_error(
            StatusCode::GONE,
            "Invite token has expired. Request a new invite from your workspace admin.",
        ),
        Ok(Err(InviteError::EmailExists)) => node_error(
            StatusCode::CONFLICT,
            "An account with this email already exists. Sign in instead.",
        ),
        Err(error) => ApiError::internal(error).into_response(),
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct GoogleSignInPayload {
    #[serde(rename = "idToken", alias = "id_token")]
    pub id_token: String,
}

#[utoipa::path(
    get,
    path = "/api/v1/auth/google/config",
    tag = "auth",
    responses(
        (status = 200, description = "Public Google sign-in config", body = crate::google_auth::GoogleConfigResponse),
        (status = 404, description = "Google sign-in is disabled", body = NodeErrorBody)
    )
)]
pub async fn google_config(State(state): State<AppState>) -> Response {
    if !state.google_auth.enabled() {
        return node_error(StatusCode::NOT_FOUND, "Google sign-in is not configured");
    }
    let mut response = Json(state.google_auth.config()).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=300"),
    );
    response
}

#[utoipa::path(
    post,
    path = "/api/v1/auth/google",
    tag = "auth",
    request_body = GoogleSignInPayload,
    responses(
        (status = 200, description = "Google session created", body = AuthResponse),
        (status = 401, description = "Invalid Google token", body = NodeErrorBody),
        (status = 403, description = "Email not allowed", body = NodeErrorBody),
        (status = 404, description = "Google sign-in is disabled", body = NodeErrorBody),
        (status = 422, description = "Validation error", body = NodeErrorBody)
    )
)]
pub async fn google_sign_in(
    State(state): State<AppState>,
    Json(payload): Json<GoogleSignInPayload>,
) -> Response {
    if !state.google_auth.enabled() {
        return node_error(StatusCode::NOT_FOUND, "Google sign-in is not configured");
    }
    let identity = match state.google_auth.verify_token(&payload.id_token).await {
        Ok(identity) => identity,
        Err(crate::google_auth::GoogleAuthError::Invalid(_)) => {
            return node_error(StatusCode::UNAUTHORIZED, "Invalid Google token");
        }
        Err(crate::google_auth::GoogleAuthError::Upstream(_)) => {
            return node_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "Google public keys are unavailable",
            );
        }
    };
    let allow_new = state.google_auth.allows_email(&identity.email);
    match state
        .auth
        .google_sign_in(&identity.email, identity.name.as_deref(), allow_new)
        .await
    {
        Ok(crate::auth::GoogleSignInOutcome::Authenticated(context, token)) => {
            let user = match public_user_or_fallback(&state, &context).await {
                Ok(user) => user,
                Err(error) => return error.into_response(),
            };
            Json(AuthResponse {
                user,
                organization: context.organization,
                role: context.role.as_str().to_string(),
                token,
            })
            .into_response()
        }
        Ok(crate::auth::GoogleSignInOutcome::NotAllowed) => node_error(
            StatusCode::FORBIDDEN,
            "This Google account is not allowed for this workspace",
        ),
        Err(error) => ApiError::from_store_error(error).into_response(),
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/auth/register", post(register))
        .route("/api/v1/auth/login", post(login))
        .route("/api/v1/auth/logout", post(logout))
        .route("/api/v1/auth/me", get(me))
        .route("/api/v1/auth/status", get(status))
        .route("/api/v1/auth/claim", post(claim))
        .route("/api/v1/auth/google", post(google_sign_in))
        .route("/api/v1/auth/google/config", get(google_config))
        .route("/api/v1/auth/oidc/start/{provider}", get(oidc_start))
        .route(
            "/api/v1/auth/invites",
            get(list_invites).post(create_invite),
        )
        .route("/api/v1/auth/invites/{invite_id}", delete(revoke_invite))
        .route("/api/v1/auth/accept-invite", post(accept_invite))
        .route("/api/v1/desktop/session", post(desktop_session))
        .route(
            "/api/v1/auth/service-tokens",
            get(list_service_tokens).post(create_service_token),
        )
        .route(
            "/api/v1/auth/service-tokens/{token_id}",
            delete(revoke_service_token),
        )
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

#[cfg(test)]
mod signup_tests {
    use super::signup_allowed;

    #[test]
    fn registration_is_open_unless_the_setting_says_no() {
        assert!(signup_allowed(None));
        assert!(signup_allowed(Some("true")));
        assert!(signup_allowed(Some("")));
        for closed in ["false", "FALSE", " 0 ", "no", "Off"] {
            assert!(!signup_allowed(Some(closed)), "{closed}");
        }
    }
}
