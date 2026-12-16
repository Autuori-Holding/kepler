//! The browser executor: screened actions played by a real Chrome over MCP.
//!
//! The store catalog already seeds `chrome-devtools-mcp` as an MCP server; the probe
//! path spawns it, lists tools, and kills it. An executor cannot work that way, so
//! this module keeps one stdio child alive, handshakes once, and calls tools for the
//! life of the task. Command parsing and the sanitised environment come from the
//! probe module, so the executor spawns exactly what the probe would.
//!
//! Action mapping, against the live tool schemas: `Open` navigates, `Click` and
//! friends resolve through `elementFromPoint` inside `evaluate_script` because the
//! click tool takes snapshot uids rather than coordinates, `Type` uses `type_text`,
//! `Press` uses `press_key`, and `Wait` and `Say` never reach the browser. Frames
//! come from `take_snapshot` text: its hash is the frame identity the loop uses to
//! notice a screen that stopped changing.

use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures::future::BoxFuture;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

use super::manipulator::{Executor, FrameRef, FrameSource, ScreenAction};
use crate::store_core::probes::{build_sanitized_env, parse_safe_stdio_command};

/// The seeded Chrome DevTools MCP command, when nothing configures otherwise.
pub const DEFAULT_COMMAND: &str = "npx -y chrome-devtools-mcp@latest";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

fn err(text: impl Into<String>) -> String {
    text.into()
}

/// A persistent MCP stdio session: spawn once, handshake, then `tools/call`.
struct McpStdioClient {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: i64,
    tools: Vec<String>,
    page_id: Option<i64>,
}

impl McpStdioClient {
    async fn connect(command: &str) -> Result<Self, String> {
        let parsed = parse_safe_stdio_command(command)?;
        let mut envs = build_sanitized_env(None, None);
        // A headful Chrome needs the display session; a headless one ignores these.
        for name in ["DISPLAY", "XDG_RUNTIME_DIR", "WAYLAND_DISPLAY"] {
            if let Ok(value) = std::env::var(name) {
                if !value.is_empty() {
                    envs.push((name.to_string(), value));
                }
            }
        }
        let mut child = Command::new(&parsed.executable)
            .args(&parsed.args)
            .env_clear()
            .envs(
                envs.iter()
                    .map(|(key, value)| (key.as_str(), value.as_str())),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| err(format!("browser MCP spawn failed: {error}")))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| err("browser MCP stdin missing"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| err("browser MCP stdout missing"))?;
        if let Some(mut stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut buffer = [0u8; 1024];
                loop {
                    match stderr.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
            });
        }
        let mut client = Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
            tools: Vec::new(),
            page_id: None,
        };
        client
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": { "name": "kepler-browser-executor", "version": "1.0.0" },
                }),
                Duration::from_secs(90),
            )
            .await?;
        client.notify("notifications/initialized").await?;
        let listed = client
            .request("tools/list", json!({}), REQUEST_TIMEOUT)
            .await?;
        client.tools = listed
            .get("result")
            .and_then(|result| result.get("tools"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.get("name").and_then(Value::as_str))
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        // The page tools demand a numeric pageId. Resolve the selected page now so
        // every later call carries it; open a blank one if the browser has none.
        let pages = client.call_tool("list_pages", json!({})).await?;
        client.page_id = parse_selected_page_id(&pages);
        if client.page_id.is_none() {
            let created = client
                .call_tool("new_page", json!({"url": "about:blank"}))
                .await?;
            client.page_id = parse_selected_page_id(&created);
        }
        Ok(client)
    }

    async fn notify(&mut self, method: &str) -> Result<(), String> {
        let line = format!(
            "{}\n",
            json!({"jsonrpc": "2.0", "method": method, "params": {}})
        );
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|error| err(format!("browser MCP write failed: {error}")))?;
        let _ = self.stdin.flush().await;
        Ok(())
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        if let Ok(Some(_)) = self.child.try_wait() {
            return Err(err("browser MCP process exited"));
        }
        let id = self.next_id;
        self.next_id += 1;
        let line = format!(
            "{}\n",
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
        );
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|error| err(format!("browser MCP write failed: {error}")))?;
        let _ = self.stdin.flush().await;
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(err(format!("browser MCP {method} timed out")));
            }
            let mut line = String::new();
            match tokio::time::timeout(remaining, self.stdout.read_line(&mut line)).await {
                Ok(Ok(0)) => return Err(err("browser MCP closed its output")),
                Ok(Ok(_)) => {
                    let Ok(value) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if value.get("id").and_then(Value::as_i64) == Some(id) {
                        return Ok(value);
                    }
                }
                Ok(Err(error)) => return Err(err(format!("browser MCP read failed: {error}"))),
                Err(_) => return Err(err(format!("browser MCP {method} timed out"))),
            }
        }
    }

    async fn call_tool(&mut self, name: &str, arguments: Value) -> Result<String, String> {
        if !self.tools.is_empty() && !self.tools.iter().any(|tool| tool == name) {
            return Err(err(format!("browser MCP lacks the {name} tool")));
        }
        let mut arguments = arguments;
        if let Some(page_id) = self.page_id {
            if !matches!(name, "list_pages" | "new_page") {
                if let Some(object) = arguments.as_object_mut() {
                    object.entry("pageId").or_insert(json!(page_id));
                }
            }
        }
        let response = self
            .request(
                "tools/call",
                json!({"name": name, "arguments": arguments}),
                REQUEST_TIMEOUT,
            )
            .await?;
        if let Some(error) = response.get("error") {
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("browser MCP tool call failed");
            return Err(err(message.to_string()));
        }
        let result = response
            .get("result")
            .ok_or_else(|| err("browser MCP tool call answered without a result"))?;
        let mut text = String::new();
        if let Some(blocks) = result.get("content").and_then(Value::as_array) {
            for block in blocks {
                if let Some(chunk) = block.get("text").and_then(Value::as_str) {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(chunk);
                }
            }
        }
        if result.get("isError").and_then(Value::as_bool) == Some(true) {
            return Err(err(if text.is_empty() {
                format!("browser {name} failed")
            } else {
                text
            }));
        }
        Ok(text)
    }
}

