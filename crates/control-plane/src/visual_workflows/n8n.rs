//! n8n webhook invocation, managed-draft editor API and model authoring:
//! Node `workflows/n8n.ts`, `workflows/n8nDraft.ts` and
//! `workflows/n8nAuthor.ts` ported, with Node's env contract
//! (`KEPLER_N8N_WEBHOOKS`, `KEPLER_N8N_AUTHORING`, `KEPLER_N8N_MODEL*` and
//! the token/key env names the bindings point at), error strings and
//! degraded shapes. When the authoring env is unset every entry point fails
//! soft exactly as Node does: no authoring for the project, drafts surface
//! no managed binding, and the route handlers answer their Node refusals.
//!
//! One deliberate hardening deviation: the webhook invoke additionally
//! refuses cloud-metadata hosts through `store_core::urls`, which Node's
//! n8n URL rule alone would pass over https. The n8n scheme rule itself is
//! Node's (https anywhere, http only on a preview loopback host), not the
//! store-wide external-URL policy, so a self-hosted https gateway on a
//! private address stays reachable exactly as Node reaches it.

use std::collections::HashSet;

use chrono::{SecondsFormat, Utc};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::store_core::urls::is_cloud_metadata_address;

// ---------------------------------------------------------------------------
// Small shared helpers (Node's regexes, checked without the regex engine
// where the shape is simple enough to scan by hand)
// ---------------------------------------------------------------------------

fn iso_now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn identifier_ok(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 128
        && text
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

fn key_ok(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 80
        && text
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

fn token_env_ok(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("KEPLER_N8N_TOKEN_") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 64
        && rest
            .chars()
            .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')
}

fn api_key_env_ok(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("KEPLER_N8N_API_") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 64
        && rest
            .chars()
            .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')
}

fn credential_id_ok(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 100
        && text
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

/// Node's `isPreviewLoopback`: the hostname is exactly `localhost`,
/// `127.0.0.1` or `[::1]` (reqwest reports the IPv6 host without brackets).
pub fn is_preview_loopback(url: &reqwest::Url) -> bool {
    matches!(
        url.host_str(),
        Some("localhost") | Some("127.0.0.1") | Some("::1") | Some("[::1]")
    )
}

/// Node's n8n address rule: https anywhere, http only on a preview
/// loopback, and never embedded credentials, a query or a fragment.
pub fn n8n_url_allowed(url: &reqwest::Url) -> bool {
    let scheme_ok = url.scheme() == "https" || (url.scheme() == "http" && is_preview_loopback(url));
    scheme_ok
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

fn parse_n8n_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw).map_err(|_| "invalid url".to_string())?;
    if !n8n_url_allowed(&url) {
        return Err("invalid url".to_string());
    }
    Ok(url)
}

fn trim_one_trailing_slash(text: &str) -> String {
    text.strip_suffix('/').unwrap_or(text).to_string()
}

fn char_len(text: &str) -> usize {
    text.chars().count()
}

fn json_int(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        value.as_f64().and_then(|number| {
            (number.fract() == 0.0 && number.abs() <= 9.0e18).then_some(number as i64)
        })
    })
}

// ---------------------------------------------------------------------------
// Bindings: managed drafts first, then KEPLER_N8N_WEBHOOKS (Node `bindings`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct Binding {
    pub project_id: String,
    pub key: String,
    pub url: String,
    pub test_url: Option<String>,
    pub token_env: String,
    pub label: Option<String>,
}

fn parse_env_bindings(raw: &str) -> Vec<Binding> {
    let parsed: Value = match serde_json::from_str(raw) {
        Ok(value) => value,
        Err(_) => return Vec::new(),
    };
    let Some(items) = parsed.as_array() else {
        return Vec::new();
    };
    if items.len() > 200 {
        return Vec::new();
    }
    let mut bindings = Vec::with_capacity(items.len());
    for item in items {
        let Some(object) = item.as_object() else {
            return Vec::new();
        };
        let allowed = ["projectId", "key", "url", "testUrl", "tokenEnv"];
        if object.keys().any(|key| !allowed.contains(&key.as_str())) {
            return Vec::new();
        }
        let (Some(project_id), Some(key), Some(url), Some(token_env)) = (
            object.get("projectId").and_then(Value::as_str),
            object.get("key").and_then(Value::as_str),
            object.get("url").and_then(Value::as_str),
            object.get("tokenEnv").and_then(Value::as_str),
        ) else {
            return Vec::new();
        };
        let test_url = object.get("testUrl").and_then(Value::as_str);
        if project_id.is_empty()
            || char_len(project_id) > 100
            || !key_ok(key)
            || reqwest::Url::parse(url).is_err()
            || !token_env_ok(token_env)
            || test_url.is_some_and(|value| reqwest::Url::parse(value).is_err())
        {
            return Vec::new();
        }
        bindings.push(Binding {
            project_id: project_id.to_string(),
            key: key.to_string(),
            url: url.to_string(),
            test_url: test_url.map(str::to_string),
            token_env: token_env.to_string(),
            label: None,
        });
    }
    bindings
}

/// The env bindings alone (Node falls back to managed drafts only when this
/// list fails to parse, which `parse_env_bindings` mirrors with an empty
/// list).
pub fn env_bindings() -> Vec<Binding> {
    let raw = match std::env::var("KEPLER_N8N_WEBHOOKS") {
        Ok(raw) if !raw.trim().is_empty() => raw,
        _ => return Vec::new(),
    };
    parse_env_bindings(&raw)
}

fn draft_str<'a>(draft: &'a Value, key: &str) -> &'a str {
    draft.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// Node's `managedN8nBinding`: a published draft whose webhook path is a
