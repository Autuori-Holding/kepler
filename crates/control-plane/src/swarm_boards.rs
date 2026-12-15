//! Reads swarm boards off the host disk for the panel (read-only).
//!
//! A board is the directory a swarm run wrote through `crates/swarm-board`:
//! `board.jsonl` posts, `members.json` roster and `plan.json` overview. The
//! rules mirror `desktop/src/server/swarmBoard.ts`: a torn final line with no
//! newline is ignored, a broken middle line is a 422 naming its line, unknown
//! roster fields are ignored, and a missing roster derives members from the
//! posts. There is no write route: a board is the record of a run.
//!
//! Reading the host filesystem requires the same opt-in as the other host
//! surfaces (`repositories::host_gate`): a loopback bind or
//! `KEPLER_ALLOW_HOST_WORKSPACE`.

use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Component, Path, PathBuf},
};

use axum::{
    extract::{Path as AxumPath, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use crate::{api::auth::node_error, auth::AuthContext, state::AppState};

const MAIN_CHANNEL: &str = "main";
const ALL_CHANNELS: &str = "*";
const ALL_MEMBER: &str = "all";

/// The Node reader's failures, with the HTTP status the router mapped them to.
#[derive(Debug)]
enum BoardError {
    NotFound(String),
    Corrupt(String),
    Unreadable,
}

fn not_found(id: &str) -> BoardError {
    BoardError::NotFound(format!("No swarm board named {id}"))
}

/// Lexical `path.resolve`: relative paths join the working directory and
/// `.` / `..` segments fold without touching the filesystem.
fn resolve_path(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut out = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::RootDir => out.push(Component::RootDir.as_os_str()),
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

/// Where boards live: `KEPLER_SWARM_ROOT` when set, else `~/.kepler/swarms`.
pub(crate) fn swarm_root() -> PathBuf {
    let configured = std::env::var("KEPLER_SWARM_ROOT").ok().and_then(|value| {
        let trimmed = value.trim();
        (!trimmed.is_empty()).then(|| resolve_path(Path::new(trimmed)))
    });
    if let Some(root) = configured {
        return root;
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    resolve_path(&home.join(".kepler").join("swarms"))
}

/// One directory name inside the root and nothing else; `..`, slashes and an
/// empty id are refused with the same not-found message Node raises.
fn resolve_swarm_dir(root: &Path, id: &str) -> Result<PathBuf, BoardError> {
    let valid = {
        let mut chars = id.chars();
        let first_ok = chars.next().is_some_and(|c| c.is_ascii_alphanumeric());
        first_ok && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    if !valid {
        return Err(not_found(id));
    }
    let base = resolve_path(root);
    let dir = base.join(id);
    if dir == base || !dir.starts_with(&base) {
        return Err(not_found(id));
    }
    Ok(dir)
}

fn format_iso(moment: DateTime<Utc>) -> String {
    moment.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn updated_at(path: &Path) -> String {
    let epoch = DateTime::<Utc>::from_timestamp(0, 0).unwrap_or_else(Utc::now);
    match std::fs::metadata(path) {
        Ok(meta) => meta
            .modified()
            .map(|modified| format_iso(DateTime::<Utc>::from(modified)))
            .unwrap_or_else(|_| format_iso(epoch)),
        Err(_) => format_iso(epoch),
    }
}

/// Node's `readJson`: any failure, missing file included, reads as absent.
fn read_json(path: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

#[derive(Debug, Clone, Deserialize, Default)]
struct RawMember {
    role: Option<String>,
    wake_mode: Option<String>,
    channels: Option<Vec<String>>,
    last_read_seq: Option<f64>,
    model: Option<String>,
    killed: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
struct RawMessage {
    seq: f64,
    agent: Option<String>,
    text: Option<String>,
    time: Option<String>,
    kind: Option<String>,
    channel: Option<String>,
    control: Option<Value>,
}

/// Parses `board.jsonl`; a torn last line is ignored, a broken line in the
/// middle (or a line whose `seq` is not a finite number) is named.
fn parse_board(text: &str, file: &str) -> Result<Vec<RawMessage>, BoardError> {
    let complete = text.ends_with('\n');
    let mut lines: Vec<&str> = text.split('\n').collect();
    if complete {
        lines.pop();
    }
    let last_index = lines.len().saturating_sub(1);
    let mut messages = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let corrupt =
            |reason: String| BoardError::Corrupt(format!("{file}, line {}: {reason}", index + 1));
        let value: Value = match serde_json::from_str(line) {
            Ok(value) => value,
            Err(error) => {
                if index == last_index && !complete {
                    continue;
                }
                return Err(corrupt(error.to_string()));
            }
        };
        let seq_is_number = value
            .get("seq")
            .and_then(Value::as_f64)
            .is_some_and(f64::is_finite);
        if !seq_is_number {
            return Err(corrupt("seq is not a number".to_string()));
        }
        let message: RawMessage =
            serde_json::from_value(value).map_err(|error| corrupt(error.to_string()))?;
        messages.push(message);
    }
    Ok(messages)
}

fn is_name_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '-'
}

fn named_token(lower_text: &[char], lower_name: &[char]) -> bool {
    if lower_name.is_empty() {
        return false;
    }
    let mut from = 0;
    while from < lower_text.len() {
        let Some(offset) = lower_text[from..].iter().position(|ch| *ch == '@') else {
            return false;
        };
        let at = from + offset;
        let before = if at == 0 { ' ' } else { lower_text[at - 1] };
        let name_start = at + 1;
        let name_end = name_start + lower_name.len();
        if !is_name_char(before)
            && name_end <= lower_text.len()
            && &lower_text[name_start..name_end] == lower_name
        {
            let after_ok = lower_text.get(name_end).is_none_or(|ch| !is_name_char(*ch));
            if after_ok {
                return true;
            }
        }
        from = at + 1;
    }
    false
}

/// The part before a trailing `-<digits>`, as the Node regex `(.*)-(\d+)$`.
fn numbered_prefix(lower_name: &str) -> Option<String> {
    let (prefix, suffix) = lower_name.rsplit_once('-')?;
    if !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit()) {
        Some(prefix.to_string())
    } else {
        None
    }
}

/// The members one text names, in roster order, and whether it says `@all`.
fn mentions_in(text: &str, names: &[String]) -> (Vec<String>, bool) {
    let lower_text: Vec<char> = text.to_lowercase().chars().collect();
    let mut direct: Vec<String> = Vec::new();
    for name in names {
        let lowered = name.to_lowercase();
        if lowered == ALL_MEMBER {
            continue;
        }
        let lowered_chars: Vec<char> = lowered.chars().collect();
        let named = named_token(&lower_text, &lowered_chars)
            || numbered_prefix(&lowered).is_some_and(|prefix| {
                let prefix_chars: Vec<char> = prefix.chars().collect();
                named_token(&lower_text, &prefix_chars)
            });
        if named && !direct.contains(name) {
            direct.push(name.clone());
        }
    }
    let all_chars: Vec<char> = ALL_MEMBER.chars().collect();
    (direct, named_token(&lower_text, &all_chars))
}

fn role_of(name: &str, declared: Option<&str>) -> String {
    if let Some(role) = declared.map(str::to_lowercase) {
        if matches!(
            role.as_str(),
            "coordinator" | "worker" | "narrator" | "monitor"
        ) {
            return role;
        }
    }
    let base = numbered_prefix(&name.to_lowercase()).unwrap_or_else(|| name.to_lowercase());
    if matches!(base.as_str(), "coordinator" | "narrator" | "monitor") {
        base
    } else {
        "worker".to_string()
    }
}

fn state_of(member: Option<&RawMember>) -> String {
    if member.is_some_and(|member| member.killed == Some(true)) {
        return "killed".to_string();
    }
    if member.is_some_and(|member| {
        matches!(
            member.wake_mode.as_deref(),
            Some("mentions") | Some("anything")
        )
    }) {
        return "waiting".to_string();
    }
    "working".to_string()
}

/// Case-first ordering like JS `localeCompare` for ordinary identifiers,
/// instead of byte order which would sort every capital before `a`.
fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase()
        .cmp(&b.to_lowercase())
        .then_with(|| a.cmp(b))
}

fn roster_members(roster: Option<&Value>) -> BTreeMap<String, RawMember> {
    let Some(members) = roster
        .and_then(|value| value.get("members"))
        .and_then(Value::as_object)
    else {
        return BTreeMap::new();
    };
    members
        .iter()
        .map(|(name, value)| {
            let member = serde_json::from_value(value.clone()).unwrap_or_default();
            (name.clone(), member)
        })
        .collect()
}

fn string_field(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_string)
}

/// Node's `JSON.stringify` writes integral numbers without a fraction
/// (`2`, not `2.0`); keep the wire shape for sequence values.
fn serialize_number<S>(value: &f64, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    if value.fract() == 0.0 && *value >= i64::MIN as f64 && *value <= i64::MAX as f64 {
        serializer.serialize_i64(*value as i64)
    } else {
        serializer.serialize_f64(*value)
    }
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SwarmBoardPost {
    #[serde(serialize_with = "serialize_number")]
    pub seq: f64,
    pub agent: String,
    pub text: String,
    pub time: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub channel: String,
    pub mentions: Vec<String>,
    #[serde(rename = "mentionsAll")]
    pub mentions_all: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SwarmMemberView {
    pub name: String,
    pub role: String,
    pub state: String,
    #[serde(rename = "wakeMode")]
    pub wake_mode: String,
    #[serde(serialize_with = "serialize_number")]
    pub unread: f64,
    #[serde(rename = "lastReadSeq", serialize_with = "serialize_number")]
    pub last_read_seq: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub channels: Vec<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SwarmEdgeView {
    #[serde(rename = "from")]
    pub from: String,
    pub to: String,
    pub count: i64,
    pub direct: bool,
    #[serde(rename = "viaAll")]
    pub via_all: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SwarmChannelView {
    pub name: String,
    pub topic: String,
    pub archived: bool,
    pub members: Vec<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SwarmGoal {
    pub title: String,
    pub line: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SwarmPlanView {
    pub goal: SwarmGoal,
    pub tasks: BTreeMap<String, Value>,
    pub threads: Vec<Value>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SwarmBoardView {
    pub id: String,
    pub title: String,
    #[serde(serialize_with = "serialize_number")]
    pub head: f64,
    pub members: Vec<SwarmMemberView>,
    pub posts: Vec<SwarmBoardPost>,
    pub edges: Vec<SwarmEdgeView>,
    pub channels: Vec<SwarmChannelView>,
    pub plan: Option<SwarmPlanView>,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SwarmBoardSummary {
    pub id: String,
    pub title: String,
    #[serde(serialize_with = "serialize_number")]
    pub head: f64,
    pub members: u64,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SwarmBoardListResponse {
    pub root: String,
    pub boards: Vec<SwarmBoardSummary>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SwarmBoardResponse {
    pub board: SwarmBoardView,
}

fn normalize_plan(plan: Option<Value>) -> Option<SwarmPlanView> {
    let plan = plan.filter(|value| value.is_object())?;
    let goal = plan.get("goal").filter(|value| value.is_object());
    let goal_text = |key: &str| -> String {
        match goal.and_then(|value| value.get(key)) {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Number(number)) => number.to_string(),
            Some(Value::Bool(flag)) => flag.to_string(),
            _ => String::new(),
        }
    };
    let tasks = match plan.get("tasks") {
        Some(Value::Object(tasks)) => tasks.clone().into_iter().collect(),
        _ => BTreeMap::new(),
    };
    let threads = match plan.get("threads") {
        Some(Value::Array(threads)) => threads.clone(),
        _ => Vec::new(),
    };
    Some(SwarmPlanView {
        goal: SwarmGoal {
            title: goal_text("title"),
            line: goal_text("line"),
        },
        tasks,
        threads,
    })
}

fn build_edges(posts: &[SwarmBoardPost], names: &[String]) -> Vec<SwarmEdgeView> {
    let mut counts: BTreeMap<(String, String), SwarmEdgeView> = BTreeMap::new();
    let mut add = |from: &str, to: &str, direct: bool, via_all: bool| {
        if from == to {
            return;
        }
        let key = (from.to_string(), to.to_string());
        match counts.get_mut(&key) {
            Some(edge) => {
                edge.count += 1;
                edge.direct |= direct;
                edge.via_all |= via_all;
            }
            None => {
                counts.insert(
                    key.clone(),
                    SwarmEdgeView {
                        from: key.0,
                        to: key.1,
                        count: 1,
                        direct,
                        via_all,
                    },
                );
            }
        }
    };
    for post in posts {
        for name in &post.mentions {
            add(&post.agent, name, true, post.mentions_all);
        }
        if post.mentions_all {
            for name in names {
                if name != ALL_MEMBER {
                    add(&post.agent, name, false, true);
                }
            }
        }
    }
    let mut edges: Vec<SwarmEdgeView> = counts.into_values().collect();
    edges.sort_by(|a, b| locale_cmp(&a.from, &b.from).then_with(|| locale_cmp(&a.to, &b.to)));
    edges
}

fn ensure_channel<'a>(
    channels: &'a mut Vec<SwarmChannelView>,
    name: &str,
) -> &'a mut SwarmChannelView {
    if let Some(position) = channels.iter().position(|channel| channel.name == name) {
        return &mut channels[position];
    }
    channels.push(SwarmChannelView {
        name: name.to_string(),
        topic: String::new(),
        archived: false,
        members: Vec::new(),
    });
    channels.last_mut().expect("just pushed")
}

fn build_channels(
    messages: &[RawMessage],
    roster: &BTreeMap<String, RawMember>,
) -> Vec<SwarmChannelView> {
    let mut channels: Vec<SwarmChannelView> = Vec::new();
    ensure_channel(&mut channels, MAIN_CHANNEL);
    for message in messages {
        let Some(control) = message.control.as_ref() else {
            continue;
        };
        let Some(channel_name) =
            string_field(control.get("channel")).filter(|name| !name.is_empty())
        else {
            continue;
        };
        let op = string_field(control.get("op"));
        let channel = ensure_channel(&mut channels, &channel_name);
        match op.as_deref() {
            Some("create") => {
                if let Some(topic) = string_field(control.get("topic")) {
                    channel.topic = topic;
                }
                channel.archived = false;
            }
            Some("archive") => channel.archived = true,
            _ => {}
        }
    }
    for (name, member) in roster {
        for subscribed in member.channels.iter().flatten() {
            if subscribed == ALL_CHANNELS {
                continue;
            }
            ensure_channel(&mut channels, subscribed)
                .members
                .push(name.clone());
        }
    }
    channels.sort_by(|a, b| {
        if a.name == MAIN_CHANNEL {
            std::cmp::Ordering::Less
        } else if b.name == MAIN_CHANNEL {
            std::cmp::Ordering::Greater
        } else {
            locale_cmp(&a.name, &b.name)
        }
    });
    channels
}

fn board_title(id: &str, roster: Option<&Value>, plan: Option<&Value>) -> String {
    if let Some(title) = string_field(roster.and_then(|value| value.get("title"))) {
        return title;
    }
    if let Some(title) = string_field(
        plan.and_then(|value| value.get("goal"))
            .and_then(|value| value.get("title")),
    ) {
        return title;
    }
    id.to_string()
}

fn read_swarm_board(root: &Path, id: &str) -> Result<SwarmBoardView, BoardError> {
    let dir = resolve_swarm_dir(root, id)?;
    let board_path = dir.join("board.jsonl");
    let board_text = match std::fs::read_to_string(&board_path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(not_found(id));
        }
        Err(_) => return Err(BoardError::Unreadable),
    };
    let messages = parse_board(&board_text, &format!("{id}/board.jsonl"))?;
    let roster = read_json(&dir.join("members.json"));
    let plan = read_json(&dir.join("plan.json"));
    let members_by_name = roster_members(roster.as_ref());

    let post_messages: Vec<&RawMessage> = messages
        .iter()
        .filter(|message| message.control.is_none())
        .collect();
    let head = messages
        .iter()
        .fold(0.0f64, |max, message| max.max(message.seq));

    let mut name_set: BTreeSet<String> = members_by_name.keys().cloned().collect();
    for message in &post_messages {
        if let Some(agent) = message.agent.as_ref().filter(|agent| !agent.is_empty()) {
            name_set.insert(agent.clone());
        }
    }
    let mut names: Vec<String> = name_set.into_iter().collect();
    names.sort_by(|a, b| locale_cmp(a, b));

    let posts: Vec<SwarmBoardPost> = post_messages
        .iter()
        .map(|message| {
            let (mentions, mentions_all) =
                mentions_in(message.text.as_deref().unwrap_or_default(), &names);
            SwarmBoardPost {
                seq: message.seq,
                agent: message.agent.clone().unwrap_or_default(),
                text: message.text.clone().unwrap_or_default(),
                time: message.time.clone().unwrap_or_default(),
                kind: message.kind.clone(),
                channel: message
                    .channel
                    .clone()
                    .unwrap_or_else(|| MAIN_CHANNEL.to_string()),
                mentions,
                mentions_all,
            }
        })
        .collect();

    let members = names
        .iter()
        .map(|name| {
            let member = members_by_name.get(name);
            let read = member
                .and_then(|member| member.last_read_seq)
                .unwrap_or(0.0);
            let channels = match member.and_then(|member| member.channels.as_ref()) {
                Some(channels) if !channels.is_empty() => channels.clone(),
                _ => vec![ALL_CHANNELS.to_string()],
            };
            SwarmMemberView {
                name: name.clone(),
                role: role_of(name, member.and_then(|member| member.role.as_deref())),
                state: state_of(member),
                wake_mode: member
                    .and_then(|member| member.wake_mode.clone())
                    .unwrap_or_default(),
                unread: (head - read).max(0.0),
                last_read_seq: read,
                model: member.and_then(|member| member.model.clone()),
                channels,
            }
        })
        .collect();

    let edges = build_edges(&posts, &names);
    let channels = build_channels(&messages, &members_by_name);

    Ok(SwarmBoardView {
        id: id.to_string(),
        title: board_title(id, roster.as_ref(), plan.as_ref()),
        head,
        members,
        posts,
        edges,
        channels,
        plan: normalize_plan(plan),
        updated_at: updated_at(&board_path),
    })
}

fn list_swarm_boards(root: &Path) -> Result<Vec<SwarmBoardSummary>, std::io::Error> {
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut summaries = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let dir = entry.path();
        let board_path = dir.join("board.jsonl");
        let Ok(text) = std::fs::read_to_string(&board_path) else {
            continue;
        };
        let messages = parse_board(&text, "board.jsonl").unwrap_or_default();
        let roster = read_json(&dir.join("members.json"));
        let plan = read_json(&dir.join("plan.json"));
        let head = messages
            .iter()
            .fold(0.0f64, |max, message| max.max(message.seq));
        summaries.push(SwarmBoardSummary {
            title: board_title(&name, roster.as_ref(), plan.as_ref()),
            members: u64::try_from(roster_members(roster.as_ref()).len()).unwrap_or(0),
            head,
            updated_at: updated_at(&board_path),
            id: name,
        });
    }
    summaries.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| locale_cmp(&a.id, &b.id))
    });
    Ok(summaries)
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/swarm/boards", get(list_boards_handler))
        .route("/api/v1/swarm/boards/{id}", get(get_board_handler))
}

async fn require_authenticated(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, Response> {
    crate::api::auth::require_auth(state, headers)
        .await
        .map_err(|_| node_error(StatusCode::UNAUTHORIZED, "Authentication required"))
}

#[utoipa::path(
    get,
    path = "/api/v1/swarm/boards",
    tag = "swarm-boards",
    responses(
        (status = 200, description = "Swarm boards on this host, newest first", body = SwarmBoardListResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Host workspace access disabled", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn list_boards_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(response) = require_authenticated(&state, &headers).await {
        return response;
    }
    if let Err(response) = crate::repositories::host_gate() {
        return response;
    }
    let root = swarm_root();
    match list_swarm_boards(&root) {
        Ok(boards) => Json(SwarmBoardListResponse {
            root: root.display().to_string(),
            boards,
        })
        .into_response(),
        Err(_) => node_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to list swarm boards",
        ),
    }
}

#[utoipa::path(
    get,
    path = "/api/v1/swarm/boards/{id}",
    tag = "swarm-boards",
    params(("id" = String, Path, description = "Swarm board directory name")),
    responses(
        (status = 200, description = "One swarm board", body = SwarmBoardResponse),
        (status = 401, description = "Unauthorized", body = crate::api::auth::NodeErrorBody),
        (status = 403, description = "Host workspace access disabled", body = crate::api::auth::NodeErrorBody),
        (status = 404, description = "No such swarm board", body = crate::api::auth::NodeErrorBody),
        (status = 422, description = "Board file is corrupt", body = crate::api::auth::NodeErrorBody)
    )
)]
pub async fn get_board_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if let Err(response) = require_authenticated(&state, &headers).await {
        return response;
    }
    if let Err(response) = crate::repositories::host_gate() {
        return response;
    }
    match read_swarm_board(&swarm_root(), &id) {
        Ok(board) => Json(SwarmBoardResponse { board }).into_response(),
        Err(BoardError::NotFound(message)) => node_error(StatusCode::NOT_FOUND, message),
        Err(BoardError::Corrupt(message)) => node_error(StatusCode::UNPROCESSABLE_ENTITY, message),
        Err(BoardError::Unreadable) => node_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to read swarm board",
        ),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_torn_last_line_is_ignored_and_a_broken_middle_line_is_named() {
        let messages = parse_board(
            "{\"seq\":1,\"agent\":\"a\"}\n{\"seq\":2,\"ag",
            "run/board.jsonl",
        )
        .expect("torn tail");
        assert_eq!(messages.len(), 1);

        let error = parse_board("{\"seq\":1}\nnot json\n{\"seq\":3}\n", "run/board.jsonl")
            .expect_err("broken middle");
        match error {
            BoardError::Corrupt(message) => {
                assert!(message.starts_with("run/board.jsonl, line 2:"), "{message}")
            }
            other => panic!("expected corrupt, got {other:?}"),
        }

        let error = parse_board("{\"seq\":\"one\"}\n", "board.jsonl").expect_err("seq type");
        match error {
            BoardError::Corrupt(message) => {
                assert_eq!(message, "board.jsonl, line 1: seq is not a number")
            }
            other => panic!("expected corrupt, got {other:?}"),
        }
    }

    #[test]
    fn mentions_respect_word_starts_groups_and_all() {
        let names = vec![
            "parser".to_string(),
            "parser-2".to_string(),
            "verifier".to_string(),
        ];
        let (direct, _) = mentions_in("mail me@parser.example", &names);
        assert!(direct.is_empty());
        let (direct, _) = mentions_in("@parserx nope", &names);
        assert!(direct.is_empty());
        let (direct, _) = mentions_in("@parser take this", &names);
        assert_eq!(direct, vec!["parser".to_string(), "parser-2".to_string()]);
        let (direct, all) = mentions_in("@all and @verifier", &names);
        assert_eq!(direct, vec!["verifier".to_string()]);
        assert!(all);
    }

    #[test]
    fn board_ids_cannot_escape_the_root() {
        let root = Path::new("/tmp/kepler-boards");
        for bad in ["..", "a/b", "", ".hidden", "a\\b"] {
            match resolve_swarm_dir(root, bad) {
                Err(BoardError::NotFound(message)) => {
                    assert_eq!(message, format!("No swarm board named {bad}"))
                }
                other => panic!("{bad:?} must be refused, got {other:?}"),
            }
        }
        assert!(resolve_swarm_dir(root, "run-1").is_ok());
    }

    #[test]
    fn a_board_reads_its_roster_posts_edges_channels_and_plan() {
        let root = std::env::temp_dir().join(format!(
            "kepler-swarm-boards-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let dir = root.join("run-1");
        std::fs::create_dir_all(&dir).expect("board dir");
        std::fs::write(
            dir.join("board.jsonl"),
            concat!(
                "{\"seq\":1,\"agent\":\"coordinator\",\"text\":\"@parser take the lexer\",\"time\":\"2026-12-10 09:00:00\",\"kind\":\"brief\"}\n",
                "{\"seq\":2,\"agent\":\"parser\",\"text\":\"the lexer is done\",\"time\":\"2026-12-10 09:10:00\"}\n",
                "{\"seq\":3,\"control\":{\"op\":\"create\",\"channel\":\"lexer\",\"topic\":\"The lexer\"}}\n"
            ),
        )
        .expect("board file");
        std::fs::write(
            dir.join("members.json"),
            serde_json::to_string(&json!({
                "title": "Fix the lexer",
                "members": {
                    "coordinator": { "role": "coordinator", "wake_mode": "working", "last_read_seq": 3 },
                    "parser": { "role": "worker", "wake_mode": "mentions", "last_read_seq": 1, "channels": ["main", "lexer"] }
                }
            }))
            .expect("roster json"),
        )
        .expect("roster file");
        std::fs::write(
            dir.join("plan.json"),
            serde_json::to_string(&json!({
                "goal": { "title": "Fix the lexer", "line": "Audit, fix, verify." },
                "tasks": { "parser": "Take the lexer" },
                "threads": []
            }))
            .expect("plan json"),
        )
        .expect("plan file");

        let board = read_swarm_board(&root, "run-1").expect("board");
        assert_eq!(board.title, "Fix the lexer");
        assert_eq!(board.head, 3.0);
        assert_eq!(board.posts.len(), 2);
        assert_eq!(board.posts[0].mentions, vec!["parser".to_string()]);
        assert_eq!(board.posts[1].channel, MAIN_CHANNEL);
        let parser = board
            .members
            .iter()
            .find(|member| member.name == "parser")
            .expect("parser member");
        assert_eq!(parser.state, "waiting");
        assert_eq!(parser.unread, 2.0);
        assert_eq!(parser.last_read_seq, 1.0);
        assert!(board.edges.iter().any(|edge| edge.from == "coordinator"
            && edge.to == "parser"
            && edge.count == 1
            && edge.direct));
        assert_eq!(
            board
                .channels
                .iter()
                .map(|c| c.name.as_str())
                .collect::<Vec<_>>(),
            vec!["main", "lexer"]
        );
        assert_eq!(board.channels[1].topic, "The lexer");
        assert_eq!(board.channels[1].members, vec!["parser".to_string()]);
        let plan = board.plan.expect("plan");
        assert_eq!(plan.goal.line, "Audit, fix, verify.");
        assert_eq!(plan.tasks.get("parser"), Some(&json!("Take the lexer")));

        let listed = list_swarm_boards(&root).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "run-1");
        assert_eq!(listed[0].members, 2);

        let _ = std::fs::remove_dir_all(&root);
    }
}