/// Reads the page id from a `list_pages` answer: numbered lines, the selected one
/// marked. Falls back to the first numbered line when nothing is marked.
pub fn parse_selected_page_id(text: &str) -> Option<i64> {
    let numbered = |line: &str| -> Option<i64> {
        let (head, _) = line.trim().split_once(':')?;
        head.trim().parse::<i64>().ok()
    };
    let mut first = None;
    for line in text.lines() {
        let Some(id) = numbered(line) else {
            continue;
        };
        if first.is_none() {
            first = Some(id);
        }
        if line.contains("[selected]") {
            return Some(id);
        }
    }
    first
}

fn point_js(x: u32, y: u32) -> String {
    format!(
        "Math.round({}/1000*window.innerWidth), Math.round({}/1000*window.innerHeight)",
        x.min(1000),
        y.min(1000)
    )
}

fn click_js(x: u32, y: u32) -> String {
    format!(
        "() => {{ const el = document.elementFromPoint({}); if (!el) return 'miss'; el.click(); return 'clicked'; }}",
        point_js(x, y)
    )
}

fn double_click_js(x: u32, y: u32) -> String {
    format!(
        "() => {{ const el = document.elementFromPoint({}); if (!el) return 'miss'; el.click(); el.click(); el.dispatchEvent(new MouseEvent('dblclick', {{bubbles: true}})); return 'clicked'; }}",
        point_js(x, y)
    )
}

fn right_click_js(x: u32, y: u32) -> String {
    format!(
        "() => {{ const el = document.elementFromPoint({}); if (!el) return 'miss'; el.dispatchEvent(new MouseEvent('contextmenu', {{bubbles: true, cancelable: true}})); return 'clicked'; }}",
        point_js(x, y)
    )
}

