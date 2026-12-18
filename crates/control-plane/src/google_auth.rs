//! Google sign-in: verify the ID token against Google's RS256 public keys and keep the email
//! allowlist in the control plane. The browser gets only the public web configuration.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use ring::signature::{RsaPublicKeyComponents, RSA_PKCS1_2048_8192_SHA256};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex;

const MAX_TOKEN_BYTES: usize = 8192;
const DEFAULT_JWKS_URL: &str = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS: [&str; 2] = ["accounts.google.com", "https://accounts.google.com"];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct GoogleIdentity {
    pub email: String,
    pub name: Option<String>,
    pub sub: String,
}

#[derive(Debug, Clone)]
pub enum GoogleAuthError {
    Invalid(&'static str),
    Upstream(String),
}

impl std::fmt::Display for GoogleAuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GoogleAuthError::Invalid(reason) => write!(f, "invalid Google token: {reason}"),
            GoogleAuthError::Upstream(reason) => write!(f, "Google keys unavailable: {reason}"),
        }
    }
}

impl std::error::Error for GoogleAuthError {}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct GoogleConfigResponse {
    pub enabled: bool,
    #[serde(rename = "clientId", skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(rename = "projectId", skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(rename = "apiKey", skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(rename = "authDomain", skip_serializing_if = "Option::is_none")]
    pub auth_domain: Option<String>,
}

use utoipa::ToSchema;

#[derive(Clone)]
pub struct GoogleAuth {
    inner: Arc<GoogleAuthInner>,
}

struct GoogleAuthInner {
    allowed_emails: HashSet<String>,
    client_id: Option<String>,
    project_id: Option<String>,
    api_key: Option<String>,
    auth_domain: Option<String>,
    jwks_url: String,
    client: reqwest::Client,
    cache: Mutex<Option<CachedJwks>>,
}

#[derive(Clone)]
struct CachedJwks {
    keys: HashMap<String, RsaKey>,
    expires_at: Instant,
}

#[derive(Debug, Clone)]
struct RsaKey {
    n: Vec<u8>,
    e: Vec<u8>,
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn parse_allowlist(raw: Option<&str>) -> HashSet<String> {
    raw.unwrap_or_default()
        .split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(|item| item.trim().to_lowercase())
        .filter(|item| !item.is_empty() && item.contains('@'))
        .collect()
}

impl GoogleAuth {
    pub fn from_env() -> anyhow::Result<Self> {
        let allowed_emails =
            parse_allowlist(std::env::var("KEPLER_ALLOWED_EMAILS").ok().as_deref());
        let client_id = env_nonempty("KEPLER_GOOGLE_CLIENT_ID")
            .or_else(|| env_nonempty("OIDC_GOOGLE_CLIENT_ID"));
        let project_id = env_nonempty("KEPLER_GOOGLE_PROJECT_ID")
            .or_else(|| env_nonempty("FIREBASE_PROJECT_ID"));
        let api_key =
            env_nonempty("KEPLER_GOOGLE_API_KEY").or_else(|| env_nonempty("FIREBASE_API_KEY"));
        let auth_domain = env_nonempty("KEPLER_GOOGLE_AUTH_DOMAIN").or_else(|| {
            project_id
                .as_ref()
                .map(|project| format!("{project}.firebaseapp.com"))
        });
        let default_jwks = if project_id.is_some() {
            "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
        } else {
            DEFAULT_JWKS_URL
        };
        let jwks_url =
            env_nonempty("KEPLER_GOOGLE_JWKS_URL").unwrap_or_else(|| default_jwks.to_string());
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()?;
        Ok(Self {
            inner: Arc::new(GoogleAuthInner {
                allowed_emails,
                client_id,
                project_id,
                api_key,
                auth_domain,
                jwks_url,
                client,
                cache: Mutex::new(None),
            }),
        })
    }

    #[cfg(test)]
    fn for_tests(client_id: Option<&str>, project_id: Option<&str>, jwks_url: &str) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .expect("client");
        Self {
            inner: Arc::new(GoogleAuthInner {
                allowed_emails: HashSet::new(),
                client_id: client_id.map(str::to_string),
                project_id: project_id.map(str::to_string),
                api_key: None,
                auth_domain: None,
                jwks_url: jwks_url.to_string(),
                client,
                cache: Mutex::new(None),
            }),
        }
    }

