//! The four tools an agent in a swarm has, over one board.
//!
//! A tool call carries no identity: the caller is the member the process was started as, so a
//! worker cannot post, read or wait as somebody else. What the call returns is JSON, because that
//! is what the MCP server sends back and what a test can assert on.
//!
//! The set is smaller than the origin's on purpose. `add` and `model` belong to whoever starts the
//! run, not to an agent: Kepler has launch profiles and a plan, and a board tool that spawned a
//! process would be a second scheduler. `models` has no meaning without the language server, so it
//! is not offered rather than offered and broken.

use serde_json::{json, Map, Value};
use thiserror::Error;

use crate::board::{BoardError, Message};
use crate::channels;
use crate::hub::Hub;
use crate::roster::Role;

/// Something a tool call got wrong.
#[derive(Debug, Error)]
pub enum ToolError {
    #[error("unknown tool: {0}")]
    UnknownTool(String),
    #[error("bad arguments for {tool}: {reason}")]
    BadArgs { tool: String, reason: String },
    #[error("not allowed: {0}")]
    Denied(String),
    #[error(transparent)]
    Board(#[from] BoardError),
}

/// The tool names, in the order they are listed.
pub const TOOL_NAMES: [&str; 4] = ["post_message", "read_board", "swarm_wait", "swarm"];

/// The descriptions and input schemas, as `tools/list` returns them.
pub fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "post_message",
            "description": "Post on the swarm board. This is how work is handed to another member: name them with @name. A post wakes whoever it names, and costs them a turn.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": {"type": "string", "description": "The post. Name the member who must act with @name."},
                    "channel": {"type": "string", "description": "Optional channel. Absent means main, which everyone sees."}
                },
                "required": ["text"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "read_board",
            "description": "Read the posts after a sequence number. Marks them read for you and returns the board head, so the next call can pass it as since.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "since": {"type": "integer", "minimum": 0, "description": "Last sequence number you have seen. 0 reads from the beginning."},
                    "channel": {"type": "string", "description": "One channel name, or * for every channel you see. Absent means every channel you see."},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "Maximum posts to return. Default 100."}
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "swarm_wait",
            "description": "Sleep until somebody posts after a sequence number, or until the timeout. Costs nothing while asleep. Returns the same posts read_board would.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "since": {"type": "integer", "minimum": 0, "description": "Last sequence number you have seen."},
                    "timeout_secs": {"type": "integer", "minimum": 1, "maximum": 3600, "description": "How long to sleep at most. Default 300."},
                    "channel": {"type": "string", "description": "One channel name, or * for every channel you see."}
                },
                "required": ["since"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "swarm",
            "description": "The swarm itself: who is in it and in what state, the title, killing a member, and the channels. Status is the action to call when unsure.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["status", "title", "kill", "channel"]},
                    "title": {"type": "string", "description": "For action=title."},
                    "name": {"type": "string", "description": "For action=kill: the member to kill. For action=channel op=subscribe: the member subscribing."},
                    "channel": {"type": "string", "description": "For action=channel: the channel name."},
                    "op": {"type": "string", "enum": ["create", "archive", "list", "subscribe"], "description": "For action=channel."},
                    "topic": {"type": "string", "description": "For action=channel op=create."}
                },
                "required": ["action"],
                "additionalProperties": false
            }
        }),
    ]
}

/// Runs one tool as `agent`.
pub fn call(hub: &Hub, agent: &str, name: &str, args: &Value) -> Result<Value, ToolError> {
    match name {
        "post_message" => post_message(hub, agent, args),
        "read_board" => read_board(hub, agent, args),
        "swarm_wait" => swarm_wait(hub, agent, args),
        "swarm" => swarm(hub, agent, args),
        other => Err(ToolError::UnknownTool(other.to_string())),
    }
}

fn object<'a>(tool: &str, args: &'a Value) -> Result<&'a Map<String, Value>, ToolError> {
    args.as_object().ok_or_else(|| ToolError::BadArgs {
        tool: tool.to_string(),
        reason: "arguments must be an object".to_string(),
    })
}

fn text_field(tool: &str, args: &Value, key: &str) -> Result<String, ToolError> {
    let value = object(tool, args)?
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    value.map(str::to_string).ok_or_else(|| ToolError::BadArgs {
        tool: tool.to_string(),
        reason: format!("{key} is required and must be a non-empty string"),
    })
}

fn optional_number(
    tool: &str,
    args: &Value,
    key: &str,
    min: i64,
    max: i64,
) -> Result<Option<i64>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let number = value.as_i64().ok_or_else(|| ToolError::BadArgs {
                tool: tool.to_string(),
                reason: format!("{key} must be an integer"),
            })?;
            if number < min || number > max {
                return Err(ToolError::BadArgs {
                    tool: tool.to_string(),
                    reason: format!("{key} must be between {min} and {max}"),
                });
            }
            Ok(Some(number))
        }
    }
}