fn move_js(x: u32, y: u32) -> String {
    format!(
        "() => {{ const el = document.elementFromPoint({}); if (el) el.dispatchEvent(new MouseEvent('mousemove', {{bubbles: true}})); return 'moved'; }}",
        point_js(x, y)
    )
}

fn drag_js(from: (u32, u32), to: (u32, u32)) -> String {
    format!(
        "() => {{ const x1 = {}, y1 = {}; const x2 = {}, y2 = {}; const el = document.elementFromPoint(x1, y1); if (!el) return 'miss'; for (const [type, x, y] of [['mousedown', x1, y1], ['mousemove', x2, y2], ['mouseup', x2, y2]]) {{ (document.elementFromPoint(x, y) || el).dispatchEvent(new MouseEvent(type, {{bubbles: true, cancelable: true, clientX: x, clientY: y}})); }} return 'dragged'; }}",
        point_js(from.0, from.1).split_once(',').map(|(a, _)| a.trim()).unwrap_or("0"),
        point_js(from.0, from.1).split_once(',').map(|(_, b)| b.trim()).unwrap_or("0"),
        point_js(to.0, to.1).split_once(',').map(|(a, _)| a.trim()).unwrap_or("0"),
        point_js(to.0, to.1).split_once(',').map(|(_, b)| b.trim()).unwrap_or("0"),
    )
}

fn scroll_js(dx: i32, dy: i32) -> String {
    format!("() => {{ window.scrollBy({dx}, {dy}); return 'scrolled'; }}")
}

/// Turns an `Open` target into a navigable URL. Bare domains gain `https://`,
/// loopback gains `http://`, anything without a host shape is refused rather than
/// guessed at.
pub fn normalize_open_target(target: &str) -> Result<String, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return Err(err(format!("cannot open {target:?} in a browser")));
    }
    if trimmed.contains("://") {
        return Ok(trimmed.to_string());
    }
    let host = trimmed.split('/').next().unwrap_or(trimmed);
    if host.starts_with("localhost") || host.starts_with("127.") || host.starts_with("[::1]") {
        return Ok(format!("http://{trimmed}"));
    }
    if host.contains('.') {
        return Ok(format!("https://{trimmed}"));
    }
    Err(err(format!("cannot open {target:?} in a browser")))
}

/// Maps the grammar key spelling (`ctrl+tab`) to the key syntax the browser tool
/// expects (`Control+Tab`).
pub fn press_key_name(keys: &str) -> String {
    keys.split('+')
        .map(|token| {
            let lower = token.trim().to_lowercase();
            match lower.as_str() {
                "ctrl" | "control" => "Control".to_string(),
                "alt" => "Alt".to_string(),
                "shift" => "Shift".to_string(),
                "meta" | "cmd" | "command" | "win" => "Meta".to_string(),
                "tab" => "Tab".to_string(),
                "enter" | "return" => "Enter".to_string(),
                "esc" | "escape" => "Escape".to_string(),
                "space" => "Space".to_string(),
                "backspace" => "Backspace".to_string(),
                "delete" | "del" => "Delete".to_string(),
                "up" => "ArrowUp".to_string(),
                "down" => "ArrowDown".to_string(),
                "left" => "ArrowLeft".to_string(),
                "right" => "ArrowRight".to_string(),
                "plus" => "+".to_string(),
                "minus" => "-".to_string(),
                _ => {
                    if lower.chars().count() == 1 {
                        lower
                    } else {
                        let mut chars = lower.chars();
                        match chars.next() {
                            Some(first) => {
                                first.to_uppercase().collect::<String>() + chars.as_str()
                            }
                            None => String::new(),
                        }
                    }
                }
            }
        })
        .collect::<Vec<String>>()
        .join("+")
}

fn truncate(text: &str, limit: usize) -> String {
    let mut out: String = text.chars().take(limit).collect();
    if text.chars().count() > limit {
        out.push('…');
    }
    out
}

async fn eval_expect(
    client: &mut McpStdioClient,
    function_js: &str,
    expected: &str,
) -> Result<(), String> {
    let text = client
        .call_tool("evaluate_script", json!({"function": function_js}))
        .await?;
    if text.contains(expected) {
        Ok(())
    } else {
        Err(err(format!(
            "browser script did not answer {expected}: {}",
            truncate(&text, 200)
        )))
    }
}

