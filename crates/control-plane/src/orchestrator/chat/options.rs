//! What the chat's menus may offer: the models that can answer, the agents it can speak as, and how
//! much of the Claude subscription is used. Every entry is something a turn can really use.

use std::time::Duration;

use axum::{extract::State, http::HeaderMap, Json};
use serde::Serialize;
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

use super::claude::{self, UsageWindow};
use super::model::ModelConfig;
use crate::api::guards;
use crate::error::ApiError;
use crate::state::AppState;

const LIST_TIMEOUT: Duration = Duration::from_secs(5);
/// Parts of a model's name that mark it as something other than a chat model.
const NOT_CHAT: [&str; 13] = [
    "embed",
    "rerank",
    "retriever",
    "guard",
    "safety",
    "detector",
    "gliner",
    "translate",
    "clip",
    "calibration",
    "parse",
    "reward",
    "starcoder",
];

#[derive(Debug, Serialize, ToSchema)]
pub struct ModelOption {
    /// What to send back as `model`.
    pub id: String,
    pub label: String,
    /// `claude` for the subscription, `endpoint` for the configured model server.
    pub source: String,
    pub available: bool,
}

/// One coding CLI the picker may offer, from the Herdr catalog: whether its binary
/// is on this machine, its known models, and the efforts it accepts.
#[derive(Debug, Serialize, ToSchema)]
pub struct CliOption {
    pub id: String,
    pub label: String,
    pub available: bool,
    pub models: Vec<String>,
    /// The CLI keeps its own model list; the picker offers its own default.
    pub models_open: bool,
    pub efforts: Vec<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct AgentOption {
    pub id: Uuid,
    pub name: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ChatOptions {
    pub models: Vec<ModelOption>,
    /// The model that answers when a message names none.
    pub default_model: Option<String>,
    /// The reasoning efforts a Claude model accepts.
    pub efforts: Vec<String>,
    /// Every coding CLI on the Herdr catalog, installed or not.
    pub clis: Vec<CliOption>,
    pub agents: Vec<AgentOption>,
    pub usage: Vec<UsageWindow>,
}

fn is_chat_model(id: &str) -> bool {
    let id = id.to_ascii_lowercase();
    // The bare name of a gateway is a route of its own, not a model to pick.
    id.contains('/') && !NOT_CHAT.iter().any(|part| id.contains(part))
}

fn label(id: &str) -> String {
    id.rsplit('/').next().unwrap_or(id).to_string()
}

fn model_ids(body: &Value) -> Vec<String> {
    let mut ids: Vec<String> = body["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| model["id"].as_str())
        .filter(|id| is_chat_model(id))
        .map(str::to_string)
        .collect();
    ids.sort_by_key(|id| label(id));
    ids
}

async fn endpoint_models(config: &ModelConfig) -> Vec<String> {
    let mut request = reqwest::Client::new()
        .get(format!("{}/models", config.base_url))
        .timeout(LIST_TIMEOUT);
    if let Some(key) = &config.api_key {
        request = request.bearer_auth(key);
    }
    let body = match request.send().await {
        Ok(response) if response.status().is_success() => response.json::<Value>().await.ok(),
        _ => None,
    };
    body.map(|body| model_ids(&body)).unwrap_or_default()
}

#[utoipa::path(
    get,
    path = "/api/v1/orchestrator/options",
    tag = "orchestrator",
    responses(
        (status = 200, description = "What a chat message may choose", body = ChatOptions),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn chat_options(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<ChatOptions>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;

    let installed = claude::binary().is_some();
    let mut models: Vec<ModelOption> = claude::MODELS
        .iter()
        .map(|(id, name)| ModelOption {
            id: (*id).to_string(),
            label: (*name).to_string(),
            source: "claude".into(),
            available: installed,
        })
        .collect();

    let config = ModelConfig::from_env();
    if let Some(config) = &config {
        let mut ids = endpoint_models(config).await;
        // The configured model is offered even when the server lists nothing.
        if !ids.contains(&config.model) {
            ids.insert(0, config.model.clone());
        }
        models.extend(ids.into_iter().map(|id| ModelOption {
            label: label(&id),
            id,
            source: "endpoint".into(),
            available: true,
        }));
    }

    let agents = state
        .agents
        .list(context.organization.id, None)
        .await
        .map_err(ApiError::internal)?
        .into_iter()
        .filter(|agent| agent.enabled && agent.slug.as_deref() != Some("orchestrator"))
        .map(|agent| AgentOption {
            id: agent.id,
            name: agent.name,
        })
        .collect();

    let clis = crate::herdr::catalog::build_catalog(crate::herdr::binary_installed)
        .into_iter()
        .map(|profile| CliOption {
            id: profile.id,
            label: profile.name,
            available: profile.binary_installed_locally,
            models: profile.models,
            models_open: profile.models_open.unwrap_or(false),
            efforts: profile.efforts,
        })
        .collect();

    Ok(Json(ChatOptions {
        models,
        default_model: config.map(|config| config.model),
        efforts: claude::EFFORTS.iter().map(ToString::to_string).collect(),
        clis,
        agents,
        usage: claude::usage(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_chat_models_are_offered() {
        let body = serde_json::json!({"data": [
            {"id": "openvidia"},
            {"id": "nvidia/nemotron-3-ultra"},
            {"id": "nvidia/embed-qa-4"},
            {"id": "nvidia/llama-guard-4"},
            {"id": "z-ai/glm-5.3-flash"},
        ]});

        assert_eq!(
            model_ids(&body),
            ["z-ai/glm-5.3-flash", "nvidia/nemotron-3-ultra"]
        );
    }
}