fn optional_text(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn number_field(tool: &str, args: &Value, key: &str, min: i64, max: i64) -> Result<i64, ToolError> {
    let value = match args.get(key) {
        None => {
            return Err(ToolError::BadArgs {
                tool: tool.to_string(),
                reason: format!("{key} is required"),
            })
        }
        Some(Value::Null) => {
            return Err(ToolError::BadArgs {
                tool: tool.to_string(),
                reason: format!("{key} is required"),
            })
        }
        Some(value) => value.as_i64().ok_or_else(|| ToolError::BadArgs {
            tool: tool.to_string(),
            reason: format!("{key} must be an integer"),
        })?,
    };
    if value < min || value > max {
        return Err(ToolError::BadArgs {
            tool: tool.to_string(),
            reason: format!("{key} must be between {min} and {max}"),
        });
    }
    Ok(value)
}

fn message_json(message: &Message) -> Value {
    json!({
        "seq": message.seq,
        "agent": message.agent,
        "text": message.text,
        "time": message.time,
        "channel": message.channel(),
        "kind": message.kind,
    })
}

fn post_message(hub: &Hub, agent: &str, args: &Value) -> Result<Value, ToolError> {
    let text = text_field("post_message", args, "text")?;
    let channel = optional_text(args, "channel");
    if let Some(channel) = &channel {
        if channel != channels::MAIN && !hub.channel_list().iter().any(|c| &c.name == channel) {
            return Err(ToolError::BadArgs {
                tool: "post_message".to_string(),
                reason: format!(
                    "unknown channel {channel}: create it first with swarm channel create"
                ),
            });
        }
    }
    let seq = hub.post(agent, &text, channel.as_deref(), None)?;
    let named = hub.mentions(&text);
    Ok(json!({
        "seq": seq,
        "channel": channel.unwrap_or_else(|| channels::MAIN.to_string()),
        "mentions": named.direct,
        "all": named.all,
    }))
}

fn read_board(hub: &Hub, agent: &str, args: &Value) -> Result<Value, ToolError> {
    let since = optional_number("read_board", args, "since", 0, i64::MAX)?
        .map(|n| n as u64)
        .unwrap_or(0);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n.clamp(1, 1000) as usize)
        .unwrap_or(100);
    let channel = optional_text(args, "channel");
    let messages = hub.read(agent, since, channel.as_deref(), limit)?;
    let head = hub.head();
    let unread = hub
        .status()
        .into_iter()
        .find(|m| m.name == agent)
        .map(|m| m.unread)
        .unwrap_or(0);
    Ok(json!({
        "head": head,
        "unread": unread,
        "messages": messages.iter().map(message_json).collect::<Vec<_>>(),
    }))
}

fn swarm_wait(hub: &Hub, agent: &str, args: &Value) -> Result<Value, ToolError> {
    let since = number_field("swarm_wait", args, "since", 0, i64::MAX)? as u64;
    let timeout = args
        .get("timeout_secs")
        .and_then(Value::as_u64)
        .map(|n| n.clamp(1, 3600))
        .unwrap_or(300);
    let channel = optional_text(args, "channel");
    let waited = hub.wait(
        agent,
        since,
        channel.as_deref(),
        std::time::Duration::from_secs(timeout),
    )?;
    Ok(json!({
        "head": waited.head,
        "woken": waited.woken,
        "messages": waited.messages.iter().map(message_json).collect::<Vec<_>>(),
    }))
}

