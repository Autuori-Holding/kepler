//! Reads JSON-RPC messages, one per line, from stdin and writes the answers to stdout. Logs go to
//! stderr and name the method, path and status only.

use std::sync::Arc;

use kepler_mcp::{Client, Config, Server};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    if std::env::args().any(|a| a == "--help" || a == "-h") {
        println!("{}", include_str!("../README.md"));
        return Ok(());
    }
    let config = Config::from_env()?;
    eprintln!("kepler-mcp: API {} with {:?}", config.base_url, config.auth);
    let server = Arc::new(Server::new(Client::new(config)?)?);
    if std::env::args().any(|a| a == "--list") {
        for tool in server.tools() {
            println!("{}", tool.name);
        }
        return Ok(());
    }

    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(message) = rx.recv().await {
            let mut line = message.to_string();
            line.push('\n');
            if stdout.write_all(line.as_bytes()).await.is_err() || stdout.flush().await.is_err() {
                break;
            }
        }
    });

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(&line) {
            Ok(message) => message,
            Err(_) => {
                let _ = tx.send(json!({"jsonrpc": "2.0", "id": null,
                    "error": {"code": -32700, "message": "parse error"}}));
                continue;
            }
        };
        let server = Arc::clone(&server);
        let tx = tx.clone();
        tokio::spawn(async move {
            if let Some(answer) = server.handle(message).await {
                let _ = tx.send(answer);
            }
        });
    }
    drop(tx);
    let _ = writer.await;
    Ok(())
}