    pub fn enabled(&self) -> bool {
        !self.inner.allowed_emails.is_empty()
            && (self.inner.client_id.is_some() || self.inner.project_id.is_some())
    }

    pub fn allows_email(&self, email: &str) -> bool {
        self.inner
            .allowed_emails
            .contains(&email.trim().to_lowercase())
    }

    pub fn config(&self) -> GoogleConfigResponse {
        GoogleConfigResponse {
            enabled: self.enabled(),
            client_id: self.inner.client_id.clone(),
            project_id: self.inner.project_id.clone(),
            api_key: self.inner.api_key.clone(),
            auth_domain: self.inner.auth_domain.clone(),
        }
    }

    fn expected_audiences(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(client_id) = &self.inner.client_id {
            out.push(client_id.clone());
        }
        if let Some(project_id) = &self.inner.project_id {
            out.push(project_id.clone());
        }
        out
    }

    fn issuer_allowed(&self, issuer: &str) -> bool {
        if GOOGLE_ISSUERS.contains(&issuer) {
            return true;
        }
        self.inner
            .project_id
            .as_ref()
            .is_some_and(|project| issuer == format!("https://securetoken.google.com/{project}"))
    }

    pub async fn verify_token(&self, token: &str) -> Result<GoogleIdentity, GoogleAuthError> {
        let parsed = parse_token(token)?;
        let identity = validate_claims(&parsed.claims, &self.expected_audiences(), |issuer| {
            self.issuer_allowed(issuer)
        })?;
        let key = self.key_for_kid(&parsed.kid).await?;
        verify_signature(&parsed.signing_input, &parsed.signature, &key)?;
        Ok(identity)
    }

    async fn key_for_kid(&self, kid: &str) -> Result<RsaKey, GoogleAuthError> {
        let mut guard = self.inner.cache.lock().await;
        if let Some(cached) = guard.as_ref() {
            if Instant::now() < cached.expires_at {
                if let Some(key) = cached.keys.get(kid) {
                    return Ok(key.clone());
                }
            }
        }
        let (keys, ttl) = fetch_jwks(&self.inner.client, &self.inner.jwks_url).await?;
        let found = keys.get(kid).cloned();
        *guard = Some(CachedJwks {
            keys,
            expires_at: Instant::now() + Duration::from_secs(ttl),
        });
        found.ok_or(GoogleAuthError::Invalid("unknown key id"))
    }

    /// Test-only seam: verify against an in-memory key set without the network.
    #[cfg(test)]
    fn verify_with_keys(
        &self,
        token: &str,
        keys: &HashMap<String, RsaKey>,
    ) -> Result<GoogleIdentity, GoogleAuthError> {
        let parsed = parse_token(token)?;
        let identity = validate_claims(&parsed.claims, &self.expected_audiences(), |issuer| {
            self.issuer_allowed(issuer)
        })?;
        let key = keys
            .get(&parsed.kid)
            .ok_or(GoogleAuthError::Invalid("unknown key id"))?;
        verify_signature(&parsed.signing_input, &parsed.signature, key)?;
        Ok(identity)
    }
}

struct ParsedToken {
    kid: String,
    claims: Value,
    signing_input: String,
    signature: Vec<u8>,
}

