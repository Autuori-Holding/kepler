//! Read-only GitHub App authentication with minimal permissions.
//!
//! The app signs a short-lived RS256 JWT with its private key and exchanges it for an
//! installation access token restricted to read-only permissions. The token is cached in memory
//! until shortly before expiry. The private key stays in the environment or a key file; it is
//! never returned by the API or written to logs.

use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::State,
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use chrono::{DateTime, Utc};
use ring::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::Mutex;
use utoipa::ToSchema;

use crate::{api::auth::node_error, error::ApiError, state::AppState};

/// The only permissions requested for the installation token: every one is read-only.
pub const READ_ONLY_PERMISSIONS: [(&str, &str); 6] = [
    ("actions", "read"),
    ("checks", "read"),
    ("contents", "read"),
    ("issues", "read"),
    ("metadata", "read"),
    ("pull_requests", "read"),
];

const DEFAULT_GITHUB_API: &str = "https://api.github.com";
const TOKEN_REFRESH_MARGIN_SECONDS: i64 = 60;

#[derive(Clone)]
pub struct GithubApp {
    inner: Arc<GithubAppInner>,
}

struct GithubAppInner {
    app_id: Option<String>,
    installation_id: Option<String>,
    api_base: String,
    key_pair: Option<RsaKeyPair>,
    client: reqwest::Client,
    cached: Mutex<Option<CachedToken>>,
}

#[derive(Clone)]
struct CachedToken {
    token: String,
    expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct GithubAppStatus {
    pub enabled: bool,
    #[serde(rename = "appId", skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    #[serde(rename = "installationId", skip_serializing_if = "Option::is_none")]
    pub installation_id: Option<String>,
    #[serde(rename = "readOnly")]
    pub read_only: bool,
    pub permissions: Vec<String>,
    #[serde(rename = "webhookSecretConfigured")]
    pub webhook_secret_configured: bool,
    #[serde(rename = "keyConfigured")]
    pub key_configured: bool,
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn decode_private_key(raw: &str) -> anyhow::Result<Vec<u8>> {
    let trimmed = raw.trim();
    if trimmed.contains("BEGIN PRIVATE KEY") {
        let body: String = trimmed
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect::<Vec<_>>()
            .join("");
        return STANDARD
            .decode(body)
            .map_err(|_| anyhow::anyhow!("GitHub App private key PEM is not valid base64"));
    }
    URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| STANDARD.decode(trimmed))
        .map_err(|_| anyhow::anyhow!("GitHub App private key is not base64url or PKCS8 base64"))
}

fn load_private_key() -> anyhow::Result<Option<RsaKeyPair>> {
    let raw = if let Some(value) = env_nonempty("KEPLER_GITHUB_APP_PRIVATE_KEY") {
        value
    } else if let Some(path) = env_nonempty("KEPLER_GITHUB_APP_PRIVATE_KEY_FILE") {
        std::fs::read_to_string(&path)
            .map_err(|error| anyhow::anyhow!("cannot read GitHub App key file {path}: {error}"))?
    } else {
        return Ok(None);
    };
    let pkcs8 = decode_private_key(&raw)?;
    let key_pair = RsaKeyPair::from_pkcs8(&pkcs8)
        .map_err(|_| anyhow::anyhow!("GitHub App private key is not a valid RSA PKCS8 key"))?;
    Ok(Some(key_pair))
}

impl GithubApp {
    pub fn from_env() -> anyhow::Result<Self> {
        let app_id = env_nonempty("KEPLER_GITHUB_APP_ID");
        let installation_id = env_nonempty("KEPLER_GITHUB_APP_INSTALLATION_ID");
        let configured = app_id.is_some()
            || installation_id.is_some()
            || env_nonempty("KEPLER_GITHUB_APP_PRIVATE_KEY").is_some()
            || env_nonempty("KEPLER_GITHUB_APP_PRIVATE_KEY_FILE").is_some();
        let key_pair = if configured {
            load_private_key()?
        } else {
            None
        };
        let api_base = env_nonempty("KEPLER_GITHUB_APP_API_URL")
            .unwrap_or_else(|| DEFAULT_GITHUB_API.to_string())
            .trim_end_matches('/')
            .to_string();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()?;
        Ok(Self {
            inner: Arc::new(GithubAppInner {
                app_id,
                installation_id,
                api_base,
                key_pair,
                client,
                cached: Mutex::new(None),
            }),
        })
    }

