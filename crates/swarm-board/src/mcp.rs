//! The board as an MCP server over stdio.
//!
//! MCP's stdio transport is one JSON-RPC object per line: a request has an `id` and gets a
//! response, a notification has no `id` and gets nothing. The surface is the minimum a client
//! needs to discover the tools and call them: `initialize`, `tools/list`, `tools/call`, `ping`.
//!
//! Nothing here binds a port or holds a socket: the process is started by whoever wants the tools,
//! its stdin and stdout are the transport, and it exits when stdin closes.

use std::io::{BufRead, Write};

use serde_json::{json, Value};

use crate::tools::{self, ToolError};
use crate::Hub;

/// The MCP revision this server answers with. A client that asks for another revision still gets
/// `tools`, which every revision since `2024-11-05` has carried.
pub const PROTOCOL_VERSION: &str = "2025-06-18";

/// The server name a client sees.
pub const SERVER_NAME: &str = "kepler-swarm-board";

/// The response to one JSON-RPC object, or `None` when the object was a notification.
pub fn handle(hub: &Hub, agent: &str, request: &Value) -> Option<Value> {
    // A notification has no `id`: `notifications/initialized` and `notifications/cancelled` need no
    // reply, so the `?` here is the whole rule.
    let id = request.get("id").cloned()?;
    let method = request.get("method").and_then(Value::as_str)?;
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));

    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": {
                "name": SERVER_NAME,
                "version": env!("CARGO_PKG_VERSION"),
                "instructions": format!(
                    "You are {agent} on a swarm board. post_message hands work to a member by naming it with @name; read_board and swarm_wait read what has been said; swarm status says who is waiting and who is working."
                ),
            },
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools::definitions() })),
        "tools/call" => Ok(call_tool(hub, agent, &params)),
        other => Err((-32601, format!("method not found: {other}"))),
    };

    Some(match result {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err((code, message)) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message }
        }),
    })
}

fn call_tool(hub: &Hub, agent: &str, params: &Value) -> Value {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let arguments = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    match tools::call(hub, agent, name, &arguments) {
        Ok(result) => json!({
            "content": [{ "type": "text", "text": result.to_string() }],
            "isError": false,
        }),
        Err(error) => json!({
            "content": [{ "type": "text", "text": tool_error_text(&error) }],
            "isError": true,
        }),
    }
}

fn tool_error_text(error: &ToolError) -> String {
    match error {
        ToolError::UnknownTool(name) => format!(
            "Unknown tool: {name}. Use one of {}.",
            tools::TOOL_NAMES.join(", ")
        ),
        ToolError::BadArgs { tool, reason } => format!("{tool}: {reason}"),
        ToolError::Denied(reason) => format!("Not allowed: {reason}"),
        ToolError::Board(error) => format!("Board error: {error}"),
    }
}

/// Serves requests until the reader ends. A line that is not JSON gets a `-32700` error and the
/// loop continues: one bad line does not take the board down.
pub fn serve<R: BufRead, W: Write>(
    hub: &Hub,
    agent: &str,
    mut input: R,
    mut output: W,
) -> std::io::Result<()> {
    // A caller that the roster does not know yet is a worker: the engine registers the coordinator
    // (and every worker) before it starts a server, so this only fills a gap for a hand-run process.
    if !hub.members().members.contains_key(agent) {
        hub.ensure_member(agent, crate::roster::Role::Worker, "mentions");
    }
    let mut line = String::new();
    loop {
        line.clear();
        let read = input.read_line(&mut line)?;
        if read == 0 {
            return Ok(());
        }
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(&line) {
            Ok(request) => {
                if let Some(response) = handle(hub, agent, &request) {
                    writeln!(output, "{response}")?;
                    output.flush()?;
                }
            }
            Err(error) => {
                let response = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("parse error: {error}") }
                });
                writeln!(output, "{response}")?;
                output.flush()?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::roster::Role;
    use std::io::Cursor;

    fn hub(tag: &str) -> (Hub, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("kepler-mcp-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let hub = Hub::open(&dir).unwrap();
        hub.ensure_member("coordinator", Role::Coordinator, "working");
        hub.ensure_member("parser", Role::Worker, "mentions");
        (hub, dir)
    }

    #[test]
    fn initialize_names_the_server_and_the_agent() {
        let (hub, dir) = hub("init");
        let response = handle(
            &hub,
            "parser",
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":PROTOCOL_VERSION}}),
        )
        .unwrap();
        assert_eq!(response["id"], 1);
        assert_eq!(response["result"]["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(response["result"]["serverInfo"]["name"], SERVER_NAME);
        assert!(response["result"]["serverInfo"]["instructions"]
            .as_str()
            .unwrap()
            .contains("parser"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn tools_list_has_the_four_and_a_call_returns_json_as_text() {
        let (hub, dir) = hub("call");
        let listed = handle(
            &hub,
            "parser",
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        )
        .unwrap();
        let names: Vec<&str> = listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names.len(), 4);
        assert!(names.contains(&"post_message"));

        let called = handle(
            &hub,
            "coordinator",
            &json!({"jsonrpc":"2.0","id":3,"method":"tools/call",
                "params":{"name":"post_message","arguments":{"text":"@parser go"}}}),
        )
        .unwrap();
        assert_eq!(called["result"]["isError"], false);
        let text = called["result"]["content"][0]["text"].as_str().unwrap();
        let body: Value = serde_json::from_str(text).unwrap();
        assert_eq!(body["seq"], 1);

        let read = handle(
            &hub,
            "parser",
            &json!({"jsonrpc":"2.0","id":4,"method":"tools/call",
                "params":{"name":"read_board","arguments":{"since":0}}}),
        )
        .unwrap();
        let body: Value =
            serde_json::from_str(read["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(body["messages"][0]["text"], "@parser go");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_bad_tool_is_an_error_result_not_a_broken_connection() {
        let (hub, dir) = hub("bad");
        let response = handle(
            &hub,
            "parser",
            &json!({"jsonrpc":"2.0","id":5,"method":"tools/call",
                "params":{"name":"nope","arguments":{}}}),
        )
        .unwrap();
        assert_eq!(response["result"]["isError"], true);
        assert!(response["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("Unknown tool"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn notifications_get_no_answer_and_unknown_methods_get_32601() {
        let (hub, dir) = hub("notify");
        assert!(handle(
            &hub,
            "parser",
            &json!({"jsonrpc":"2.0","method":"notifications/initialized"})
        )
        .is_none());
        let response = handle(
            &hub,
            "parser",
            &json!({"jsonrpc":"2.0","id":6,"method":"nope"}),
        )
        .unwrap();
        assert_eq!(response["error"]["code"], -32601);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn serve_answers_each_line_and_survives_a_broken_one() {
        let (hub, dir) = hub("serve");
        let input = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n",
            "not json\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n"
        );
        let mut output = Vec::new();
        serve(&hub, "parser", Cursor::new(input), &mut output).unwrap();
        let text = String::from_utf8(output).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(
            serde_json::from_str::<Value>(lines[0]).unwrap()["result"],
            json!({})
        );
        assert_eq!(
            serde_json::from_str::<Value>(lines[1]).unwrap()["error"]["code"],
            -32700
        );
        assert_eq!(
            serde_json::from_str::<Value>(lines[2]).unwrap()["result"]["tools"]
                .as_array()
                .unwrap()
                .len(),
            4
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
