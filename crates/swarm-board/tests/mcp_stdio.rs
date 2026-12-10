//! The binary, spoken to over stdio the way a client would.
//!
//! This is the test that would have caught a server that only works through its own handler: it
//! starts the real process, sends real lines, and reads real lines back.

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

use serde_json::{json, Value};

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("kepler-mcp-bin-{}-{tag}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn a_real_client_initializes_lists_and_calls_over_stdio() {
    let dir = temp_dir("session");
    let mut child = Command::new(env!("CARGO_BIN_EXE_kepler-swarm-board"))
        .arg("--dir")
        .arg(&dir)
        .arg("--agent")
        .arg("parser")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start the MCP server");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    fn ask<R: BufRead>(stdin: &mut impl Write, stdout: &mut R, request: Value) -> Value {
        writeln!(stdin, "{request}").unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap_or_else(|error| panic!("bad response {line:?}: {error}"))
    }

    let initialized = ask(
        &mut stdin,
        &mut stdout,
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}),
    );
    assert_eq!(
        initialized["result"]["serverInfo"]["name"],
        "kepler-swarm-board"
    );

    let listed = ask(
        &mut stdin,
        &mut stdout,
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
    );
    let names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["post_message", "read_board", "swarm_wait", "swarm"]);

    let posted = ask(
        &mut stdin,
        &mut stdout,
        json!({"jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"post_message","arguments":{"text":"@parser the lexer is yours"}}}),
    );
    let body: Value =
        serde_json::from_str(posted["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(body["seq"], 1);
    assert_eq!(body["mentions"], json!(["parser"]));

    let status = ask(
        &mut stdin,
        &mut stdout,
        json!({"jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"swarm","arguments":{"action":"status"}}}),
    );
    let body: Value =
        serde_json::from_str(status["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(body["head"], 1);

    drop(stdin);
    let exit = child.wait().unwrap();
    assert!(exit.success(), "the server exits cleanly when stdin closes");

    let roster: Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("members.json")).unwrap()).unwrap();
    assert_eq!(roster["members"]["parser"]["last_read_seq"], 1);
    assert_eq!(
        std::fs::read_to_string(dir.join("board.jsonl"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    let _ = std::fs::remove_dir_all(&dir);
}