    pub fn enabled(&self) -> bool {
        self.inner.app_id.is_some()
            && self.inner.installation_id.is_some()
            && self.inner.key_pair.is_some()
    }

    pub fn status(&self) -> GithubAppStatus {
        GithubAppStatus {
            enabled: self.enabled(),
            app_id: self.inner.app_id.clone(),
            installation_id: self.inner.installation_id.clone(),
            read_only: true,
            permissions: READ_ONLY_PERMISSIONS
                .iter()
                .map(|(name, level)| format!("{name}:{level}"))
                .collect(),
            webhook_secret_configured: env_nonempty("GITHUB_WEBHOOK_SECRET").is_some()
                || env_nonempty("KEPLER_GITHUB_APP_WEBHOOK_SECRET").is_some(),
            key_configured: self.inner.key_pair.is_some(),
        }
    }

    fn app_jwt(&self) -> anyhow::Result<String> {
        let (Some(app_id), Some(key_pair)) = (&self.inner.app_id, &self.inner.key_pair) else {
            anyhow::bail!("GitHub App is not configured");
        };
        let now = Utc::now().timestamp();
        let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"RS256"}"#);
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({
            "iss": app_id,
            "iat": now - 60,
            "exp": now + 540,
        }))?);
        let signing_input = format!("{header}.{payload}");
        let mut signature = vec![0u8; key_pair.public().modulus_len()];
        key_pair
            .sign(
                &RSA_PKCS1_SHA256,
                &ring::rand::SystemRandom::new(),
                signing_input.as_bytes(),
                &mut signature,
            )
            .map_err(|_| anyhow::anyhow!("could not sign GitHub App JWT"))?;
        Ok(format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(signature)
        ))
    }

    fn permissions_body() -> Value {
        let mut permissions = serde_json::Map::new();
        for (name, level) in READ_ONLY_PERMISSIONS {
            permissions.insert(name.to_string(), json!(level));
        }
        json!({ "permissions": permissions })
    }

    /// Returns a cached read-only installation token, or mints one from the app JWT.
    pub async fn installation_token(&self) -> anyhow::Result<String> {
        if !self.enabled() {
            anyhow::bail!("GitHub App is not configured");
        }
        let mut guard = self.inner.cached.lock().await;
        if let Some(cached) = guard.as_ref() {
            if cached.expires_at
                > Utc::now() + chrono::Duration::seconds(TOKEN_REFRESH_MARGIN_SECONDS)
            {
                return Ok(cached.token.clone());
            }
        }
        let jwt = self.app_jwt()?;
        let installation_id = self
            .inner
            .installation_id
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("GitHub App installation id is missing"))?;
        let url = format!(
            "{}/app/installations/{}/access_tokens",
            self.inner.api_base,
            url_encode_segment(installation_id)
        );
        let response = self
            .inner
            .client
            .post(&url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "Kepler-GitHub-App/1")
            .bearer_auth(&jwt)
            .json(&Self::permissions_body())
            .send()
            .await?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            // Never echo the app JWT or the response body beyond a short safe reason.
            let message = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|value| {
                    value
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
            anyhow::bail!(
                "GitHub App token request failed: {}",
                message.chars().take(160).collect::<String>()
            );
        }
        let value: Value = response.json().await?;
        let token = value
            .get("token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .ok_or_else(|| anyhow::anyhow!("GitHub App token response has no token"))?
            .to_string();
        let expires_at = value
            .get("expires_at")
            .and_then(Value::as_str)
            .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
            .map(|date| date.with_timezone(&Utc))
            .ok_or_else(|| anyhow::anyhow!("GitHub App token response has no valid expires_at"))?;
        *guard = Some(CachedToken {
            token: token.clone(),
            expires_at,
        });
        Ok(token)
    }

    /// Best-effort read token for GitHub read calls: app installation token, else None.
    pub async fn read_token(&self) -> Option<String> {
        if !self.enabled() {
            return None;
        }
        match self.installation_token().await {
            Ok(token) => Some(token),
            Err(error) => {
                tracing::warn!(%error, "GitHub App read token unavailable; falling back");
                None
            }
        }
    }
}

fn url_encode_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

pub fn router() -> Router<AppState> {
    Router::new().route("/api/v1/github/app", get(get_github_app))
}

