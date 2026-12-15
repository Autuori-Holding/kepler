//! The model bench board and route table (R5.5): plain JSON files written by the
//! bench ("systemone") and the providers' state file, read from configurable paths.
//! A missing or invalid file means "no table"; dispatch keeps today's choice.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::plan_engine::{StepRecord, StepRouteRecord};

#[derive(Debug, Clone, Deserialize)]
pub struct RouteEntry {
    pub agente: String,
    pub modello: String,
    #[serde(default)]
    pub punti: Option<f64>,
    #[serde(default)]
    pub secondi: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RouteTable {
    #[serde(default, rename = "creato")]
    pub created: Option<String>,
    #[serde(default)]
    pub rotte: BTreeMap<String, Vec<RouteEntry>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EnginesState {
    #[serde(default)]
    pub motori: BTreeMap<String, String>,
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

pub fn route_table_path() -> PathBuf {
    match std::env::var("KEPLER_ROUTE_TABLE") {
        Ok(value) if !value.trim().is_empty() => PathBuf::from(value.trim()),
        _ => home_dir().join(".cache/er0s-porta/instradamento.json"),
    }
}

pub fn engines_state_path() -> PathBuf {
    match std::env::var("KEPLER_ENGINES_STATE") {
        Ok(value) if !value.trim().is_empty() => PathBuf::from(value.trim()),
        _ => home_dir().join(".cache/er0s-porta/motori.json"),
    }
}

pub fn bench_status_path() -> PathBuf {
    match std::env::var("KEPLER_BENCH_STATUS") {
        Ok(value) if !value.trim().is_empty() => PathBuf::from(value.trim()),
        _ => home_dir().join(".cache/er0s-porta/banco-kepler.json"),
    }
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &std::path::Path) -> Option<T> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn load_route_table() -> Option<RouteTable> {
    read_json(&route_table_path())
}

pub fn load_engines_state() -> Option<EnginesState> {
    read_json(&engines_state_path())
}

fn parse_engine_key(key: &str) -> (String, Option<String>) {
    if let Some(open) = key.find('[') {
        if let Some(close) = key.find(']') {
            if close > open {
                return (
                    key[..open].trim().to_lowercase(),
                    Some(key[open + 1..close].trim().to_lowercase()),
                );
            }
        }
    }
    (key.trim().to_lowercase(), None)
}

/// A provider counts as stopped when any matching entry of the state file is not `libero`.
pub fn engine_is_stopped(agente: &str, modello: &str, engines: Option<&EnginesState>) -> bool {
    let Some(engines) = engines else {
        return false;
    };
    let agent = agente.to_lowercase();
    let model = modello.to_lowercase();
    for (key, state) in &engines.motori {
        if state.trim().to_lowercase() == "libero" {
            continue;
        }
        let (provider, model_key) = parse_engine_key(key);
        if let Some(wanted_model) = model_key {
            if wanted_model == model
                || model.ends_with(&format!("/{wanted_model}"))
                || wanted_model.ends_with(&format!("/{model}"))
            {
                return true;
            }
        } else if !provider.is_empty() && (agent.contains(&provider) || provider.contains(&agent)) {
            return true;
        }
    }
    false
}

fn step_kind(vertical_id: &str) -> &'static str {
    match vertical_id {
        "v01-architecture" => "piano-ceo",
        "v02-backend" => "codice-rust",
        "v03-frontend" => "codice-ts",
        "v04-security" => "revisione",
        "v05-devops" => "codice",
        "v06-database" => "sql",
        "v07-qa" => "codice",
        "v08-ai-agents" => "strumenti",
        "v09-code-review" => "revisione",
        "v10-product-ux" => "testi",
        "v11-documentation" => "testi",
        "v12-release" => "codice",
        _ => "codice",
    }
}

fn vertical_is_review(vertical_id: &str) -> bool {
    matches!(vertical_id, "v04-security" | "v09-code-review")
}

fn vertical_is_heavy(vertical_id: &str) -> bool {
    matches!(
        vertical_id,
        "v02-backend" | "v06-database" | "v07-qa" | "v12-release"
    )
}

fn step_level(vertical_id: &str, risk_level: Option<&str>) -> &'static str {
    let risk = risk_level.unwrap_or("");
    if vertical_is_review(vertical_id) || risk == "high" || risk == "critical" {
        return "difficile";
    }
    if vertical_id == "v11-documentation" || vertical_id == "v10-product-ux" {
        return if risk == "low" { "facile" } else { "medio" };
    }
    if risk == "low" && !vertical_is_heavy(vertical_id) {
        "facile"
    } else {
        "medio"
    }
}

fn step_duration(step: &StepRecord, level: &str) -> &'static str {
    if vertical_is_heavy(&step.vertical_id)
        || level == "difficile"
        || step.title.chars().count() > 180
    {
        "lunga"
    } else {
        "breve"
    }
}

fn claude_model_for(kind: &str, level: &str) -> &'static str {
    if level == "difficile" || kind == "revisione" {
        "opus"
    } else if level == "facile" {
        "haiku"
    } else {
        "sonnet"
    }
}

