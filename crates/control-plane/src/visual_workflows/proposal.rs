//! The deterministic workflow proposal: Node `proposal.ts` ported.
//!
//! The brief names exactly one n8n binding approved for the project (the
//! bindings come from `KEPLER_N8N_WEBHOOKS`, the same env list Node reads;
//! managed drafts belong to the excluded n8n authoring slice) and may carry
//! a schedule phrase ("every 2 hours", "ogni 30 minuti"). The proposal is a
//! draft graph plus the interval the UI may offer; it enables nothing.
//! Node mints fresh node ids per call, so determinism here means the same
//! brief always yields the same name, node types, config, positions, edges
//! and interval.

use std::collections::HashSet;
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{json, Value};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq)]
pub struct N8nBinding {
    pub project_id: String,
    pub key: String,
    pub test_available: bool,
}

fn url_is_valid(text: &str) -> bool {
    reqwest::Url::parse(text).is_ok()
}

/// Node's `bindingSchema` over the `KEPLER_N8N_WEBHOOKS` env list. Any parse
/// failure (bad JSON, a malformed entry, more than 200 bindings) makes Node
/// fall back to the managed drafts only, which in this slice means none.
pub fn bindings_from_env() -> Vec<N8nBinding> {
    let raw = match std::env::var("KEPLER_N8N_WEBHOOKS") {
        Ok(raw) if !raw.trim().is_empty() => raw,
        _ => return Vec::new(),
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(_) => return Vec::new(),
    };
    let Some(items) = parsed.as_array() else {
        return Vec::new();
    };
    if items.len() > 200 {
        return Vec::new();
    }
    let key_re = Regex::new(r"^[a-zA-Z0-9_-]{1,80}$").expect("static regex");
    let token_re = Regex::new(r"^KEPLER_N8N_TOKEN_[A-Z0-9_]{1,64}$").expect("static regex");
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
            || project_id.chars().count() > 100
            || !key_re.is_match(key)
            || !url_is_valid(url)
            || !token_re.is_match(token_env)
            || test_url.is_some_and(|value| !url_is_valid(value))
        {
            return Vec::new();
        }
        bindings.push(N8nBinding {
            project_id: project_id.to_string(),
            key: key.to_string(),
            test_available: test_url.is_some(),
        });
    }
    bindings
}

fn brief_tokens(brief: &str) -> HashSet<String> {
    let mut tokens = HashSet::new();
    let mut current = String::new();
    for ch in brief.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            current.push(ch);
        } else if !current.is_empty() {
            tokens.insert(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.insert(current);
    }
    tokens
}

fn schedule_regex() -> &'static Regex {
    static SCHEDULE: OnceLock<Regex> = OnceLock::new();
    SCHEDULE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:ogni|every)\s+(\d{1,5})\s*(minut[io]|minutes?|or[ae]|hours?)\b")
            .expect("static regex")
    })
}