#[utoipa::path(
    get,
    path = "/api/v1/github/app",
    tag = "github",
    responses(
        (status = 200, description = "Read-only GitHub App status", body = GithubAppStatus),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn get_github_app(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let context = match crate::api::auth::require_auth(&state, &headers).await {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    if !context.role.can_manage_members() {
        return node_error(
            axum::http::StatusCode::FORBIDDEN,
            "Insufficient role permissions (governance:write required)",
        );
    }
    Json(state.github_app.status()).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::State, routing::post};
    use std::process::{Command, Stdio};

    struct FakeState {
        requests: Mutex<Vec<(String, String, Value)>>,
        expires_in_seconds: i64,
    }

    async fn access_tokens(
        State(state): State<Arc<FakeState>>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> impl IntoResponse {
        let auth = headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string();
        state.requests.lock().await.push((
            "/app/installations/77/access_tokens".to_string(),
            auth,
            body,
        ));
        let expires_at = Utc::now() + chrono::Duration::seconds(state.expires_in_seconds);
        Json(json!({ "token": "ghs_read_only_token", "expires_at": expires_at.to_rfc3339() }))
    }

    fn generate_rsa_pkcs8() -> Vec<u8> {
        let dir = std::env::temp_dir().join(format!("kepler-ghapp-key-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("dir");
        let pem = dir.join("key.pem");
        let path = dir.join("key.der");
        let status = Command::new("openssl")
            .args([
                "genpkey",
                "-algorithm",
                "RSA",
                "-pkeyopt",
                "rsa_keygen_bits:2048",
                "-out",
            ])
            .arg(&pem)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("openssl genpkey");
        assert!(status.success());
        let status = Command::new("openssl")
            .args(["pkcs8", "-topk8", "-nocrypt", "-in"])
            .arg(&pem)
            .args(["-outform", "DER", "-out"])
            .arg(&path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("openssl pkcs8");
        assert!(status.success());
        let der = std::fs::read(&path).expect("key");
        let _ = std::fs::remove_dir_all(&dir);
        der
    }

    #[tokio::test]
    async fn installation_token_is_cached_and_requests_read_only_permissions() {
        let state = Arc::new(FakeState {
            requests: Mutex::new(Vec::new()),
            expires_in_seconds: 3600,
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let served = state.clone();
        tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new()
                    .route("/app/installations/{id}/access_tokens", post(access_tokens))
                    .with_state(served),
            )
            .await
            .expect("serve");
        });
        let key = generate_rsa_pkcs8();
        let key_b64 = URL_SAFE_NO_PAD.encode(&key);
        std::env::set_var("KEPLER_GITHUB_APP_ID", "12345");
        std::env::set_var("KEPLER_GITHUB_APP_INSTALLATION_ID", "77");
        std::env::set_var("KEPLER_GITHUB_APP_PRIVATE_KEY", &key_b64);
        std::env::set_var("KEPLER_GITHUB_APP_API_URL", format!("http://{addr}"));
        let app = GithubApp::from_env().expect("config");
        assert!(app.enabled());
        assert_eq!(app.status().permissions.len(), READ_ONLY_PERMISSIONS.len());
        assert!(app.status().read_only);

        let first = app.installation_token().await.expect("token");
        let second = app.installation_token().await.expect("cached token");
        assert_eq!(first, "ghs_read_only_token");
        assert_eq!(second, first);
        let requests = state.requests.lock().await;
        assert_eq!(requests.len(), 1, "the second call must use the cache");
        let (_, auth, body) = &requests[0];
        assert!(auth.starts_with("Bearer "));
        let jwt = auth.trim_start_matches("Bearer ");
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        let header: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).expect("hdr")).expect("json");
        let claims: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).expect("claims"))
                .expect("json");
        assert_eq!(header["alg"], "RS256");
        assert_eq!(claims["iss"], "12345");
        let exp = claims["exp"].as_i64().expect("exp");
        let iat = claims["iat"].as_i64().expect("iat");
        assert!(
            exp - iat <= 600,
            "GitHub App JWT must stay within 10 minutes"
        );

        let permissions = body["permissions"].as_object().expect("permissions");
        assert_eq!(permissions.len(), READ_ONLY_PERMISSIONS.len());
        for (name, level) in permissions {
            assert_eq!(level, "read", "permission {name} must be read-only");
        }
        std::env::remove_var("KEPLER_GITHUB_APP_ID");
        std::env::remove_var("KEPLER_GITHUB_APP_INSTALLATION_ID");
        std::env::remove_var("KEPLER_GITHUB_APP_PRIVATE_KEY");
        std::env::remove_var("KEPLER_GITHUB_APP_API_URL");
    }
}