fn parse_token(token: &str) -> Result<ParsedToken, GoogleAuthError> {
    let token = token.trim();
    if token.is_empty() {
        return Err(GoogleAuthError::Invalid("empty token"));
    }
    if token.len() > MAX_TOKEN_BYTES {
        return Err(GoogleAuthError::Invalid("token too large"));
    }
    let mut parts = token.split('.');
    let (Some(header_b64), Some(claims_b64), Some(signature_b64), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(GoogleAuthError::Invalid("malformed token"));
    };
    if header_b64.len() > 1024 || claims_b64.len() > 6144 || signature_b64.len() > 1024 {
        return Err(GoogleAuthError::Invalid("token segment too large"));
    }
    let header_bytes = URL_SAFE_NO_PAD
        .decode(header_b64)
        .map_err(|_| GoogleAuthError::Invalid("bad header encoding"))?;
    let claims_bytes = URL_SAFE_NO_PAD
        .decode(claims_b64)
        .map_err(|_| GoogleAuthError::Invalid("bad claims encoding"))?;
    let signature = URL_SAFE_NO_PAD
        .decode(signature_b64)
        .map_err(|_| GoogleAuthError::Invalid("bad signature encoding"))?;
    let header: Value = serde_json::from_slice(&header_bytes)
        .map_err(|_| GoogleAuthError::Invalid("bad header json"))?;
    if header.get("alg").and_then(Value::as_str) != Some("RS256") {
        return Err(GoogleAuthError::Invalid("unsupported algorithm"));
    }
    let kid = header
        .get("kid")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|kid| !kid.is_empty())
        .ok_or(GoogleAuthError::Invalid("missing key id"))?
        .to_string();
    let claims: Value = serde_json::from_slice(&claims_bytes)
        .map_err(|_| GoogleAuthError::Invalid("bad claims json"))?;
    Ok(ParsedToken {
        kid,
        claims,
        signing_input: format!("{header_b64}.{claims_b64}"),
        signature,
    })
}

fn validate_claims(
    claims: &Value,
    expected_audiences: &[String],
    issuer_allowed: impl Fn(&str) -> bool,
) -> Result<GoogleIdentity, GoogleAuthError> {
    let object = claims
        .as_object()
        .ok_or(GoogleAuthError::Invalid("claims must be an object"))?;
    let exp = object
        .get("exp")
        .and_then(Value::as_f64)
        .ok_or(GoogleAuthError::Invalid("missing exp"))?;
    if exp <= Utc::now().timestamp() as f64 {
        return Err(GoogleAuthError::Invalid("token expired"));
    }
    let issuer = object
        .get("iss")
        .and_then(Value::as_str)
        .ok_or(GoogleAuthError::Invalid("missing issuer"))?;
    if !issuer_allowed(issuer) {
        return Err(GoogleAuthError::Invalid("wrong issuer"));
    }
    if expected_audiences.is_empty() {
        return Err(GoogleAuthError::Invalid("audience not configured"));
    }
    let audience_ok = match object.get("aud") {
        Some(Value::String(aud)) => expected_audiences.iter().any(|expected| expected == aud),
        Some(Value::Array(items)) => items.iter().any(|item| {
            item.as_str()
                .is_some_and(|aud| expected_audiences.iter().any(|expected| expected == aud))
        }),
        _ => false,
    };
    if !audience_ok {
        return Err(GoogleAuthError::Invalid("wrong audience"));
    }
    if object.get("email_verified").and_then(Value::as_bool) != Some(true) {
        return Err(GoogleAuthError::Invalid("email not verified"));
    }
    let email = object
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|email| !email.is_empty() && email.contains('@'))
        .ok_or(GoogleAuthError::Invalid("missing email"))?
        .to_lowercase();
    let sub = object
        .get("sub")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|sub| !sub.is_empty())
        .ok_or(GoogleAuthError::Invalid("missing subject"))?
        .to_string();
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| name.chars().take(100).collect::<String>());
    Ok(GoogleIdentity { email, name, sub })
}

fn verify_signature(
    signing_input: &str,
    signature: &[u8],
    key: &RsaKey,
) -> Result<(), GoogleAuthError> {
    let public = RsaPublicKeyComponents {
        n: key.n.as_slice(),
        e: key.e.as_slice(),
    };
    public
        .verify(
            &RSA_PKCS1_2048_8192_SHA256,
            signing_input.as_bytes(),
            signature,
        )
        .map_err(|_| GoogleAuthError::Invalid("bad signature"))
}

#[derive(Debug, Deserialize)]
struct JwksResponse {
    #[serde(default)]
    keys: Vec<JwkEntry>,
}