fn opencode_model_ok(model: &str) -> bool {
    !model.is_empty()
        && model.chars().count() <= 100
        && model
            .chars()
            .next()
            .map(|ch| ch.is_ascii_alphanumeric())
            .unwrap_or(false)
        && model
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "._:/-".contains(ch))
}

fn candidate_keys(kind: &str, level: &str, duration: &str) -> Vec<String> {
    let other = if duration == "breve" {
        "lunga"
    } else {
        "breve"
    };
    let generic = kind.split('-').next().unwrap_or(kind);
    let kinds: Vec<&str> = if generic == kind {
        vec![kind]
    } else {
        vec![kind, generic]
    };
    let mut keys = Vec::new();
    for k in kinds {
        keys.push(format!("{k}:{level}:{duration}"));
        keys.push(format!("{k}:{level}:{other}"));
    }
    keys
}

pub struct RouteChoice {
    pub agent: String,
    pub model: String,
    pub route_key: String,
    pub note: String,
}

pub fn choose_route(
    step: &StepRecord,
    table: Option<&RouteTable>,
    engines: Option<&EnginesState>,
) -> Option<RouteChoice> {
    let table = table?;
    let kind = step
        .kind
        .as_deref()
        .unwrap_or_else(|| step_kind(&step.vertical_id));
    let level = step.level.as_deref().unwrap_or("medio");
    let guarded_only =
        vertical_is_heavy(&step.vertical_id) || vertical_is_review(&step.vertical_id);
    let mut skipped: Vec<String> = Vec::new();
    for key in candidate_keys(kind, level, step_duration(step, level)) {
        let Some(entries) = table.rotte.get(&key) else {
            continue;
        };
        for entry in entries {
            if entry.modello.to_lowercase().contains("fable")
                || entry.agente.to_lowercase().contains("fable")
            {
                continue;
            }
            let is_claude = entry.agente.to_lowercase().contains("claude");
            let is_opencode = entry.agente.to_lowercase().contains("opencode");
            if !is_claude && !is_opencode {
                continue;
            }
            if is_opencode && (guarded_only || !opencode_model_ok(&entry.modello)) {
                continue;
            }
            if engine_is_stopped(&entry.agente, &entry.modello, engines) {
                skipped.push(format!("{} {}", entry.agente, entry.modello));
                continue;
            }
            let model = if is_claude {
                claude_model_for(kind, level).to_string()
            } else {
                entry.modello.clone()
            };
            let note = if skipped.is_empty() {
                format!("model {model} chosen by route {key}")
            } else {
                format!(
                    "model {model} chosen by route {key} (saltati i fornitori fermi: {})",
                    skipped.join(", ")
                )
            };
            return Some(RouteChoice {
                agent: if is_claude {
                    "claude-code".to_string()
                } else {
                    "opencode".to_string()
                },
                model,
                route_key: key,
                note,
            });
        }
    }
    None
}