/// Builds the proposal for one brief against the bindings approved for the
/// project. The returned value is the Node `proposal` object.
pub fn propose(project_id: &str, brief: &str, bindings: &[N8nBinding]) -> Result<Value, String> {
    let available: Vec<&N8nBinding> = bindings
        .iter()
        .filter(|binding| binding.project_id == project_id)
        .collect();
    let tokens = brief_tokens(brief);
    let matches: Vec<&&N8nBinding> = available
        .iter()
        .filter(|binding| tokens.contains(&binding.key.to_lowercase()))
        .collect();
    if matches.len() != 1 {
        return Err(if available.is_empty() {
            "This project has no approved n8n workflow yet.".to_string()
        } else {
            "Name exactly one n8n workflow approved for this project.".to_string()
        });
    }
    let binding = matches[0];

    let interval_minutes = schedule_regex().captures(brief).map(|captures| {
        let amount: i64 = captures[1].parse().unwrap_or_default();
        let unit = captures[2].to_lowercase();
        let multiplier = if unit.starts_with("or") || unit.starts_with("hour") {
            60
        } else {
            1
        };
        amount * multiplier
    });
    if let Some(interval) = interval_minutes {
        if !(1..=10_080).contains(&interval) {
            return Err("Choose a schedule from 1 minute to 7 days.".to_string());
        }
    }

    let manual = Uuid::new_v4().to_string();
    let run = Uuid::new_v4().to_string();
    let output = Uuid::new_v4().to_string();
    let graph = json!({
        "nodes": [
            { "id": manual, "type": "manual", "version": 1, "position": { "x": 30, "y": 80 }, "config": {} },
            { "id": run, "type": "n8n-workflow", "version": 1, "position": { "x": 270, "y": 80 }, "config": { "binding": binding.key } },
            { "id": output, "type": "output", "version": 1, "position": { "x": 510, "y": 80 }, "config": {} },
        ],
        "edges": [
            { "source": manual, "target": run },
            { "source": run, "target": output },
        ],
    });
    let mut proposal = json!({
        "name": format!("n8n · {}", binding.key),
        "graph": graph,
        "testAvailable": binding.test_available,
    });
    if let Some(interval) = interval_minutes {
        proposal["intervalMinutes"] = json!(interval);
    }
    Ok(proposal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::visual_workflows::engine::{order_graph, Graph};

    fn bindings() -> Vec<N8nBinding> {
        vec![
            N8nBinding {
                project_id: "project-demo".to_string(),
                key: "qa-check".to_string(),
                test_available: true,
            },
            N8nBinding {
                project_id: "project-demo".to_string(),
                key: "nightly".to_string(),
                test_available: false,
            },
            N8nBinding {
                project_id: "other-project".to_string(),
                key: "qa-check".to_string(),
                test_available: true,
            },
        ]
    }

    fn shape(proposal: &Value) -> Value {
        let nodes = proposal["graph"]["nodes"].as_array().expect("nodes");
        json!({
            "name": proposal["name"],
            "intervalMinutes": proposal.get("intervalMinutes"),
            "testAvailable": proposal["testAvailable"],
            "types": nodes.iter().map(|node| node["type"].clone()).collect::<Vec<_>>(),
            "configs": nodes.iter().map(|node| node["config"].clone()).collect::<Vec<_>>(),
            "positions": nodes.iter().map(|node| node["position"].clone()).collect::<Vec<_>>(),
        })
    }

    #[test]
    fn proposal_is_a_validated_draft_with_the_named_schedule() {
        let proposal =
            propose("project-demo", "Esegui qa-check ogni 2 ore", &bindings()).expect("proposal");
        assert_eq!(proposal["name"], "n8n · qa-check");
        assert_eq!(proposal["intervalMinutes"], 120);
        assert_eq!(proposal["testAvailable"], true);
        let graph = Graph::parse(&proposal["graph"]).expect("graph parses");
        let ordered = order_graph(&graph, true).expect("proposal validates");
        assert_eq!(
            ordered
                .iter()
                .map(|node| node.node_type.as_str())
                .collect::<Vec<_>>(),
            ["manual", "n8n-workflow", "output"]
        );
        assert_eq!(
            ordered[1].config.get("binding").map(String::as_str),
            Some("qa-check")
        );
    }

    #[test]
    fn proposal_shape_is_deterministic_across_calls() {
        let first =
            propose("project-demo", "Run qa-check every 30 minutes", &bindings()).expect("first");
        let second =
            propose("project-demo", "Run qa-check every 30 minutes", &bindings()).expect("second");
        assert_eq!(shape(&first), shape(&second));
        assert_eq!(shape(&first)["intervalMinutes"], 30);
        // Node omits the interval entirely when the brief carries no schedule.
        let unscheduled =
            propose("project-demo", "Run qa-check tonight", &bindings()).expect("unscheduled");
        assert!(unscheduled.get("intervalMinutes").is_none());
        let no_test = propose("project-demo", "Run nightly", &bindings()).expect("nightly");
        assert_eq!(no_test["testAvailable"], false);
    }

    #[test]
    fn proposal_refusals_keep_node_strings() {
        assert_eq!(
            propose("missing-project", "Run qa-check", &bindings()).expect_err("none here"),
            "This project has no approved n8n workflow yet."
        );
        assert_eq!(
            propose("project-demo", "Run qa-check-other", &bindings()).expect_err("not named"),
            "Name exactly one n8n workflow approved for this project."
        );
        assert_eq!(
            propose("project-demo", "Run qa-check and nightly", &bindings()).expect_err("two"),
            "Name exactly one n8n workflow approved for this project."
        );
        assert_eq!(
            propose("project-demo", "Run qa-check every 200 hours", &bindings())
                .expect_err("too long"),
            "Choose a schedule from 1 minute to 7 days."
        );
    }
}