fn swarm(hub: &Hub, agent: &str, args: &Value) -> Result<Value, ToolError> {
    let action = text_field("swarm", args, "action")?;
    let coordinator = hub
        .members()
        .members
        .get(agent)
        .map(|m| m.role_of(agent) == Role::Coordinator)
        .unwrap_or(false);
    match action.as_str() {
        "status" => {
            let roster = hub.members();
            Ok(json!({
                "title": roster.title,
                "head": hub.head(),
                "members": hub.status().iter().map(|m| json!({
                    "name": m.name,
                    "role": m.role,
                    "state": m.state,
                    "wake_mode": m.wake_mode,
                    "unread": m.unread,
                    "last_read_seq": m.last_read_seq,
                    "model": m.model,
                    "channels": m.channels,
                })).collect::<Vec<_>>(),
                "channels": hub.channel_list(),
            }))
        }
        "title" => {
            if !coordinator {
                return Err(ToolError::Denied(
                    "only the coordinator sets the title".to_string(),
                ));
            }
            let title = text_field("swarm", args, "title")?;
            hub.set_title(&title)?;
            Ok(json!({ "title": title }))
        }
        "kill" => {
            if !coordinator {
                return Err(ToolError::Denied(
                    "only the coordinator kills a member".to_string(),
                ));
            }
            let name = text_field("swarm", args, "name")?;
            if name == agent {
                return Err(ToolError::Denied(
                    "the coordinator cannot kill itself".to_string(),
                ));
            }
            let known = hub.members().members.contains_key(&name);
            if !known {
                return Err(ToolError::BadArgs {
                    tool: "swarm".to_string(),
                    reason: format!("no member named {name}"),
                });
            }
            Ok(json!({ "name": name, "killed": hub.kill(&name) }))
        }
        "channel" => {
            let op = text_field("swarm", args, "op")?;
            match op.as_str() {
                "list" => Ok(json!({ "channels": hub.channel_list() })),
                "create" => {
                    if !coordinator {
                        return Err(ToolError::Denied(
                            "only the coordinator creates a channel".to_string(),
                        ));
                    }
                    let name = text_field("swarm", args, "name")?;
                    if name == channels::MAIN {
                        return Err(ToolError::BadArgs {
                            tool: "swarm".to_string(),
                            reason: "main exists and is not created".to_string(),
                        });
                    }
                    let topic = optional_text(args, "topic");
                    hub.create_channel(&name, topic.as_deref())?;
                    Ok(json!({ "created": name }))
                }
                "archive" => {
                    if !coordinator {
                        return Err(ToolError::Denied(
                            "only the coordinator archives a channel".to_string(),
                        ));
                    }
                    let name = text_field("swarm", args, "name")?;
                    hub.archive_channel(&name)?;
                    Ok(json!({ "archived": name }))
                }
                "subscribe" => {
                    let name = text_field("swarm", args, "name")?;
                    if name != agent {
                        return Err(ToolError::Denied(
                            "a member subscribes only itself".to_string(),
                        ));
                    }
                    let channel = text_field("swarm", args, "channel")?;
                    if !hub.channel_list().iter().any(|c| c.name == channel) {
                        return Err(ToolError::BadArgs {
                            tool: "swarm".to_string(),
                            reason: format!("unknown channel {channel}"),
                        });
                    }
                    Ok(json!({ "subscribed": channel, "ok": hub.subscribe(agent, &channel) }))
                }
                other => Err(ToolError::BadArgs {
                    tool: "swarm".to_string(),
                    reason: format!("unknown channel op {other}"),
                }),
            }
        }
        other => Err(ToolError::BadArgs {
            tool: "swarm".to_string(),
            reason: format!("unknown action {other}"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::roster::Role;
    use std::path::{Path, PathBuf};

    fn hub(tag: &str) -> (Hub, PathBuf) {
        let dir = std::env::temp_dir().join(format!("kepler-tools-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let hub = Hub::open(&dir).unwrap();
        hub.ensure_member("coordinator", Role::Coordinator, "working");
        hub.ensure_member("parser", Role::Worker, "mentions");
        hub.ensure_member("verifier", Role::Worker, "mentions");
        (hub, dir)
    }

    fn cleanup(dir: &Path) {
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_post_names_who_must_act_and_wakes_them() {
        let (hub, dir) = hub("post");
        let result = call(
            &hub,
            "coordinator",
            "post_message",
            &json!({"text": "@parser the api is in src/api.rs:40"}),
        )
        .unwrap();
        assert_eq!(result["seq"], 1);
        assert_eq!(result["mentions"], json!(["parser"]));
        assert!(!result["all"].as_bool().unwrap());

        let parser_unread = call(&hub, "parser", "read_board", &json!({})).unwrap();
        assert_eq!(parser_unread["unread"], 0);
        assert_eq!(
            parser_unread["messages"][0]["text"],
            "@parser the api is in src/api.rs:40"
        );
        cleanup(&dir);
    }

    #[test]
    fn a_read_moves_only_the_readers_cursor() {
        let (hub, dir) = hub("cursor");
        call(
            &hub,
            "coordinator",
            "post_message",
            &json!({"text": "@parser go"}),
        )
        .unwrap();
        call(
            &hub,
            "coordinator",
            "post_message",
            &json!({"text": "@verifier check"}),
        )
        .unwrap();
        let read = call(&hub, "parser", "read_board", &json!({"since": 0})).unwrap();
        assert_eq!(read["head"], 2);
        assert_eq!(read["unread"], 0);
        assert_eq!(read["messages"].as_array().unwrap().len(), 2);

        let status = call(&hub, "coordinator", "swarm", &json!({"action": "status"})).unwrap();
        let members = status["members"].as_array().unwrap();
        let verifier = members.iter().find(|m| m["name"] == "verifier").unwrap();
        assert_eq!(verifier["unread"], 2);
        assert_eq!(verifier["state"], "waiting");
        cleanup(&dir);
    }

    #[test]
    fn wait_returns_on_a_post_and_reports_a_timeout() {
        let (hub, dir) = hub("wait");
        let writer = hub.clone();
        let thread = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(60));
            call(
                &writer,
                "coordinator",
                "post_message",
                &json!({"text": "@parser ready"}),
            )
            .unwrap();
        });
        let waited = call(
            &hub,
            "parser",
            "swarm_wait",
            &json!({"since": 0, "timeout_secs": 5}),
        )
        .unwrap();
        thread.join().unwrap();
        assert_eq!(waited["woken"], true);
        assert_eq!(waited["messages"].as_array().unwrap().len(), 1);

        let quiet = call(
            &hub,
            "parser",
            "swarm_wait",
            &json!({"since": 1, "timeout_secs": 1}),
        )
        .unwrap();
        assert_eq!(quiet["woken"], false);
        cleanup(&dir);
    }

    #[test]
    fn only_the_coordinator_kills_and_nobody_kills_itself() {
        let (hub, dir) = hub("kill");
        let denied = call(
            &hub,
            "parser",
            "swarm",
            &json!({"action": "kill", "name": "verifier"}),
        );
        assert!(matches!(denied, Err(ToolError::Denied(_))));
        let self_kill = call(
            &hub,
            "coordinator",
            "swarm",
            &json!({"action": "kill", "name": "coordinator"}),
        );
        assert!(matches!(self_kill, Err(ToolError::Denied(_))));
        let killed = call(
            &hub,
            "coordinator",
            "swarm",
            &json!({"action": "kill", "name": "parser"}),
        )
        .unwrap();
        assert_eq!(killed["killed"], true);
        let status = call(&hub, "coordinator", "swarm", &json!({"action": "status"})).unwrap();
        let parser = status["members"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["name"] == "parser")
            .unwrap();
        assert_eq!(parser["state"], "killed");
        cleanup(&dir);
    }

    #[test]
    fn a_channel_is_created_then_joined_then_posted_to() {
        let (hub, dir) = hub("chan");
        call(
            &hub,
            "coordinator",
            "swarm",
            &json!({"action": "channel", "op": "create", "name": "lexer", "topic": "the lexer"}),
        )
        .unwrap();
        let bad = call(
            &hub,
            "parser",
            "post_message",
            &json!({"text": "hi", "channel": "nope"}),
        );
        assert!(matches!(bad, Err(ToolError::BadArgs { .. })));
        let posted = call(
            &hub,
            "parser",
            "post_message",
            &json!({"text": "lexer tests pass", "channel": "lexer"}),
        )
        .unwrap();
        call(
            &hub,
            "parser",
            "swarm",
            &json!({"action": "channel", "op": "subscribe", "name": "parser", "channel": "lexer"}),
        )
        .unwrap();
        assert_eq!(posted["channel"], "lexer");
        let list = call(
            &hub,
            "coordinator",
            "swarm",
            &json!({"action": "channel", "op": "list"}),
        )
        .unwrap();
        assert!(list["channels"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["name"] == "lexer"));
        cleanup(&dir);
    }

    #[test]
    fn bad_calls_name_what_was_wrong() {
        let (hub, dir) = hub("bad");
        assert!(matches!(
            call(&hub, "parser", "nope", &json!({})),
            Err(ToolError::UnknownTool(_))
        ));
        assert!(matches!(
            call(&hub, "parser", "post_message", &json!({"text": "   "})),
            Err(ToolError::BadArgs { .. })
        ));
        assert!(call(&hub, "parser", "read_board", &json!({"since": -1})).is_err());
        assert!(matches!(
            call(&hub, "parser", "swarm_wait", &json!({})),
            Err(ToolError::BadArgs { .. })
        ));
        cleanup(&dir);
    }

    #[test]
    fn definitions_are_four_unique_tools_with_schemas() {
        let defs = definitions();
        assert_eq!(defs.len(), TOOL_NAMES.len());
        let mut names: Vec<&str> = defs.iter().map(|d| d["name"].as_str().unwrap()).collect();
        names.sort_unstable();
        let mut expected = TOOL_NAMES.to_vec();
        expected.sort_unstable();
        assert_eq!(names, expected);
        for def in &defs {
            assert!(def["description"].as_str().unwrap().len() > 20);
            assert_eq!(def["inputSchema"]["type"], "object");
        }
    }
}