async fn perform_with(client: &mut McpStdioClient, action: &ScreenAction) -> Result<(), String> {
    match action {
        ScreenAction::Open { target } => {
            let url = normalize_open_target(target)?;
            client
                .call_tool("navigate_page", json!({"type": "url", "url": url}))
                .await?;
            Ok(())
        }
        ScreenAction::Click { x, y } => eval_expect(client, &click_js(*x, *y), "clicked").await,
        ScreenAction::DoubleClick { x, y } => {
            eval_expect(client, &double_click_js(*x, *y), "clicked").await
        }
        ScreenAction::RightClick { x, y } => {
            eval_expect(client, &right_click_js(*x, *y), "clicked").await
        }
        ScreenAction::Move { x, y } => eval_expect(client, &move_js(*x, *y), "moved").await,
        ScreenAction::Drag { from, to } => {
            eval_expect(client, &drag_js(*from, *to), "dragged").await
        }
        ScreenAction::Scroll { dx, dy } => {
            eval_expect(client, &scroll_js(*dx, *dy), "scrolled").await
        }
        ScreenAction::Type { text } => {
            client.call_tool("type_text", json!({"text": text})).await?;
            Ok(())
        }
        ScreenAction::Press { keys } => {
            client
                .call_tool("press_key", json!({"key": press_key_name(keys)}))
                .await?;
            Ok(())
        }
        ScreenAction::Wait { .. } | ScreenAction::Say { .. } => Ok(()),
    }
}

/// [`Executor`] over one persistent Chrome MCP session. The child starts lazily on
/// the first browser-bound action and lives in this struct afterwards.
pub struct BrowserExecutor {
    command: String,
    client: Arc<Mutex<Option<McpStdioClient>>>,
}

impl BrowserExecutor {
    pub fn new(command: impl Into<String>) -> Self {
        Self {
            command: command.into(),
            client: Arc::new(Mutex::new(None)),
        }
    }

    /// From `KEPLER_BROWSER_MCP_COMMAND`, defaulting to the seeded catalog command.
    pub fn from_env() -> Self {
        let command = std::env::var("KEPLER_BROWSER_MCP_COMMAND")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| DEFAULT_COMMAND.to_string());
        Self::new(command)
    }

    async fn locked_client(
        &self,
    ) -> Result<tokio::sync::MutexGuard<'_, Option<McpStdioClient>>, String> {
        let mut guard = self.client.lock().await;
        if guard.is_none() {
            *guard = Some(McpStdioClient::connect(&self.command).await?);
        }
        Ok(guard)
    }
}

impl Executor for BrowserExecutor {
    fn perform<'a>(&'a self, action: &'a ScreenAction) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            match action {
                ScreenAction::Wait { ms } => {
                    tokio::time::sleep(Duration::from_millis(*ms)).await;
                    return Ok(());
                }
                ScreenAction::Say { .. } => return Ok(()),
                _ => {}
            }
            let mut guard = self.locked_client().await?;
            let client = guard
                .as_mut()
                .ok_or_else(|| err("browser client missing after connect"))?;
            perform_with(client, action).await
        })
    }
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// [`FrameSource`] over the same Chrome session as a [`BrowserExecutor`]: each frame
/// is one accessibility snapshot, identified by a deterministic hash of its text.
pub struct BrowserFrameSource {
    executor: BrowserExecutor,
}

impl BrowserFrameSource {
    pub fn new(command: impl Into<String>) -> Self {
        Self {
            executor: BrowserExecutor::new(command),
        }
    }

    pub fn from_env() -> Self {
        Self {
            executor: BrowserExecutor::from_env(),
        }
    }

    pub fn executor(&self) -> &BrowserExecutor {
        &self.executor
    }
}

