//! Claude Code as a chat model: the conversation goes to `claude -p` on standard input and the
//! owner's subscription pays for it, so no API key is read.
//!
//! The process is closed down to plain text: no tools, no MCP servers, no plugins, hooks or memory
//! files. Text read from a project can reach the model here, and it must not be able to act.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures::stream::Stream;
use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::time::Instant;
use utoipa::ToSchema;
use uuid::Uuid;

use super::ChatMessage;

/// The model identifiers this backend answers to. The CLI resolves each family to its newest model.
pub const MODELS: [(&str, &str); 3] = [
    ("claude:opus", "Claude Opus"),
    ("claude:sonnet", "Claude Sonnet"),
    ("claude:haiku", "Claude Haiku"),
];

pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

const TURN_LIMIT: Duration = Duration::from_secs(600);
const SECRET_VARIABLES: [&str; 3] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_API_KEY",
];

/// How much of one window of the subscription is used, as the CLI last reported it.
#[derive(Clone, Debug, PartialEq, Serialize, ToSchema)]
pub struct UsageWindow {
    /// The window's name in the CLI, such as `five_hour` or `seven_day`.
    pub window: String,
    /// The used fraction, from 0 to 1.
    pub used: f64,
    /// When the window starts again, in seconds since the Unix epoch.
    pub resets_at: i64,
}

static USAGE: Mutex<Vec<UsageWindow>> = Mutex::new(Vec::new());

/// The last figures seen. Empty until the first Claude turn since the engine started.
pub fn usage() -> Vec<UsageWindow> {
    USAGE
        .lock()
        .map(|windows| windows.clone())
        .unwrap_or_default()
}

/// The command line name for a model identifier, or `None` when it is not a Claude one.
pub fn family(model: &str) -> Option<&str> {
    MODELS
        .iter()
        .find(|(id, _)| *id == model)
        .and_then(|(id, _)| id.strip_prefix("claude:"))
}

/// The CLI to run: `KEPLER_CLAUDE_BIN`, else the first `claude` on the path.
pub fn binary() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("KEPLER_CLAUDE_BIN").map(PathBuf::from) {
        return path.is_file().then_some(path);
    }
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|directory| directory.join("claude"))
        .find(|candidate| candidate.is_file())
}

fn arguments(family: &str, effort: Option<&str>, system_prompt_file: &str) -> Vec<String> {
    let mut arguments: Vec<String> = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--safe-mode",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--tools",
        "",
        "--model",
        family,
        "--system-prompt-file",
        system_prompt_file,
    ]
    .iter()
    .map(ToString::to_string)
    .collect();
    if let Some(effort) = effort.filter(|effort| EFFORTS.contains(effort)) {
        arguments.extend(["--effort".to_string(), effort.to_string()]);
    }
    arguments
}

/// One prompt out of the thread: the CLI takes a single message, so earlier turns are quoted.
pub(super) fn transcript(history: &[ChatMessage]) -> String {
    let Some((last, earlier)) = history.split_last() else {
        return String::new();
    };
    if earlier.is_empty() {
        return last.content.clone();
    }
    let mut prompt = String::from("The conversation so far, for context:\n\n");
    for message in earlier {
        let speaker = if message.role == "user" {
            "Owner"
        } else {
            "You"
        };
        prompt.push_str(&format!("{speaker}: {}\n\n", message.content));
    }
    prompt.push_str("Answer this new message:\n\n");
    prompt.push_str(&last.content);
    prompt
}

/// What one line of the CLI's output means for the chat.
#[derive(Debug, PartialEq)]
enum Line {
    Model(String),
    Text(String),
    Usage(Vec<UsageWindow>),
    Finished(Result<Option<String>, String>),
    Other,
}