/// Sets kind, level and the chosen route on every step of a plan (Node `annotateStepRoutes`).
pub fn annotate_step_routes(steps: &mut [StepRecord], risk_level: Option<&str>) {
    let table = load_route_table();
    let engines = load_engines_state();
    for step in steps.iter_mut() {
        step.kind = Some(step_kind(&step.vertical_id).to_string());
        step.level = Some(step_level(&step.vertical_id, risk_level).to_string());
        step.route =
            choose_route(step, table.as_ref(), engines.as_ref()).map(|choice| StepRouteRecord {
                agent: choice.agent,
                model: choice.model,
                route_key: Some(choice.route_key),
                note: Some(choice.note),
            });
    }
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct BenchEntryRecord {
    pub agent: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub points: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seconds: Option<f64>,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct BenchRouteRowRecord {
    pub key: String,
    pub kind: String,
    pub level: String,
    pub duration: String,
    pub entries: Vec<BenchEntryRecord>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct BenchModelRowRecord {
    pub agent: String,
    pub model: String,
    pub routes: i32,
    #[serde(rename = "averagePoints", skip_serializing_if = "Option::is_none")]
    pub average_points: Option<f64>,
    #[serde(rename = "averageSeconds", skip_serializing_if = "Option::is_none")]
    pub average_seconds: Option<f64>,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct BenchLastRunRecord {
    #[serde(rename = "startedAt")]
    pub started_at: String,
    #[serde(rename = "finishedAt")]
    pub finished_at: String,
    #[serde(rename = "exitCode")]
    pub exit_code: Option<i32>,
    #[serde(rename = "durationMs")]
    pub duration_ms: i64,
    #[serde(rename = "outputTail")]
    pub output_tail: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct BenchBoardRecord {
    #[serde(rename = "tableFound")]
    pub table_found: bool,
    #[serde(rename = "tableCreatedAt", skip_serializing_if = "Option::is_none")]
    pub table_created_at: Option<String>,
    pub routes: Vec<BenchRouteRowRecord>,
    pub models: Vec<BenchModelRowRecord>,
    pub engines: Vec<BenchEngineRecord>,
    #[serde(rename = "lastRun", skip_serializing_if = "Option::is_none")]
    pub last_run: Option<BenchLastRunRecord>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct BenchEngineRecord {
    pub name: String,
    pub state: String,
}

fn bench_state(agente: &str, modello: &str, engines: Option<&EnginesState>) -> String {
    match engines {
        None => "sconosciuto".to_string(),
        Some(_) if engine_is_stopped(agente, modello, engines) => "fermo".to_string(),
        Some(_) => "libero".to_string(),
    }
}

fn average(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        None
    } else {
        Some((values.iter().sum::<f64>() / values.len() as f64 * 10.0).round() / 10.0)
    }
}

#[allow(clippy::type_complexity)]
pub fn build_bench_board(
    table: Option<&RouteTable>,
    engines: Option<&EnginesState>,
) -> BenchBoardRecord {
    let mut routes: Vec<BenchRouteRowRecord> = Vec::new();
    if let Some(table) = table {
        for (key, entries) in &table.rotte {
            let mut parts = key.split(':');
            let kind = parts.next().unwrap_or(key).to_string();
            let level = parts.next().unwrap_or("").to_string();
            let duration = parts.next().unwrap_or("").to_string();
            routes.push(BenchRouteRowRecord {
                key: key.clone(),
                kind,
                level,
                duration,
                entries: entries
                    .iter()
                    .map(|entry| BenchEntryRecord {
                        agent: entry.agente.clone(),
                        model: entry.modello.clone(),
                        points: entry.punti,
                        seconds: entry.secondi,
                        state: bench_state(&entry.agente, &entry.modello, engines),
                    })
                    .collect(),
            });
        }
    }
    routes.sort_by(|a, b| a.key.cmp(&b.key));

    let mut per_model: Vec<(String, String, Vec<f64>, Vec<f64>, i32)> = Vec::new();
    for row in &routes {
        for entry in &row.entries {
            match per_model
                .iter_mut()
                .find(|(agent, model, _, _, _)| *agent == entry.agent && *model == entry.model)
            {
                Some((_, _, points, seconds, count)) => {
                    *count += 1;
                    if let Some(points_value) = entry.points {
                        points.push(points_value);
                    }
                    if let Some(seconds_value) = entry.seconds {
                        seconds.push(seconds_value);
                    }
                }
                None => per_model.push((
                    entry.agent.clone(),
                    entry.model.clone(),
                    entry.points.into_iter().collect(),
                    entry.seconds.into_iter().collect(),
                    1,
                )),
            }
        }
    }
    let mut models: Vec<BenchModelRowRecord> = per_model
        .into_iter()
        .map(
            |(agent, model, points, seconds, count)| BenchModelRowRecord {
                state: bench_state(&agent, &model, engines),
                average_points: average(&points),
                average_seconds: average(&seconds),
                routes: count,
                agent,
                model,
            },
        )
        .collect();
    models.sort_by(|a, b| {
        let points_a = a.average_points.unwrap_or(-1.0);
        let points_b = b.average_points.unwrap_or(-1.0);
        points_b
            .partial_cmp(&points_a)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.model.cmp(&b.model))
    });

    BenchBoardRecord {
        table_found: table.is_some(),
        table_created_at: table.and_then(|t| t.created.clone()),
        routes,
        models,
        engines: engines
            .map(|state| {
                state
                    .motori
                    .iter()
                    .map(|(name, value)| BenchEngineRecord {
                        name: name.clone(),
                        state: value.clone(),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        last_run: None,
    }
}

pub fn read_last_bench_run() -> Option<BenchLastRunRecord> {
    let raw: Value = read_json(&bench_status_path())?;
    let started_at = raw.get("startedAt")?.as_str()?.to_string();
    let finished_at = raw.get("finishedAt")?.as_str()?.to_string();
    Some(BenchLastRunRecord {
        exit_code: raw
            .get("exitCode")
            .and_then(Value::as_i64)
            .map(|v| v as i32),
        duration_ms: raw.get("durationMs").and_then(Value::as_i64).unwrap_or(0),
        output_tail: raw
            .get("outputTail")
            .and_then(Value::as_str)
            .map(|text| {
                let chars: Vec<char> = text.chars().collect();
                let start = chars.len().saturating_sub(2000);
                chars[start..].iter().collect()
            })
            .unwrap_or_default(),
        started_at,
        finished_at,
    })
}

use serde_json::Value;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bench_board_missing_table_is_empty() {
        let board = build_bench_board(None, None);
        assert!(!board.table_found);
        assert!(board.routes.is_empty());
        assert!(board.models.is_empty());
        assert!(board.engines.is_empty());
    }

    #[test]
    fn step_level_follows_node_rules() {
        assert_eq!(step_level("v11-documentation", Some("low")), "facile");
        assert_eq!(step_level("v11-documentation", Some("medium")), "medio");
        assert_eq!(step_level("v04-security", Some("low")), "difficile");
        assert_eq!(step_level("v02-backend", Some("low")), "medio");
        assert_eq!(step_level("v03-frontend", Some("low")), "facile");
    }
}