impl FrameSource for BrowserFrameSource {
    fn next_frame(&mut self) -> BoxFuture<'_, Option<FrameRef>> {
        Box::pin(async move {
            let mut guard = self.executor.locked_client().await.ok()?;
            let client = guard.as_mut()?;
            let text = client.call_tool("take_snapshot", json!({})).await.ok()?;
            let captured_at_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|elapsed| elapsed.as_millis() as i64)
                .unwrap_or(0);
            Some(FrameRef {
                id: format!("{:016x}", fnv1a(text.as_bytes())),
                captured_at_ms,
                jpeg: Vec::new(),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn press_keys_translate_to_browser_syntax() {
        assert_eq!(press_key_name("ctrl+tab"), "Control+Tab");
        assert_eq!(press_key_name("ctrl+t"), "Control+t");
        assert_eq!(press_key_name("shift+tab"), "Shift+Tab");
        assert_eq!(press_key_name("enter"), "Enter");
        assert_eq!(press_key_name("ctrl+plus"), "Control++");
        assert_eq!(press_key_name("esc"), "Escape");
        assert_eq!(press_key_name("alt+f4"), "Alt+F4");
    }

    #[test]
    fn open_targets_gain_the_right_scheme() {
        assert_eq!(
            normalize_open_target("example.com/docs").expect("domain"),
            "https://example.com/docs"
        );
        assert_eq!(
            normalize_open_target("http://localhost:3000/app").expect("loopback"),
            "http://localhost:3000/app"
        );
        assert_eq!(
            normalize_open_target("localhost:3000").expect("loopback bare"),
            "http://localhost:3000"
        );
        assert_eq!(
            normalize_open_target("https://x.dev/y").expect("full url"),
            "https://x.dev/y"
        );
        assert!(
            normalize_open_target("Safari").is_err(),
            "apps are not urls"
        );
        assert!(normalize_open_target("").is_err());
    }

    #[test]
    fn coordinate_scripts_answer_with_their_markers() {
        assert!(click_js(500, 300).contains("elementFromPoint"));
        assert!(click_js(500, 300).contains("500/1000*window.innerWidth"));
        assert!(double_click_js(1, 2).contains("dblclick"));
        assert!(right_click_js(1, 2).contains("contextmenu"));
        assert!(scroll_js(0, 600).contains("window.scrollBy(0, 600)"));
        assert!(drag_js((100, 100), (900, 900)).contains("'dragged'"));
        assert!(
            click_js(5000, 0).contains("1000/1000*window.innerWidth"),
            "coordinates clamp"
        );
    }

    #[test]
    fn selected_page_id_comes_from_the_pages_answer() {
        let pages = "## Pages\n1: about:blank [selected]";
        assert_eq!(parse_selected_page_id(pages), Some(1));
        let many = "## Pages\n1: about:blank\n2: Example Domain (https://example.com/) [selected]";
        assert_eq!(parse_selected_page_id(many), Some(2));
        assert_eq!(
            parse_selected_page_id("## Pages\n3: https://x.dev"),
            Some(3),
            "unmarked answers fall back to the first page"
        );
        assert_eq!(parse_selected_page_id("## Pages\n"), None);
        assert_eq!(parse_selected_page_id(""), None);
    }

    #[test]
    fn frame_hashes_are_stable_and_content_bound() {
        assert_eq!(fnv1a(b"same page"), fnv1a(b"same page"));
        assert_ne!(fnv1a(b"same page"), fnv1a(b"other page"));
        assert_eq!(fnv1a(b""), 0xcbf2_9ce4_8422_2325);
    }

    #[tokio::test]
    async fn live_browser_executor_runs_when_configured() {
        if std::env::var("KEPLER_BROWSER_EXECUTOR_LIVE")
            .ok()
            .as_deref()
            != Some("1")
        {
            return;
        }
        let executor = BrowserExecutor::from_env();
        executor
            .perform(&ScreenAction::Open {
                target: "example.com".to_string(),
            })
            .await
            .expect("navigate");
        executor
            .perform(&ScreenAction::Scroll { dx: 0, dy: 600 })
            .await
            .expect("scroll");
    }
}