/// Kepler-minted `kepler-<uuid>` and whose project still resolves to the
/// same editor instance with a webhook credential env configured.
pub fn managed_binding(draft: &Value) -> Option<Binding> {
    if draft_str(draft, "publishedAt").is_empty()
        || !kepler_webhook_path_ok(draft_str(draft, "webhookPath"))
    {
        return None;
    }
    let (config, _) = configuration_for_draft(
        draft_str(draft, "projectId"),
        draft_str(draft, "externalId"),
        draft_str(draft, "editorUrl"),
    )
    .ok()?;
    let token_env = config.webhook_token_env.as_ref()?;
    Some(Binding {
        project_id: draft_str(draft, "projectId").to_string(),
        key: format!("draft-{}", draft_str(draft, "id")),
        url: format!(
            "{}/webhook/{}",
            config.base,
            draft_str(draft, "webhookPath")
        ),
        test_url: None,
        token_env: token_env.clone(),
        label: Some(draft_str(draft, "name").to_string()).filter(|name| !name.is_empty()),
    })
}

fn kepler_webhook_path_ok(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("kepler-") else {
        return false;
    };
    rest.len() == 36
        && rest
            .chars()
            .all(|ch| (ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase()) || ch == '-')
}

/// Node's `bindings(drafts)`: managed first, env second.
pub fn all_bindings(drafts: &[Value]) -> Vec<Binding> {
    let mut bindings: Vec<Binding> = drafts.iter().filter_map(managed_binding).collect();
    bindings.extend(env_bindings());
    bindings
}

/// Node's `projectN8nBindings`: the public projection (no URLs, no tokens).
pub fn project_bindings(project_id: &str, drafts: &[Value]) -> Vec<Binding> {
    all_bindings(drafts)
        .into_iter()
        .filter(|binding| binding.project_id == project_id)
        .collect()
}

// ---------------------------------------------------------------------------
// Authoring configuration (KEPLER_N8N_AUTHORING, Node `configuration`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct AuthoringConfig {
    base: String,
    api_key: String,
    credential_id: String,
    webhook_token_env: Option<String>,
}

fn parse_authoring_entries(raw: &str) -> Option<Vec<Map<String, Value>>> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let items = parsed.as_array()?;
    if items.len() > 100 {
        return None;
    }
    let mut entries = Vec::with_capacity(items.len());
    for item in items {
        let object = item.as_object()?;
        let allowed = [
            "projectId",
            "baseUrl",
            "apiKeyEnv",
            "credentialId",
            "webhookTokenEnv",
        ];
        if object.keys().any(|key| !allowed.contains(&key.as_str())) {
            return None;
        }
        let project_id = object.get("projectId").and_then(Value::as_str)?;
        let base_url = object.get("baseUrl").and_then(Value::as_str)?;
        let api_key_env = object.get("apiKeyEnv").and_then(Value::as_str)?;
        let credential_id = object.get("credentialId").and_then(Value::as_str)?;
        let webhook_token_env = object.get("webhookTokenEnv").and_then(Value::as_str);
        if project_id.is_empty()
            || char_len(project_id) > 100
            || reqwest::Url::parse(base_url).is_err()
            || !api_key_env_ok(api_key_env)
            || !credential_id_ok(credential_id)
            || webhook_token_env.is_some_and(|value| !token_env_ok(value))
        {
            return None;
        }
        entries.push(object.clone());
    }
    Some(entries)
}