fn read_line(line: &str) -> Line {
    let Ok(event) = serde_json::from_str::<Value>(line) else {
        return Line::Other;
    };
    match event["type"].as_str() {
        Some("system") if event["subtype"] == "init" => event["model"]
            .as_str()
            .map_or(Line::Other, |model| Line::Model(model.to_string())),
        Some("stream_event") if event["event"]["delta"]["type"] == "text_delta" => event["event"]
            ["delta"]["text"]
            .as_str()
            .map_or(Line::Other, |text| Line::Text(text.to_string())),
        Some("rate_limit_event") => {
            let windows = event["rate_limit_info"]["unifiedWindows"]
                .as_object()
                .into_iter()
                .flatten()
                .filter_map(|(name, window)| {
                    Some(UsageWindow {
                        window: name.clone(),
                        used: window["utilization"].as_f64()?,
                        resets_at: window["resetsAt"].as_i64()?,
                    })
                })
                .collect();
            Line::Usage(windows)
        }
        Some("result") => {
            let text = event["result"].as_str().map(str::to_string);
            if event["is_error"].as_bool().unwrap_or(false) {
                Line::Finished(Err(
                    text.unwrap_or_else(|| "Claude Code returned an error.".into())
                ))
            } else {
                Line::Finished(Ok(text))
            }
        }
        _ => Line::Other,
    }
}

/// The system prompt on disk for the length of one turn: too long for an argument, and arguments are
/// visible to every process on the machine.
struct PromptFile(PathBuf);

impl PromptFile {
    async fn write(text: &str) -> std::io::Result<Self> {
        let path = std::env::temp_dir().join(format!("kepler-chat-{}.md", Uuid::new_v4()));
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let file = Self(path);
        let mut handle = options.open(&file.0).await?;
        handle.write_all(text.as_bytes()).await?;
        handle.flush().await?;
        Ok(file)
    }
}

impl Drop for PromptFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

struct Turn {
    child: Child,
    lines: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    deadline: Instant,
    model: Arc<OnceLock<String>>,
    wrote_text: bool,
    done: bool,
    _prompt: PromptFile,
}

/// Starts a turn. The returned cell holds the exact model name once the CLI has said it.
pub async fn open_stream(
    family: &str,
    effort: Option<&str>,
    system_prompt: &str,
    history: &[ChatMessage],
) -> Result<
    (
        impl Stream<Item = Result<String, String>>,
        Arc<OnceLock<String>>,
    ),
    String,