#[derive(Debug, Deserialize)]
struct JwkEntry {
    #[serde(default)]
    kid: Option<String>,
    kty: Option<String>,
    alg: Option<String>,
    #[serde(rename = "use")]
    key_use: Option<String>,
    n: Option<String>,
    e: Option<String>,
}

fn parse_max_age(headers: &reqwest::header::HeaderMap) -> u64 {
    let Some(value) = headers
        .get(reqwest::header::CACHE_CONTROL)
        .and_then(|header| header.to_str().ok())
    else {
        return 3600;
    };
    for part in value.split(',') {
        let part = part.trim();
        if let Some(rest) = part.strip_prefix("max-age=") {
            if let Ok(seconds) = rest.trim().parse::<u64>() {
                return seconds.min(86_400);
            }
        }
    }
    3600
}

async fn fetch_jwks(
    client: &reqwest::Client,
    jwks_url: &str,
) -> Result<(HashMap<String, RsaKey>, u64), GoogleAuthError> {
    let response = client
        .get(jwks_url)
        .send()
        .await
        .map_err(|error| GoogleAuthError::Upstream(error.to_string()))?;
    if !response.status().is_success() {
        return Err(GoogleAuthError::Upstream(format!(
            "JWKS answered {}",
            response.status()
        )));
    }
    let ttl = parse_max_age(response.headers());
    let body: JwksResponse = response
        .json()
        .await
        .map_err(|error| GoogleAuthError::Upstream(error.to_string()))?;
    let mut keys = HashMap::new();
    for entry in body.keys {
        if entry.kty.as_deref() != Some("RSA") {
            continue;
        }
        if entry.alg.as_deref().is_some_and(|alg| alg != "RS256") {
            continue;
        }
        if entry.key_use.as_deref().is_some_and(|usage| usage != "sig") {
            continue;
        }
        let (Some(kid), Some(n), Some(e)) = (entry.kid, entry.n, entry.e) else {
            continue;
        };
        let Ok(n) = URL_SAFE_NO_PAD.decode(n) else {
            continue;
        };
        let Ok(e) = URL_SAFE_NO_PAD.decode(e) else {
            continue;
        };
        if n.is_empty() || e.is_empty() {
            continue;
        }
        keys.insert(kid, RsaKey { n, e });
    }
    if keys.is_empty() {
        return Err(GoogleAuthError::Upstream(
            "JWKS has no RS256 keys".to_string(),
        ));
    }
    Ok((keys, ttl))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::RsaKeyPair;
    use std::process::{Command, Stdio};

    struct TestKey {
        private: ring::signature::RsaKeyPair,
        kid: String,
    }

    fn der_tlv(data: &[u8]) -> (u8, &[u8], &[u8]) {
        assert!(data.len() >= 2);
        let tag = data[0];
        let (len, header) = if data[1] & 0x80 == 0 {
            (data[1] as usize, 2usize)
        } else {
            let count = (data[1] & 0x7f) as usize;
            let mut len = 0usize;
            for byte in &data[2..2 + count] {
                len = (len << 8) | (*byte as usize);
            }
            (len, 2 + count)
        };
        assert!(data.len() >= header + len);
        (tag, &data[header..header + len], &data[header + len..])
    }

    fn strip_leading_zero(bytes: &[u8]) -> Vec<u8> {
        let mut slice = bytes;
        while slice.len() > 1 && slice[0] == 0 {
            slice = &slice[1..];
        }
        slice.to_vec()
    }

    fn rsa_modulus_exponent(spki: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let (tag, outer, _) = der_tlv(spki);
        assert_eq!(tag, 0x30);
        let (alg_tag, _, after_alg) = der_tlv(outer);
        assert_eq!(alg_tag, 0x30);
        let (bit_tag, bit_string, _) = der_tlv(after_alg);
        assert_eq!(bit_tag, 0x03);
        assert_eq!(bit_string[0], 0);
        let (seq_tag, rsa, _) = der_tlv(&bit_string[1..]);
        assert_eq!(seq_tag, 0x30);
        let (n_tag, n, rest) = der_tlv(rsa);
        assert_eq!(n_tag, 0x02);
        let (e_tag, e, _) = der_tlv(rest);
        assert_eq!(e_tag, 0x02);
        (strip_leading_zero(n), strip_leading_zero(e))
    }

    fn generate_key(kid: &str) -> (TestKey, Vec<u8>, Vec<u8>) {
        let dir = std::env::temp_dir().join(format!("kepler-jwt-key-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("tmp dir");
        let pem_path = dir.join("private.pem");
        let priv_path = dir.join("private.der");
        let pub_path = dir.join("public.der");
        let status = Command::new("openssl")
            .args([
                "genpkey",
                "-algorithm",
                "RSA",
                "-pkeyopt",
                "rsa_keygen_bits:2048",
                "-out",
            ])
            .arg(&pem_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("openssl genpkey");
        assert!(status.success(), "openssl genpkey failed");
        let status = Command::new("openssl")
            .args(["pkcs8", "-topk8", "-nocrypt", "-in"])
            .arg(&pem_path)
            .args(["-outform", "DER", "-out"])
            .arg(&priv_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("openssl pkcs8");
        assert!(status.success(), "openssl pkcs8 failed");
        let status = Command::new("openssl")
            .args(["pkey", "-inform", "PEM", "-in"])
            .arg(&pem_path)
            .args(["-pubout", "-outform", "DER", "-out"])
            .arg(&pub_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("openssl pubout");
        assert!(status.success(), "openssl pubout failed");
        let pkcs8 = std::fs::read(&priv_path).expect("private der");
        let spki = std::fs::read(&pub_path).expect("public der");
        let _ = std::fs::remove_dir_all(&dir);
        let key_pair = RsaKeyPair::from_pkcs8(&pkcs8).expect("ring key");
        let (n, e) = rsa_modulus_exponent(&spki);
        (
            TestKey {
                private: key_pair,
                kid: kid.to_string(),
            },
            n,
            e,
        )
    }

    fn sign_token(key: &TestKey, claims: Value) -> String {
        let header = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&serde_json::json!({
                "alg": "RS256",
                "typ": "JWT",
                "kid": key.kid,
            }))
            .expect("header"),
        );
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).expect("claims"));
        let input = format!("{header}.{payload}");
        let mut signature = vec![0u8; key.private.public().modulus_len()];
        key.private
            .sign(
                &ring::signature::RSA_PKCS1_SHA256,
                &ring::rand::SystemRandom::new(),
                input.as_bytes(),
                &mut signature,
            )
            .expect("sign");
        format!("{input}.{}", URL_SAFE_NO_PAD.encode(signature))
    }

    fn claims(email: &str) -> Value {
        serde_json::json!({
            "iss": "https://accounts.google.com",
            "aud": "client-123",
            "sub": "1234567890",
            "email": email,
            "email_verified": true,
            "exp": Utc::now().timestamp() + 3600,
            "iat": Utc::now().timestamp(),
            "name": "Ada Lovelace",
        })
    }

    fn setup() -> (GoogleAuth, TestKey, HashMap<String, RsaKey>) {
        let (key, n, e) = generate_key("key-1");
        let mut keys = HashMap::new();
        keys.insert(key.kid.clone(), RsaKey { n, e });
        (
            GoogleAuth::for_tests(Some("client-123"), None, "http://127.0.0.1:1/certs"),
            key,
            keys,
        )
    }

    #[test]
    fn valid_token_for_configured_audience_returns_identity() {
        let (auth, key, keys) = setup();
        let token = sign_token(&key, claims("allowed@example.test"));
        let identity = auth.verify_with_keys(&token, &keys).expect("valid");
        assert_eq!(identity.email, "allowed@example.test");
        assert_eq!(identity.sub, "1234567890");
        assert_eq!(identity.name.as_deref(), Some("Ada Lovelace"));
    }

    #[test]
    fn expired_token_is_refused() {
        let (auth, key, keys) = setup();
        let mut value = claims("allowed@example.test");
        value["exp"] = serde_json::json!(Utc::now().timestamp() - 60);
        let token = sign_token(&key, value);
        assert!(matches!(
            auth.verify_with_keys(&token, &keys),
            Err(GoogleAuthError::Invalid("token expired"))
        ));
    }

    #[test]
    fn wrong_audience_is_refused() {
        let (auth, key, keys) = setup();
        let mut value = claims("allowed@example.test");
        value["aud"] = serde_json::json!("another-client");
        let token = sign_token(&key, value);
        assert!(matches!(
            auth.verify_with_keys(&token, &keys),
            Err(GoogleAuthError::Invalid("wrong audience"))
        ));
    }

    #[test]
    fn wrong_issuer_is_refused() {
        let (auth, key, keys) = setup();
        let mut value = claims("allowed@example.test");
        value["iss"] = serde_json::json!("https://evil.example");
        let token = sign_token(&key, value);
        assert!(matches!(
            auth.verify_with_keys(&token, &keys),
            Err(GoogleAuthError::Invalid("wrong issuer"))
        ));
    }

    #[test]
    fn unverified_email_is_refused() {
        let (auth, key, keys) = setup();
        let mut value = claims("allowed@example.test");
        value["email_verified"] = serde_json::json!(false);
        let token = sign_token(&key, value.clone());
        assert!(matches!(
            auth.verify_with_keys(&token, &keys),
            Err(GoogleAuthError::Invalid("email not verified"))
        ));
        value["email_verified"] = serde_json::json!("true");
        let token = sign_token(&key, value);
        assert!(matches!(
            auth.verify_with_keys(&token, &keys),
            Err(GoogleAuthError::Invalid("email not verified"))
        ));
    }

    #[test]
    fn forged_signature_and_unknown_algorithm_are_refused() {
        let (auth, key, keys) = setup();
        let (other_key, _, _) = generate_key("key-1");
        let token = sign_token(&key, claims("allowed@example.test"));
        let forged = sign_token(&other_key, claims("allowed@example.test"));
        assert!(matches!(
            auth.verify_with_keys(&forged, &keys),
            Err(GoogleAuthError::Invalid("bad signature"))
        ));
        // Tampering with the payload after signing also breaks the signature.
        let mut parts: Vec<&str> = token.split('.').collect();
        let tampered_claims = URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&claims("other@example.test")).expect("claims"));
        parts[1] = &tampered_claims;
        let tampered = parts.join(".");
        assert!(matches!(
            auth.verify_with_keys(&tampered, &keys),
            Err(GoogleAuthError::Invalid("bad signature"))
        ));
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"none","kid":"key-1"}"#);
        let claims_b64 = URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&claims("allowed@example.test")).expect("claims"));
        let none_token = format!("{header}.{claims_b64}.AAAA");
        assert!(matches!(
            auth.verify_with_keys(&none_token, &keys),
            Err(GoogleAuthError::Invalid("unsupported algorithm"))
        ));
    }

    #[test]
    fn oversized_token_is_refused_before_parsing() {
        let (auth, _, keys) = setup();
        let token = "a".repeat(MAX_TOKEN_BYTES + 1);
        assert!(matches!(
            auth.verify_with_keys(&token, &keys),
            Err(GoogleAuthError::Invalid("token too large"))
        ));
    }

    #[test]
    fn firebase_project_issuer_and_audience_are_accepted() {
        let (key, n, e) = generate_key("key-1");
        let mut keys = HashMap::new();
        keys.insert(key.kid.clone(), RsaKey { n, e });
        let auth = GoogleAuth::for_tests(None, Some("project-1"), "http://127.0.0.1:1/certs");
        let mut value = claims("allowed@example.test");
        value["iss"] = serde_json::json!("https://securetoken.google.com/project-1");
        value["aud"] = serde_json::json!("project-1");
        let token = sign_token(&key, value);
        let identity = auth
            .verify_with_keys(&token, &keys)
            .expect("firebase token");
        assert_eq!(identity.email, "allowed@example.test");
    }

    #[test]
    fn cache_control_max_age_controls_the_jwks_cache() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::CACHE_CONTROL,
            "public, max-age=123".parse().expect("header"),
        );
        assert_eq!(parse_max_age(&headers), 123);
        let empty = reqwest::header::HeaderMap::new();
        assert_eq!(parse_max_age(&empty), 3600);
    }
}