fn configuration(project_id: &str) -> Option<AuthoringConfig> {
    let raw = match std::env::var("KEPLER_N8N_AUTHORING") {
        Ok(raw) if !raw.trim().is_empty() => raw,
        _ => return None,
    };
    let entries = parse_authoring_entries(&raw)?;
    let matches: Vec<&Map<String, Value>> = entries
        .iter()
        .filter(|entry| entry.get("projectId").and_then(Value::as_str) == Some(project_id))
        .collect();
    if matches.len() != 1 {
        return None;
    }
    let entry = matches[0];
    let api_key_env = entry.get("apiKeyEnv").and_then(Value::as_str)?;
    let api_key = std::env::var(api_key_env)
        .ok()
        .filter(|value| !value.is_empty())?;
    let base_raw = entry.get("baseUrl").and_then(Value::as_str)?;
    let base = parse_n8n_url(base_raw).ok()?;
    Some(AuthoringConfig {
        base: trim_one_trailing_slash(base.as_str()),
        api_key,
        credential_id: entry
            .get("credentialId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        webhook_token_env: entry
            .get("webhookTokenEnv")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// Node's `canAuthorN8n`.
pub fn can_author(project_id: &str) -> bool {
    configuration(project_id).is_some()
}

fn configuration_for_draft(
    project_id: &str,
    external_id: &str,
    editor_url: &str,
) -> Result<(AuthoringConfig, String), String> {
    let _ = identifier_ok(external_id);
    let config = configuration(project_id)
        .filter(|config| editor_url == format!("{}/workflow/{}", config.base, external_id));
    match config {
        Some(config) if identifier_ok(external_id) => Ok((config, external_id.to_string())),
        _ => Err("The configured n8n instance changed.".to_string()),
    }
}

// ---------------------------------------------------------------------------
// Editor REST API (Node `n8nRequest` and the draft operations)
// ---------------------------------------------------------------------------

async fn read_limited_text(
    response: reqwest::Response,
    limit: usize,
    too_large: &str,
) -> Result<String, String> {
    use futures::StreamExt;
    let mut stream = response.bytes_stream();
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| error.to_string())?;
        if bytes.len() + chunk.len() > limit {
            return Err(too_large.to_string());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

async fn n8n_request(
    config: &AuthoringConfig,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?;
    let url = format!("{}/api/v1{}", config.base, path);
    // Node picks POST exactly when a body is present.
    let builder = if body.is_some() {
        client.post(&url)
    } else {
        client.get(&url)
    };
    let mut request = builder
        .header("X-N8N-API-KEY", config.api_key.clone())
        .header("Content-Type", "application/json");
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "n8n refused the request (HTTP {}).",
            response.status().as_u16()
        ));
    }
    let text = read_limited_text(response, 64_000, "The n8n draft receipt exceeds 64 KB.").await?;
    serde_json::from_str(&text).map_err(|error| error.to_string())
}

fn response_identifier(value: &Value, key: &str) -> Result<String, String> {
    let text = value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| identifier_ok(text))
        .ok_or_else(|| "invalid n8n response".to_string())?;
    Ok(text.to_string())
}

pub struct CreatedDraft {
    pub id: String,
    pub editor_url: String,
    pub webhook_path: String,
}

/// Node's `createN8nWebhookDraft`.
pub async fn create_draft(
    project_id: &str,
    project_key: &str,
    name: &str,
    blueprint: Option<&Blueprint>,
) -> Result<CreatedDraft, String> {
    let config = configuration(project_id).ok_or_else(|| {
        "n8n draft authoring has not been configured for this project.".to_string()
    })?;
    let webhook_path = format!("kepler-{}", Uuid::new_v4());
    let mut nodes = vec![
        json!({
            "id": Uuid::new_v4().to_string(),
            "webhookId": Uuid::new_v4().to_string(),
            "name": "Kepler input",
            "type": "n8n-nodes-base.webhook",
            "typeVersion": 2,
            "position": [240, 280],
            "parameters": {
                "httpMethod": "POST",
                "path": webhook_path,
                "authentication": "headerAuth",
                "responseMode": "responseNode",
                "options": {},
            },
            "credentials": { "httpHeaderAuth": { "id": config.credential_id } },
        }),
        json!({
            "id": Uuid::new_v4().to_string(),
            "name": "JSON result",
            "type": "n8n-nodes-base.respondToWebhook",
            "typeVersion": 1.4,
            "position": [if blueprint.is_some() { 920 } else { 500 }, 280],
            "parameters": {
                "respondWith": "json",
                "responseBody": if blueprint.is_some() { "={{ $json.body ?? $json }}" } else { "={{ $json.body }}" },
                "options": {},
            },
        }),
    ];
    let mut connections = json!({
        "Kepler input": { "main": [[{ "node": "JSON result", "type": "main", "index": 0 }]] },
    });
    if let Some(blueprint) = blueprint {
        let generated = blueprint_nodes(blueprint);
        nodes.extend(generated);
        connections = blueprint_connections(blueprint);
    }
    let workflow = json!({
        "name": format!("{project_key} · {name}"),
        "nodes": nodes,
        "connections": connections,
        "settings": { "executionOrder": "v1" },
    });
    let result = n8n_request(&config, "/workflows", Some(&workflow)).await?;
    if result.get("active").and_then(Value::as_bool) != Some(false) {
        return Err("invalid n8n response".to_string());
    }
    let id = response_identifier(&result, "id")?;
    Ok(CreatedDraft {
        editor_url: format!("{}/workflow/{}", config.base, id),
        id,
        webhook_path,
    })
}

fn blueprint_nodes(blueprint: &Blueprint) -> Vec<Value> {
    blueprint
        .nodes
        .iter()
        .enumerate()
        .map(|(index, node)| {
            let position = json!([460 + (index % 2) * 230, 120 + (index / 2) * 130]);
            match node {
                BlueprintNode::Noop { name } => json!({
                    "id": Uuid::new_v4().to_string(),
                    "name": name,
                    "position": position,
                    "type": "n8n-nodes-base.noOp",
                    "typeVersion": 1,
                    "parameters": {},
                }),
                BlueprintNode::Set { name, fields } => json!({
                    "id": Uuid::new_v4().to_string(),
                    "name": name,
                    "position": position,
                    "type": "n8n-nodes-base.set",
                    "typeVersion": 3.4,
                    "parameters": {
                        "assignments": {
                            "assignments": fields.iter().map(|(field, value)| {
                                let (kind, rendered) = match value {
                                    BlueprintLiteral::Text(text) => (
                                        "string",
                                        json!(format!("={{ {} }}", serde_json::to_string(text).unwrap_or_default())),
                                    ),
                                    BlueprintLiteral::Number(number) => ("number", number.clone()),
                                    BlueprintLiteral::Boolean(flag) => ("boolean", json!(flag)),
                                };
                                json!({
                                    "id": Uuid::new_v4().to_string(),
                                    "name": field,
                                    "type": kind,
                                    "value": rendered,
                                })
                            }).collect::<Vec<_>>(),
                        },
                        "options": {},
                    },
                }),
                BlueprintNode::Branch { name, field, equals } => json!({
                    "id": Uuid::new_v4().to_string(),
                    "name": name,
                    "position": position,
                    "type": "n8n-nodes-base.if",
                    "typeVersion": 2.2,
                    "parameters": {
                        "conditions": {
                            "options": { "caseSensitive": true, "typeValidation": "strict", "version": 2 },
                            "conditions": [{
                                "id": Uuid::new_v4().to_string(),
                                "leftValue": format!("={{ String(($json.body ?? $json)[{}] ?? \"\") }}", serde_json::to_string(field).unwrap_or_default()),
                                "rightValue": format!("={{ {} }}", serde_json::to_string(equals).unwrap_or_default()),
                                "operator": { "type": "string", "operation": "equals" },
                            }],
                            "combinator": "and",
                        },
                        "options": {},
                    },
                }),
            }
        })
        .collect()
}

fn blueprint_connections(blueprint: &Blueprint) -> Value {
    let mut connections: Map<String, Value> = Map::new();
    for edge in &blueprint.edges {
        let entry = connections
            .entry(edge.from.clone())
            .or_insert_with(|| json!({ "main": [[]] }));
        let main = entry
            .get_mut("main")
            .and_then(Value::as_array_mut)
            .expect("connections main array");
        while main.len() <= edge.output as usize {
            main.push(json!([]));
        }
        main[edge.output as usize]
            .as_array_mut()
            .expect("connections output array")
            .push(json!({ "node": edge.to, "type": "main", "index": 0 }));
    }
    Value::Object(connections)
}

/// Node's `startN8nDraftTest`: the draft must be inactive, then a manual
/// test run seeded at the Kepler input node.
pub async fn start_test(draft: &Value, input: &Value) -> Result<Value, String> {
    let (config, external_id) = configuration_for_draft(
        draft_str(draft, "projectId"),
        draft_str(draft, "externalId"),
        draft_str(draft, "editorUrl"),
    )?;
    let state = n8n_request(&config, &format!("/workflows/{external_id}"), None).await?;
    if state.get("active").and_then(Value::as_bool) != Some(false) {
        return Err("Tests require an inactive n8n draft.".to_string());
    }
    let start_millis = Utc::now().timestamp_millis();
    let body = json!({
        "runData": {
            "Kepler input": [{
                "startTime": start_millis,
                "executionTime": 0,
                "executionIndex": 0,
                "source": [],
                "data": { "main": [[{ "json": { "body": input } }]] },
            }],
        },
        "destinationNode": { "nodeName": "JSON result", "mode": "inclusive" },
    });
    let result = n8n_request(
        &config,
        &format!("/workflows/{external_id}/run"),
        Some(&body),
    )
    .await?;
    let execution_id = response_identifier(&result, "executionId")?;
    Ok(json!({ "executionId": execution_id }))
}

/// Node's `verifyN8nDraftTest`.
pub async fn verify_test(draft: &Value, execution_id: &str) -> Result<Value, String> {
    if !identifier_ok(execution_id) {
        return Err("invalid execution id".to_string());
    }
    let (config, external_id) = configuration_for_draft(
        draft_str(draft, "projectId"),
        draft_str(draft, "externalId"),
        draft_str(draft, "editorUrl"),
    )?;
    let execution = n8n_request(
        &config,
        &format!("/executions/{execution_id}?includeData=true"),
        None,
    )
    .await?;
    let workflow_id = response_identifier(&execution, "workflowId")?;
    if execution.get("status").and_then(Value::as_str) != Some("success") {
        return Err("invalid n8n response".to_string());
    }
    let execution_version = execution
        .get("workflowVersionId")
        .and_then(Value::as_str)
        .filter(|text| identifier_ok(text))
        .map(str::to_string)
        .or_else(|| {
            execution
                .get("workflowData")
                .and_then(|data| data.get("versionId"))
                .and_then(Value::as_str)
                .filter(|text| identifier_ok(text))
                .map(str::to_string)
        });
    let current = n8n_request(&config, &format!("/workflows/{external_id}"), None).await?;
    if current.get("active").and_then(Value::as_bool) != Some(false) {
        return Err("invalid n8n response".to_string());
    }
    let current_version = response_identifier(&current, "versionId")?;
    if workflow_id != external_id || execution_version.as_deref() != Some(current_version.as_str())
    {
        return Err("The successful execution belongs to another workflow or version.".to_string());
    }
    Ok(json!({
        "executionId": execution_id,
        "versionId": current_version,
        "checkedAt": iso_now(),
    }))
}

/// Node's `publishN8nDraft`.
pub async fn publish_draft(draft: &Value, version_id: &str) -> Result<(), String> {
    if !identifier_ok(version_id) {
        return Err("invalid version id".to_string());
    }
    let (config, external_id) = configuration_for_draft(
        draft_str(draft, "projectId"),
        draft_str(draft, "externalId"),
        draft_str(draft, "editorUrl"),
    )?;
    let current = n8n_request(&config, &format!("/workflows/{external_id}"), None).await?;
    let active = current
        .get("active")
        .and_then(Value::as_bool)
        .ok_or_else(|| "invalid n8n response".to_string())?;
    let current_version = response_identifier(&current, "versionId")?;
    let active_version = current
        .get("activeVersionId")
        .and_then(Value::as_str)
        .filter(|text| identifier_ok(text))
        .map(str::to_string);
    if active && active_version.as_deref() == Some(version_id) {
        return Ok(());
    }
    if active || current_version != version_id {
        return Err("The draft version changed after evaluation.".to_string());
    }
    let body = json!({ "versionId": version_id });
    let result = n8n_request(
        &config,
        &format!("/workflows/{external_id}/publish"),
        Some(&body),
    )
    .await?;
    if result.get("active").and_then(Value::as_bool) != Some(true) {
        return Err("Could not confirm publication of the reviewed version.".to_string());
    }
    if response_identifier(&result, "activeVersionId")? != version_id {
        return Err("Could not confirm publication of the reviewed version.".to_string());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Model authoring (Node `n8nAuthor.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum BlueprintLiteral {
    Text(String),
    Number(Value),
    Boolean(bool),
}

#[derive(Debug, Clone, PartialEq)]
pub enum BlueprintNode {
    Noop {
        name: String,
    },
    Set {
        name: String,
        fields: Vec<(String, BlueprintLiteral)>,
    },
    Branch {
        name: String,
        field: String,
        equals: String,
    },
}

impl BlueprintNode {
    fn name(&self) -> &str {
        match self {
            BlueprintNode::Noop { name }
            | BlueprintNode::Set { name, .. }
            | BlueprintNode::Branch { name, .. } => name,
        }
    }
    fn is_branch(&self) -> bool {
        matches!(self, BlueprintNode::Branch { .. })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct BlueprintEdge {
    pub from: String,
    pub to: String,
    pub output: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Blueprint {
    pub nodes: Vec<BlueprintNode>,
    pub edges: Vec<BlueprintEdge>,
}

fn blueprint_name_ok(text: &str) -> bool {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    char_len(text) <= 60
        && text
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == ' ' || ch == '_' || ch == '-')
}

fn blueprint_field_ok(text: &str) -> bool {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    char_len(text) <= 60
        && text
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

fn blueprint_literal_text(text: &str) -> Result<BlueprintLiteral, String> {
    if char_len(text) > 500 || text.contains("{{") || text.contains("}}") {
        return Err("invalid blueprint literal".to_string());
    }
    Ok(BlueprintLiteral::Text(text.to_string()))
}

fn exact_object_keys(object: &Map<String, Value>, expected: &[&str]) -> bool {
    object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key))
}

/// Node's `parseN8nBlueprint`, schema and connection rules included.
pub fn parse_blueprint(value: &Value) -> Result<Blueprint, String> {
    let invalid = || "invalid n8n blueprint".to_string();
    let object = value.as_object().ok_or_else(invalid)?;
    if !exact_object_keys(object, &["nodes", "edges"]) {
        return Err(invalid());
    }
    let nodes_raw = object
        .get("nodes")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let edges_raw = object
        .get("edges")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    if !(1..=24).contains(&nodes_raw.len()) || !(2..=80).contains(&edges_raw.len()) {
        return Err(invalid());
    }
    let mut nodes: Vec<BlueprintNode> = Vec::with_capacity(nodes_raw.len());
    for raw in nodes_raw {
        let node = raw.as_object().ok_or_else(invalid)?;
        let node_type = node
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let name = node
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        if !blueprint_name_ok(name) {
            return Err(invalid());
        }
        let parsed = match node_type {
            "noop" => {
                if !exact_object_keys(node, &["name", "type"]) {
                    return Err(invalid());
                }
                BlueprintNode::Noop {
                    name: name.to_string(),
                }
            }
            "set" => {
                if !exact_object_keys(node, &["name", "type", "fields"]) {
                    return Err(invalid());
                }
                let fields_raw = node
                    .get("fields")
                    .and_then(Value::as_object)
                    .ok_or_else(invalid)?;
                if !(1..=16).contains(&fields_raw.len()) {
                    return Err(invalid());
                }
                let mut fields = Vec::with_capacity(fields_raw.len());
                for (field, field_value) in fields_raw {
                    if !blueprint_field_ok(field) {
                        return Err(invalid());
                    }
                    let literal = match field_value {
                        Value::String(text) => blueprint_literal_text(text)?,
                        Value::Number(_) => BlueprintLiteral::Number(field_value.clone()),
                        Value::Bool(flag) => BlueprintLiteral::Boolean(*flag),
                        _ => return Err(invalid()),
                    };
                    fields.push((field.clone(), literal));
                }
                BlueprintNode::Set {
                    name: name.to_string(),
                    fields,
                }
            }
            "branch" => {
                if !exact_object_keys(node, &["name", "type", "field", "equals"]) {
                    return Err(invalid());
                }
                let field = node
                    .get("field")
                    .and_then(Value::as_str)
                    .ok_or_else(invalid)?;
                let equals = node
                    .get("equals")
                    .and_then(Value::as_str)
                    .ok_or_else(invalid)?;
                if !blueprint_field_ok(field) {
                    return Err(invalid());
                }
                let _ = blueprint_literal_text(equals)?;
                BlueprintNode::Branch {
                    name: name.to_string(),
                    field: field.to_string(),
                    equals: equals.to_string(),
                }
            }
            _ => return Err(invalid()),
        };
        nodes.push(parsed);
    }
    let mut edges: Vec<BlueprintEdge> = Vec::with_capacity(edges_raw.len());
    for raw in edges_raw {
        let edge = raw.as_object().ok_or_else(invalid)?;
        if !exact_object_keys(edge, &["from", "to", "output"]) {
            return Err(invalid());
        }
        let from = edge
            .get("from")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let to = edge.get("to").and_then(Value::as_str).ok_or_else(invalid)?;
        let output = edge.get("output").and_then(json_int).ok_or_else(invalid)?;
        if !blueprint_name_ok(from) || !blueprint_name_ok(to) || !(0..=1).contains(&output) {
            return Err(invalid());
        }
        edges.push(BlueprintEdge {
            from: from.to_string(),
            to: to.to_string(),
            output,
        });
    }

    let input = "Kepler input";
    let output = "JSON result";
    let mut names: std::collections::HashMap<&str, &BlueprintNode> =
        std::collections::HashMap::new();
    for node in &nodes {
        if names.insert(node.name(), node).is_some()
            || node.name() == input
            || node.name() == output
        {
            return Err("Node names must be unique.".to_string());
        }
    }
    let known: HashSet<&str> = names.keys().copied().chain([input, output]).collect();
    let mut outgoing: std::collections::HashMap<&str, Vec<&BlueprintEdge>> =
        std::collections::HashMap::new();
    let mut seen_edges: HashSet<String> = HashSet::new();
    for edge in &edges {
        // Node keys duplicate edges by their JSON text; from/to/output is
        // the same identity.
        let canonical = format!("{}|{}|{}", edge.from, edge.to, edge.output);
        if !known.contains(edge.from.as_str())
            || !known.contains(edge.to.as_str())
            || edge.from == output
            || edge.to == input
            || (edge.output == 1
                && !names
                    .get(edge.from.as_str())
                    .is_some_and(|node| node.is_branch()))
            || !seen_edges.insert(canonical)
        {
            return Err("The graph contains an invalid connection.".to_string());
        }
        outgoing.entry(edge.from.as_str()).or_default().push(edge);
    }

    fn visit<'a>(
        current: &'a str,
        names: &std::collections::HashMap<&'a str, &'a BlueprintNode>,
        outgoing: &std::collections::HashMap<&'a str, Vec<&'a BlueprintEdge>>,
        visited: &mut HashSet<String>,
        visiting: &mut HashSet<String>,
    ) -> Result<(), String> {
        if visiting.contains(current) {
            return Err("The draft contains a cycle.".to_string());
        }
        if visited.contains(current) {
            return Ok(());
        }
        visiting.insert(current.to_string());
        let edges = outgoing.get(current).cloned().unwrap_or_default();
        if current != "JSON result" && edges.is_empty() {
            return Err("Every path must reach JSON result.".to_string());
        }
        if names.get(current).is_some_and(|node| node.is_branch())
            && ![0, 1]
                .iter()
                .all(|index| edges.iter().any(|edge| edge.output == *index))
        {
            return Err("Connect both branch outputs.".to_string());
        }
        for edge in edges {
            visit(&edge.to, names, outgoing, visited, visiting)?;
        }
        visiting.remove(current);
        visited.insert(current.to_string());
        Ok(())
    }

    let mut visited: HashSet<String> = HashSet::new();
    let mut visiting: HashSet<String> = HashSet::new();
    visit(input, &names, &outgoing, &mut visited, &mut visiting)?;
    if visited.len() != known.len() {
        return Err("Every node must be reachable from Kepler input.".to_string());
    }
    Ok(Blueprint { nodes, edges })
}

struct ModelConfig {
    endpoint: String,
    model: String,
}

fn model_config() -> Option<ModelConfig> {
    let raw_url = std::env::var("KEPLER_N8N_MODEL_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())?;
    let model = std::env::var("KEPLER_N8N_MODEL")
        .ok()
        .filter(|value| !value.trim().is_empty())?;
    let url = parse_n8n_url(raw_url.trim()).ok()?;
    Some(ModelConfig {
        endpoint: format!("{}/chat/completions", trim_one_trailing_slash(url.as_str())),
        model,
    })
}

/// Node's `canGenerateN8nBlueprint`.
pub fn can_generate() -> bool {
    model_config().is_some()
}

const BLUEPRINT_SYSTEM_PROMPT: &str = "Design an n8n webhook graph. Return only JSON {nodes,edges}. Allowed nodes: {name,type:\"noop\"}, {name,type:\"set\",fields:{key:literalStringOrNumberOrBoolean}}, {name,type:\"branch\",field,equals:string}. Branch compares a root field (or the same field inside a webhook body). Edges use {from,to,output}, output 0 means default/true and output 1 means false. Kepler input and JSON result are implicit endpoints. Connect every path to JSON result, no cycles, max 24 nodes. Never invent credentials or tools. If the task requires unavailable capabilities, return {}.";

/// Node's `generateN8nBlueprint`.
pub async fn generate_blueprint(brief: &str) -> Result<Blueprint, String> {
    let config =
        model_config().ok_or_else(|| "The workflow authoring model is unavailable.".to_string())?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?;
    let body = json!({
        "model": config.model,
        "max_tokens": 3000,
        "response_format": { "type": "json_object" },
        "messages": [
            { "role": "system", "content": BLUEPRINT_SYSTEM_PROMPT },
            { "role": "user", "content": brief },
        ],
    });
    let mut request = client
        .post(&config.endpoint)
        .header("Content-Type", "application/json")
        .json(&body);
    if let Ok(key) = std::env::var("KEPLER_N8N_MODEL_KEY") {
        if !key.is_empty() {
            request = request.bearer_auth(key);
        }
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err("The model could not generate a graph.".to_string());
    }
    let text = read_limited_text(response, 48_000, "The model response exceeds 48 KB.").await?;
    let parsed: Value = serde_json::from_str(&text).map_err(|error| error.to_string())?;
    let content = parsed
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("message"))
        .and_then(|message| message.get("content"))
        .and_then(Value::as_str)
        .ok_or_else(|| "invalid model response".to_string())?;
    let blueprint: Value = serde_json::from_str(content).map_err(|error| error.to_string())?;
    parse_blueprint(&blueprint)
}

// ---------------------------------------------------------------------------
// Webhook invoke (Node `invokeN8n`)
// ---------------------------------------------------------------------------

/// Sends one workflow node's JSON to its n8n webhook and returns the JSON
/// response as the node output. Errors carry Node's strings; the workflow
/// runner masks them into its generic per-node failure either way.
pub async fn invoke_webhook(
    bindings: &[Binding],
    project_id: &str,
    key: &str,
    data: &Value,
    test: bool,
    execution_key: &str,
) -> Result<Value, String> {
    let matching: Vec<&Binding> = bindings
        .iter()
        .filter(|binding| binding.project_id == project_id && binding.key == key)
        .collect();
    if matching.len() != 1 {
        return Err("Select one n8n workflow configured for this project.".to_string());
    }
    let binding = matching[0];
    let address = if test {
        binding.test_url.as_deref()
    } else {
        Some(binding.url.as_str())
    }
    .ok_or_else(|| "This n8n workflow has no test webhook configured.".to_string())?;
    let url = reqwest::Url::parse(address)
        .map_err(|_| "The configured n8n webhook address is invalid.".to_string())?;
    if !n8n_url_allowed(&url) || is_cloud_metadata_address(url.host_str().unwrap_or_default()) {
        return Err("The configured n8n webhook address is invalid.".to_string());
    }
    if test {
        if let Ok(prod) = reqwest::Url::parse(&binding.url) {
            if prod == url {
                return Err("Configure a separate n8n test endpoint.".to_string());
            }
        }
    }
    let token = std::env::var(&binding.token_env)
        .ok()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "The configured n8n webhook credential is unavailable.".to_string())?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .post(url)
        .bearer_auth(token)
        .header("Content-Type", "application/json")
        .header("Idempotency-Key", execution_key)
        .json(data)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "The n8n webhook returned HTTP {}.",
            response.status().as_u16()
        ));
    }
    let text = read_limited_text(response, 64_000, "The n8n response exceeds 64 KB.").await?;
    serde_json::from_str(&text).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn webhook_url_rules_match_node() {
        let allowed = |raw: &str| {
            reqwest::Url::parse(raw)
                .map(|url| n8n_url_allowed(&url))
                .unwrap_or(false)
        };
        assert!(allowed("https://n8n.example.test/webhook/qa"));
        assert!(
            allowed("https://192.168.1.10/webhook/qa"),
            "Node allows private https gateways"
        );
        assert!(allowed("http://127.0.0.1:5678/webhook/qa"));
        assert!(allowed("http://localhost/webhook/qa"));
        assert!(allowed("http://[::1]/webhook/qa"));
        assert!(!allowed("http://n8n.example.test/webhook/qa"));
        assert!(
            !allowed("http://127.0.0.2/webhook/qa"),
            "Node loopback is exact-host only"
        );
        assert!(!allowed("https://user:pass@n8n.example.test/webhook/qa"));
        assert!(!allowed("https://n8n.example.test/webhook/qa?x=1"));
        assert!(!allowed("https://n8n.example.test/webhook/qa#frag"));
        assert!(!allowed("ftp://n8n.example.test/webhook/qa"));
        assert!(is_preview_loopback(
            &reqwest::Url::parse("http://127.0.0.1/").expect("url")
        ));
        assert!(!is_preview_loopback(
            &reqwest::Url::parse("http://127.0.0.2/").expect("url")
        ));
    }

    #[test]
    fn env_binding_parse_falls_back_to_empty_like_node() {
        let raw = r#"[{"projectId":"p1","key":"qa","url":"https://n8n.example.test/hook","tokenEnv":"KEPLER_N8N_TOKEN_A"}]"#;
        let parsed = parse_env_bindings(raw);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].key, "qa");
        assert!(parse_env_bindings("not json").is_empty());
        assert!(parse_env_bindings(r#"{"x":1}"#).is_empty());
        // One malformed entry poisons the whole env list, as Node's zod parse does.
        let bad = r#"[{"projectId":"p1","key":"qa","url":"https://x.test/h","tokenEnv":"KEPLER_N8N_TOKEN_A"},{"projectId":"p1","key":"bad key!","url":"https://x.test/h","tokenEnv":"KEPLER_N8N_TOKEN_A"}]"#;
        assert!(parse_env_bindings(bad).is_empty());
        let too_many = (0..201)
            .map(|index| format!(r#"{{"projectId":"p{index}","key":"k","url":"https://x.test/h","tokenEnv":"KEPLER_N8N_TOKEN_A"}}"#))
            .collect::<Vec<_>>()
            .join(",");
        assert!(parse_env_bindings(&format!("[{too_many}]")).is_empty());
    }

    #[test]
    fn blueprint_parse_accepts_branch_graph_and_refuses_node_shapes() {
        let valid = json!({
            "nodes": [
                { "name": "Check", "type": "branch", "field": "mode", "equals": "fast" },
                { "name": "Tag", "type": "set", "fields": { "route": "fast", "retries": 2 } },
            ],
            "edges": [
                { "from": "Kepler input", "to": "Check", "output": 0 },
                { "from": "Check", "to": "Tag", "output": 0 },
                { "from": "Check", "to": "JSON result", "output": 1 },
                { "from": "Tag", "to": "JSON result", "output": 0 },
            ],
        });
        let blueprint = parse_blueprint(&valid).expect("valid blueprint");
        assert_eq!(blueprint.nodes.len(), 2);

        let cycle = json!({
            "nodes": [{ "name": "Loop", "type": "noop" }],
            "edges": [
                { "from": "Kepler input", "to": "Loop", "output": 0 },
                { "from": "Loop", "to": "Loop", "output": 0 },
            ],
        });
        assert_eq!(
            parse_blueprint(&cycle).expect_err("cycle"),
            "The draft contains a cycle."
        );

        let dup = json!({
            "nodes": [
                { "name": "Same", "type": "noop" },
                { "name": "Same", "type": "noop" },
            ],
            "edges": [
                { "from": "Kepler input", "to": "Same", "output": 0 },
                { "from": "Same", "to": "JSON result", "output": 0 },
            ],
        });
        assert_eq!(
            parse_blueprint(&dup).expect_err("dup"),
            "Node names must be unique."
        );

        let bad_branch_output = json!({
            "nodes": [{ "name": "Step", "type": "noop" }],
            "edges": [
                { "from": "Kepler input", "to": "Step", "output": 0 },
                { "from": "Step", "to": "JSON result", "output": 1 },
            ],
        });
        assert_eq!(
            parse_blueprint(&bad_branch_output).expect_err("output 1"),
            "The graph contains an invalid connection."
        );

        let unreachable = json!({
            "nodes": [
                { "name": "Used", "type": "noop" },
                { "name": "Orphan", "type": "noop" },
            ],
            "edges": [
                { "from": "Kepler input", "to": "Used", "output": 0 },
                { "from": "Used", "to": "JSON result", "output": 0 },
                { "from": "Orphan", "to": "JSON result", "output": 0 },
            ],
        });
        assert_eq!(
            parse_blueprint(&unreachable).expect_err("unreachable"),
            "Every node must be reachable from Kepler input."
        );
    }

    // --- stub HTTP server for the editor round-trip and the webhook invoke ---

    type StubHandler = Arc<dyn Fn(&str, &str, &str) -> (u16, String) + Send + Sync>;

    async fn spawn_stub(handler: StubHandler) -> (u16, Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind stub");
        let port = listener.local_addr().expect("stub addr").port();
        let seen: Arc<std::sync::Mutex<Vec<String>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let handler = handler.clone();
                let recorded = recorded.clone();
                tokio::spawn(async move {
                    let mut buffer: Vec<u8> = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let header_end = loop {
                        if let Some(position) =
                            buffer.windows(4).position(|window| window == b"\r\n\r\n")
                        {
                            break position + 4;
                        }
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(read) => buffer.extend_from_slice(&chunk[..read]),
                        }
                    };
                    let head = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
                    let content_length: usize = head
                        .lines()
                        .find_map(|line| {
                            let lower = line.to_lowercase();
                            lower
                                .strip_prefix("content-length:")
                                .map(|value| value.trim().parse().unwrap_or(0))
                        })
                        .unwrap_or(0);
                    while buffer.len() < header_end + content_length {
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => break,
                            Ok(read) => buffer.extend_from_slice(&chunk[..read]),
                        }
                    }
                    let request_line = head.lines().next().unwrap_or_default().to_string();
                    let mut parts = request_line.split_whitespace();
                    let method = parts.next().unwrap_or_default().to_string();
                    let path = parts.next().unwrap_or_default().to_string();
                    let body = String::from_utf8_lossy(&buffer[header_end..]).into_owned();
                    recorded
                        .lock()
                        .expect("record lock")
                        .push(format!("{method} {path}\n{head}{body}"));
                    let (status, payload) = handler(&method, &path, &body);
                    let reason = if status == 200 { "OK" } else { "Error" };
                    let response = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        payload.len(),
                        payload
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.flush().await;
                });
            }
        });
        (port, seen)
    }

    #[tokio::test]
    async fn editor_round_trip_against_a_stub_n8n() {
        let handler: StubHandler = Arc::new(|method, path, _body| {
            let route = path.split('?').next().unwrap_or_default();
            match (method, route) {
                ("POST", "/api/v1/workflows") => {
                    (200, r#"{"id":"ext-1","active":false}"#.to_string())
                }
                ("GET", "/api/v1/workflows/ext-1") => {
                    (200, r#"{"active":false,"versionId":"ver-1"}"#.to_string())
                }
                ("POST", "/api/v1/workflows/ext-1/run") => {
                    (200, r#"{"executionId":"exec-1"}"#.to_string())
                }
                ("GET", "/api/v1/executions/exec-1") => (
                    200,
                    r#"{"workflowId":"ext-1","status":"success","workflowVersionId":"ver-1"}"#
                        .to_string(),
                ),
                ("POST", "/api/v1/workflows/ext-1/publish") => (
                    200,
                    r#"{"active":true,"activeVersionId":"ver-1"}"#.to_string(),
                ),
                _ => (404, r#"{"message":"missing"}"#.to_string()),
            }
        });
        let (port, seen) = spawn_stub(handler).await;
        let base = format!("http://127.0.0.1:{port}");
        std::env::set_var("KEPLER_N8N_API_TEST", "editor-key");
        std::env::set_var(
            "KEPLER_N8N_AUTHORING",
            json!([{
                "projectId": "proj-1",
                "baseUrl": base,
                "apiKeyEnv": "KEPLER_N8N_API_TEST",
                "credentialId": "cred-1",
                "webhookTokenEnv": "KEPLER_N8N_TOKEN_TEST",
            }])
            .to_string(),
        );
        assert!(can_author("proj-1"));
        assert!(!can_author("proj-2"));

        let created = create_draft("proj-1", "PRJ", "My draft", None)
            .await
            .expect("create");
        assert_eq!(created.id, "ext-1");
        assert_eq!(created.editor_url, format!("{base}/workflow/ext-1"));
        assert!(
            kepler_webhook_path_ok(&created.webhook_path),
            "{}",
            created.webhook_path
        );

        let draft = json!({
            "id": "draft-1",
            "projectId": "proj-1",
            "name": "My draft",
            "externalId": created.id,
            "editorUrl": created.editor_url,
            "webhookPath": created.webhook_path,
        });
        assert!(
            managed_binding(&draft).is_none(),
            "an unpublished draft is not a binding"
        );

        let started = start_test(&draft, &json!({ "answer": 1 }))
            .await
            .expect("sample");
        assert_eq!(started["executionId"], "exec-1");
        let verified = verify_test(&draft, "exec-1").await.expect("verify");
        assert_eq!(verified["versionId"], "ver-1");
        publish_draft(&draft, "ver-1").await.expect("publish");

        let mut published = draft.clone();
        published["publishedAt"] = json!("2026-01-01T00:00:00.000Z");
        let binding = managed_binding(&published).expect("managed binding");
        assert_eq!(binding.key, "draft-draft-1");
        assert_eq!(
            binding.url,
            format!("{base}/webhook/{}", draft_str(&published, "webhookPath"))
        );
        assert_eq!(binding.label.as_deref(), Some("My draft"));

        let requests = seen.lock().expect("seen").join("\n---\n");
        assert!(
            requests.contains("POST /api/v1/workflows "),
            "create called: {requests}"
        );
        assert!(
            requests.contains("\"Kepler input\""),
            "webhook node in create body: {requests}"
        );
        assert!(
            requests.contains("POST /api/v1/workflows/ext-1/run"),
            "sample called"
        );
        assert!(
            requests.contains("\"body\":{\"answer\":1}"),
            "sample input seeded: {requests}"
        );
        assert!(
            requests.contains("ver-1"),
            "publish pinned to the reviewed version"
        );

        std::env::remove_var("KEPLER_N8N_AUTHORING");
        std::env::remove_var("KEPLER_N8N_API_TEST");
        assert!(!can_author("proj-1"), "env-unset authoring fails soft");
    }

    #[tokio::test]
    async fn webhook_invoke_posts_to_the_stub_and_maps_the_json_back() {
        let handler: StubHandler = Arc::new(|method, path, _body| {
            if method == "POST" && path == "/hook" {
                (200, r#"{"answer":42}"#.to_string())
            } else {
                (404, r#"{}"#.to_string())
            }
        });
        let (port, seen) = spawn_stub(handler).await;
        std::env::set_var("KEPLER_N8N_TOKEN_STUBINVOKE", "stub-secret");
        let binding = Binding {
            project_id: "proj-1".to_string(),
            key: "qa-check".to_string(),
            url: format!("http://127.0.0.1:{port}/hook"),
            test_url: None,
            token_env: "KEPLER_N8N_TOKEN_STUBINVOKE".to_string(),
            label: None,
        };
        let output = invoke_webhook(
            &[binding],
            "proj-1",
            "qa-check",
            &json!({ "x": 1 }),
            false,
            "run-1:node-1",
        )
        .await
        .expect("invoke");
        assert_eq!(output, json!({ "answer": 42 }));
        let requests = seen.lock().expect("seen").join("\n");
        let lower = requests.to_lowercase();
        assert!(
            lower.contains("authorization: bearer stub-secret"),
            "{requests}"
        );
        assert!(
            lower.contains("idempotency-key: run-1:node-1"),
            "{requests}"
        );
        assert!(
            requests.contains("{\"x\":1}"),
            "request body forwarded: {requests}"
        );

        let missing = invoke_webhook(&[], "proj-1", "qa-check", &json!({}), false, "k")
            .await
            .expect_err("no binding");
        assert_eq!(
            missing,
            "Select one n8n workflow configured for this project."
        );
        std::env::remove_var("KEPLER_N8N_TOKEN_STUBINVOKE");
    }

    #[test]
    fn blueprint_system_prompt_is_the_node_wording() {
        // Guards against accidental edits to the exact model instruction.
        let prompt = BLUEPRINT_SYSTEM_PROMPT;
        assert!(prompt.starts_with("Design an n8n webhook graph."));
        assert!(prompt.contains("Kepler input and JSON result are implicit endpoints."));
        assert!(prompt.contains("Never invent credentials or tools."));
    }

    #[test]
    fn token_and_key_env_shapes_match_node_regexes() {
        assert!(token_env_ok("KEPLER_N8N_TOKEN_A1_B"));
        assert!(!token_env_ok("KEPLER_N8N_TOKEN_lower"));
        assert!(!token_env_ok("OTHER_TOKEN_A"));
        assert!(api_key_env_ok("KEPLER_N8N_API_PROD"));
        assert!(!api_key_env_ok("KEPLER_N8N_TOKEN_PROD"));
        assert!(identifier_ok("abc-DEF_123"));
        assert!(!identifier_ok("has space"));
        assert!(kepler_webhook_path_ok(&format!(
            "kepler-{}",
            Uuid::new_v4()
        )));
        assert!(!kepler_webhook_path_ok("kepler-XYZ"));
    }
}