> {
    let binary = binary().ok_or("Claude Code is not installed on this machine.")?;
    let prompt_file = PromptFile::write(system_prompt)
        .await
        .map_err(|error| format!("the instructions could not be written: {error}"))?;

    let mut command = Command::new(binary);
    command
        .args(arguments(family, effort, &prompt_file.0.to_string_lossy()))
        // Outside any project, so no instruction file of a repository is picked up.
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for variable in SECRET_VARIABLES {
        command.env_remove(variable);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Claude Code could not start: {error}"))?;

    let mut stdin = child.stdin.take().ok_or("Claude Code has no input")?;
    let prompt = transcript(history);
    tokio::spawn(async move {
        let _ = stdin.write_all(prompt.as_bytes()).await;
    });
    let stdout = child.stdout.take().ok_or("Claude Code has no output")?;

    let model = Arc::new(OnceLock::new());
    let turn = Turn {
        child,
        lines: BufReader::new(stdout).lines(),
        deadline: Instant::now() + TURN_LIMIT,
        model: model.clone(),
        wrote_text: false,
        done: false,
        _prompt: prompt_file,
    };

    let stream = futures::stream::unfold(turn, |mut turn| async move {
        while !turn.done {
            let next = tokio::time::timeout_at(turn.deadline, turn.lines.next_line()).await;
            let line = match next {
                Err(_) => {
                    turn.done = true;
                    return Some((
                        Err("Claude Code did not finish in ten minutes.".into()),
                        turn,
                    ));
                }
                Ok(Err(error)) => {
                    turn.done = true;
                    return Some((Err(format!("Claude Code stopped: {error}")), turn));
                }
                Ok(Ok(None)) => {
                    turn.done = true;
                    if turn.wrote_text {
                        break;
                    }
                    let mut stderr = String::new();
                    if let Some(mut pipe) = turn.child.stderr.take() {
                        let _ = pipe.read_to_string(&mut stderr).await;
                    }
                    let reason = stderr
                        .lines()
                        .map(str::trim)
                        .find(|line| !line.is_empty())
                        .unwrap_or("Claude Code ended without an answer.");
                    return Some((Err(reason.to_string()), turn));
                }
                Ok(Ok(Some(line))) => line,
            };
            match read_line(&line) {
                Line::Model(name) => {
                    let _ = turn.model.set(name);
                }
                Line::Text(text) => {
                    turn.wrote_text = true;
                    return Some((Ok(text), turn));
                }
                Line::Usage(windows) => {
                    if let Ok(mut usage) = USAGE.lock() {
                        *usage = windows;
                    }
                }
                Line::Finished(result) => {
                    turn.done = true;
                    match result {
                        Err(error) => return Some((Err(error), turn)),
                        // A turn that sent no partial text still has its answer here.
                        Ok(Some(text)) if !turn.wrote_text => return Some((Ok(text), turn)),
                        Ok(_) => {}
                    }
                }
                Line::Other => {}
            }
        }
        None
    });

    Ok((stream, model))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_chat_runs_with_no_tools_and_no_customizations() {
        let arguments = arguments("opus", Some("high"), "/tmp/prompt.md");
        let after = |flag: &str| {
            let position = arguments.iter().position(|item| item == flag)?;
            arguments.get(position + 1).map(String::as_str)
        };

        assert_eq!(after("--tools"), Some(""));
        assert!(arguments.iter().any(|item| item == "--safe-mode"));
        assert!(arguments.iter().any(|item| item == "--strict-mcp-config"));
        assert_eq!(after("--model"), Some("opus"));
        assert_eq!(after("--effort"), Some("high"));
    }

    #[test]
    fn an_unknown_effort_is_not_passed_on() {
        let arguments = arguments("haiku", Some("--dangerously"), "/tmp/prompt.md");

        assert!(!arguments.iter().any(|item| item == "--effort"));
        assert!(!arguments.iter().any(|item| item == "--dangerously"));
    }

    #[test]
    fn only_the_listed_identifiers_name_a_claude_model() {
        assert_eq!(family("claude:sonnet"), Some("sonnet"));
        assert_eq!(family("claude:--help"), None);
        assert_eq!(family("nvidia/nemotron"), None);
    }

    #[test]
    fn output_lines_become_text_model_usage_and_errors() {
        assert_eq!(
            read_line(
                r#"{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"Hi"}}}"#
            ),
            Line::Text("Hi".into())
        );
        assert_eq!(
            read_line(r#"{"type":"system","subtype":"init","model":"claude-opus-5-5"}"#),
            Line::Model("claude-opus-5-5".into())
        );
        assert_eq!(
            read_line(
                r#"{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"seven_day":{"utilization":0.4,"resetsAt":100}}}}"#
            ),
            Line::Usage(vec![UsageWindow {
                window: "seven_day".into(),
                used: 0.4,
                resets_at: 100
            }])
        );
        assert_eq!(
            read_line(r#"{"type":"result","is_error":true,"result":"Not logged in"}"#),
            Line::Finished(Err("Not logged in".into()))
        );
    }

    #[test]
    fn earlier_turns_are_quoted_before_the_new_message() {
        let message = |role: &str, content: &str| ChatMessage {
            role: role.into(),
            content: content.into(),
        };
        assert_eq!(transcript(&[message("user", "Hello")]), "Hello");

        let prompt = transcript(&[
            message("user", "Name it Kepler"),
            message("assistant", "Done"),
            message("user", "What did I call it?"),
        ]);

        assert!(prompt.contains("Owner: Name it Kepler"));
        assert!(prompt.contains("You: Done"));
        assert!(prompt.ends_with("What did I call it?"));
    }
}
