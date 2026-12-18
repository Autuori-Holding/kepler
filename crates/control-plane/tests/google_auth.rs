//! Google sign-in over HTTP against PostgreSQL and a fake JWKS endpoint.
//!
//! Runs only with `KEPLER_TEST_DATABASE_URL`.

use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::{extract::State, http::HeaderMap, response::IntoResponse, routing::get, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use kepler_control_plane::{api, state::AppState};
use reqwest::{Method, StatusCode};
use ring::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
use serde_json::{json, Value};
use uuid::Uuid;

struct Server {
    url: String,
    state: AppState,
    http: reqwest::Client,
}

impl Server {
    async fn call(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut request = self.http.request(method, format!("{}{path}", self.url));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if !body.is_null() {
            request = request.json(&body);
        }
        let response = request.send().await.expect("request");
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        (
            status,
            serde_json::from_str(&text).unwrap_or(Value::String(text)),
        )
    }
}

fn text(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or_else(|| panic!("not a string: {value}"))
        .to_string()
}

struct TestKey {
    private: RsaKeyPair,
    kid: String,
}

fn der_tlv(data: &[u8]) -> (u8, &[u8], &[u8]) {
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
    let (seq_tag, rsa, _) = der_tlv(&bit_string[1..]);
    assert_eq!(seq_tag, 0x30);
    let (n_tag, n, rest) = der_tlv(rsa);
    assert_eq!(n_tag, 0x02);
    let (e_tag, e, _) = der_tlv(rest);
    assert_eq!(e_tag, 0x02);
    (strip_leading_zero(n), strip_leading_zero(e))
}

fn generate_key(kid: &str) -> (TestKey, Vec<u8>, Vec<u8>) {
    let dir = std::env::temp_dir().join(format!("kepler-google-key-{}", Uuid::new_v4()));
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
    assert!(status.success());
    let status = Command::new("openssl")
        .args(["pkcs8", "-topk8", "-nocrypt", "-in"])
        .arg(&pem_path)
        .args(["-outform", "DER", "-out"])
        .arg(&priv_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("openssl pkcs8");
    assert!(status.success());
    let status = Command::new("openssl")
        .args(["pkey", "-inform", "PEM", "-in"])
        .arg(&pem_path)
        .args(["-pubout", "-outform", "DER", "-out"])
        .arg(&pub_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("openssl pubout");
    assert!(status.success());
    let pkcs8 = std::fs::read(&priv_path).expect("private der");
    let spki = std::fs::read(&pub_path).expect("public der");
    let _ = std::fs::remove_dir_all(&dir);
    let private = RsaKeyPair::from_pkcs8(&pkcs8).expect("ring key");
    let (n, e) = rsa_modulus_exponent(&spki);
    (
        TestKey {
            private,
            kid: kid.to_string(),
        },
        n,
        e,
    )
}

fn sign_token(key: &TestKey, claims: Value) -> String {
    let header = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&json!({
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
            &RSA_PKCS1_SHA256,
            &ring::rand::SystemRandom::new(),
            input.as_bytes(),
            &mut signature,
        )
        .expect("sign");
    format!("{input}.{}", URL_SAFE_NO_PAD.encode(signature))
}

fn google_claims(email: &str, audience: &str) -> Value {
    json!({
        "iss": "https://accounts.google.com",
        "aud": audience,
        "sub": format!("sub-{email}"),
        "email": email,
        "email_verified": true,
        "exp": Utc::now().timestamp() + 3600,
        "iat": Utc::now().timestamp(),
        "name": "Ada Lovelace",
    })
}

struct JwksState {
    body: String,
    hits: AtomicUsize,
}

async fn jwks_handler(
    State(state): State<Arc<JwksState>>,
    _headers: HeaderMap,
) -> impl IntoResponse {
    state.hits.fetch_add(1, Ordering::SeqCst);
    (
        [(reqwest::header::CACHE_CONTROL, "public, max-age=300")],
        state.body.clone(),
    )
}

async fn start_jwks(n: &[u8], e: &[u8], kid: &str) -> (String, Arc<JwksState>) {
    let body = json!({
        "keys": [{
            "kid": kid,
            "kty": "RSA",
            "alg": "RS256",
            "use": "sig",
            "n": URL_SAFE_NO_PAD.encode(n),
            "e": URL_SAFE_NO_PAD.encode(e),
        }]
    })
    .to_string();
    let state = Arc::new(JwksState {
        body,
        hits: AtomicUsize::new(0),
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind jwks");
    let addr = listener.local_addr().expect("jwks addr");
    let served = state.clone();
    tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new()
                .route("/certs", get(jwks_handler))
                .with_state(served),
        )
        .await
        .expect("serve jwks");
    });
    (format!("http://{addr}/certs"), state)
}

async fn start_server() -> Server {
    let database_url = std::env::var("KEPLER_TEST_DATABASE_URL").expect("test database URL");
    let state = AppState::new(&database_url).await.expect("database");
    let router = api::router(state.clone()).with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(listener, router).await.expect("serve") });
    Server {
        url,
        state,
        http: reqwest::Client::new(),
    }
}

async fn user_count(server: &Server, email: &str) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE email = $1")
        .bind(email)
        .fetch_one(&server.state.db)
        .await
        .expect("user count")
}

async fn total_users_and_orgs(server: &Server) -> (i64, i64) {
    let users = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(&server.state.db)
        .await
        .expect("users");
    let orgs = sqlx::query_scalar("SELECT COUNT(*) FROM organizations")
        .fetch_one(&server.state.db)
        .await
        .expect("orgs");
    (users, orgs)
}

#[tokio::test]
async fn google_sign_in_accepts_allowed_and_existing_emails_and_refuses_the_rest() {
    let Some(_) = std::env::var("KEPLER_TEST_DATABASE_URL").ok() else {
        return;
    };
    let (key, n, e) = generate_key("test-key");
    let (jwks_url, jwks) = start_jwks(&n, &e, &key.kid).await;
    std::env::set_var("KEPLER_ALLOWED_EMAILS", "allowed@example.test");
    std::env::set_var("KEPLER_GOOGLE_CLIENT_ID", "client-123");
    std::env::set_var("KEPLER_GOOGLE_PROJECT_ID", "project-123");
    std::env::set_var("KEPLER_GOOGLE_API_KEY", "public-web-key");
    std::env::set_var("KEPLER_GOOGLE_JWKS_URL", &jwks_url);
    let server = start_server().await;

    // Public web config answers without auth, with a short cache, and never carries a secret.
    let config_response = server
        .http
        .get(format!("{}/api/v1/auth/google/config", server.url))
        .send()
        .await
        .expect("config");
    assert_eq!(config_response.status(), StatusCode::OK);
    assert!(config_response
        .headers()
        .get("cache-control")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("max-age=300")));
    let config: Value = config_response.json().await.expect("config json");
    assert_eq!(config["enabled"], true, "{config}");
    assert_eq!(text(&config["clientId"]), "client-123");
    assert_eq!(text(&config["projectId"]), "project-123");
    assert_eq!(text(&config["apiKey"]), "public-web-key");
    assert!(!config.to_string().contains("private"));

    let allowed_email = "allowed@example.test";
    let mut allowed_claims = google_claims(allowed_email, "client-123");
    allowed_claims["name"] = json!("Allowed Owner");
    let allowed_token = sign_token(&key, allowed_claims.clone());
    let (status, signed_in) = server
        .call(
            Method::POST,
            "/api/v1/auth/google",
            None,
            json!({ "idToken": allowed_token }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{signed_in}");
    let session_token = text(&signed_in["token"]);
    assert_eq!(text(&signed_in["user"]["email"]), allowed_email);
    assert_eq!(text(&signed_in["user"]["name"]), "Allowed Owner");
    assert_eq!(user_count(&server, allowed_email).await, 1);
    let (status, me) = server
        .call(
            Method::GET,
            "/api/v1/auth/me",
            Some(&session_token),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{me}");
    assert_eq!(text(&me["user"]["email"]), allowed_email);
    assert_eq!(
        jwks.hits.load(Ordering::SeqCst),
        1,
        "JWKS cached by max-age"
    );

    // A valid token for another address is refused and creates nothing.
    let before = total_users_and_orgs(&server).await;
    let other_email = format!("blocked-{}@example.test", Uuid::new_v4());
    let blocked_token = sign_token(&key, google_claims(&other_email, "client-123"));
    let (status, blocked) = server
        .call(
            Method::POST,
            "/api/v1/auth/google",
            None,
            json!({ "idToken": blocked_token }),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{blocked}");
    assert_eq!(user_count(&server, &other_email).await, 0);
    assert_eq!(
        total_users_and_orgs(&server).await,
        before,
        "a refused Google sign-in creates no user or organization"
    );

    // An existing user keeps working even when not in the allowlist, and email/password keeps working.
    let existing_email = format!("existing-{}@example.test", Uuid::new_v4());
    let (status, registered) = server
        .call(
            Method::POST,
            "/api/v1/auth/register",
            None,
            json!({ "email": existing_email, "password": "kepler-test-pass" }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{registered}");
    let (status, logged_in) = server
        .call(
            Method::POST,
            "/api/v1/auth/login",
            None,
            json!({ "email": existing_email, "password": "kepler-test-pass" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{logged_in}");
    let existing_token = sign_token(&key, google_claims(&existing_email, "client-123"));
    let (status, existing_google) = server
        .call(
            Method::POST,
            "/api/v1/auth/google",
            None,
            json!({ "idToken": existing_token }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{existing_google}");
    assert_eq!(text(&existing_google["user"]["email"]), existing_email);
    assert_eq!(
        jwks.hits.load(Ordering::SeqCst),
        1,
        "still the cached key set"
    );

    // Every bad token shape is refused without creating a user.
    let invalid_email = format!("invalid-{}@example.test", Uuid::new_v4());
    let (other_key, _, _) = generate_key("test-key");
    let mut cases: Vec<(&str, String)> = Vec::new();
    let mut expired = google_claims(&invalid_email, "client-123");
    expired["exp"] = json!(Utc::now().timestamp() - 60);
    cases.push(("expired", sign_token(&key, expired)));
    cases.push((
        "wrong audience",
        sign_token(&key, google_claims(&invalid_email, "other-client")),
    ));
    let mut wrong_issuer = google_claims(&invalid_email, "client-123");
    wrong_issuer["iss"] = json!("https://evil.example");
    cases.push(("wrong issuer", sign_token(&key, wrong_issuer)));
    let mut unverified = google_claims(&invalid_email, "client-123");
    unverified["email_verified"] = json!(false);
    cases.push(("unverified email", sign_token(&key, unverified)));
    cases.push((
        "forged signature",
        sign_token(&other_key, google_claims(&invalid_email, "client-123")),
    ));
    cases.push(("oversized", "a".repeat(9000)));
    for (label, token) in cases {
        let (status, value) = server
            .call(
                Method::POST,
                "/api/v1/auth/google",
                None,
                json!({ "idToken": token }),
            )
            .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{label}: {value}");
    }
    assert_eq!(user_count(&server, &invalid_email).await, 0);

    // KEP-AUTH-04: with the allowlist empty, Google sign-in is off and both routes answer 404.
    std::env::set_var("KEPLER_ALLOWED_EMAILS", "");
    let disabled = start_server().await;
    let response = disabled
        .http
        .get(format!("{}/api/v1/auth/google/config", disabled.url))
        .send()
        .await
        .expect("disabled config");
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let (status, value) = disabled
        .call(
            Method::POST,
            "/api/v1/auth/google",
            None,
            json!({ "idToken": sign_token(&key, google_claims(allowed_email, "client-123")) }),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{value}");
    std::env::remove_var("KEPLER_ALLOWED_EMAILS");
    std::env::remove_var("KEPLER_GOOGLE_CLIENT_ID");
    std::env::remove_var("KEPLER_GOOGLE_PROJECT_ID");
    std::env::remove_var("KEPLER_GOOGLE_API_KEY");
    std::env::remove_var("KEPLER_GOOGLE_JWKS_URL");
}
