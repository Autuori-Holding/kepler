//! The Dexter-1 wire client: a small vision-language-action model as the manipulator.
//!
//! Clean-room implementation of the public protocol (Steelman Labs `dexter` repo and
//! the `SteelmanLabs/Dexter-1-0.8B` model card). The wire is binary MessagePack over
//! WebSocket: a `config` handshake, a `view` that fixes the capture rectangle, a
//! `warmup` frame at exactly that size, then per instruction a session that streams
//! `obs` messages (JPEG frame plus a five-float mouse state) and answers with
//! `actions` rows plus a step status. Coordinates on the wire are normalised `0..1`
//! over the capture rectangle; [`super::manipulator`] works in `0..1000`, so the
//! mapping happens here.
//!
//! The server runs somewhere with a GPU (`dexter-server serve --device cuda:0`, or MLX
//! on Apple silicon at much higher latency). One client at a time may attach. This
//! module owns the socket and the codec; capturing frames and playing rows back on a
//! real screen belong to the capture and executor slices. [`DexterManipulator`] adapts
//! a session to the [`Manipulator`] trait for the day a capture source fills
//! `StepRequest::frame_jpeg`.

use std::time::{Duration, Instant};

use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{header, HeaderValue};
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

use super::manipulator::{Manipulator, ManipulatorStep, ScreenAction, StepRequest, StepStatus};

/// The only protocol version the server speaks.
pub const PROTOCOL_VERSION: i64 = 106;
/// Server messages never exceed this; larger frames are refused before decoding.
pub const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
const RECV_TIMEOUT: Duration = Duration::from_secs(15);

fn err(text: impl Into<String>) -> String {
    text.into()
}

// ---------------------------------------------------------------------------
// Minimal MessagePack codec (maps with string keys, arrays, strings, binary,
// integers, floats, booleans, nil). Enough for this protocol, nothing more.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum Msgpack {
    Nil,
    Bool(bool),
    Int(i64),
    UInt(u64),
    Float(f64),
    Str(String),
    Bin(Vec<u8>),
    Array(Vec<Msgpack>),
    Map(Vec<(String, Msgpack)>),
}

impl Msgpack {
    pub fn get(&self, key: &str) -> Option<&Msgpack> {
        match self {
            Msgpack::Map(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Msgpack::Str(text) => Some(text),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Msgpack::Int(value) => Some(*value),
            Msgpack::UInt(value) => i64::try_from(*value).ok(),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Msgpack::Float(value) => Some(*value),
            Msgpack::Int(value) => Some(*value as f64),
            Msgpack::UInt(value) => Some(*value as f64),
            _ => None,
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        self.encode_into(&mut out);
        out
    }

    fn encode_into(&self, out: &mut Vec<u8>) {
        match self {
            Msgpack::Nil => out.push(0xc0),
            Msgpack::Bool(false) => out.push(0xc2),
            Msgpack::Bool(true) => out.push(0xc3),
            Msgpack::Int(value) => encode_int(*value, out),
            Msgpack::UInt(value) => encode_uint(*value, out),
            Msgpack::Float(value) => {
                out.push(0xcb);
                out.extend_from_slice(&value.to_be_bytes());
            }
            Msgpack::Str(text) => encode_str(text, out),
            Msgpack::Bin(bytes) => {
                encode_bin_len(bytes.len(), out);
                out.extend_from_slice(bytes);
            }
            Msgpack::Array(items) => {
                encode_len(0x90, 0xdc, 0xdd, items.len(), out);
                for item in items {
                    item.encode_into(out);
                }
            }
            Msgpack::Map(entries) => {
                encode_len(0x80, 0xde, 0xdf, entries.len(), out);
                for (key, value) in entries {
                    encode_str(key, out);
                    value.encode_into(out);
                }
            }
        }
    }
}

fn encode_len(fix_base: u8, wide16: u8, wide32: u8, len: usize, out: &mut Vec<u8>) {
    if len < 16 {
        out.push(fix_base | len as u8);
    } else if len <= u16::MAX as usize {
        out.push(wide16);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(wide32);
        out.extend_from_slice(&(len as u32).to_be_bytes());
    }
}

fn encode_str(text: &str, out: &mut Vec<u8>) {
    let bytes = text.as_bytes();
    if bytes.len() < 32 {
        out.push(0xa0 | bytes.len() as u8);
    } else if bytes.len() <= u8::MAX as usize {
        out.push(0xd9);
        out.push(bytes.len() as u8);
    } else if bytes.len() <= u16::MAX as usize {
        out.push(0xda);
        out.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
    } else {
        out.push(0xdb);
        out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    }
    out.extend_from_slice(bytes);
}

fn encode_bin_len(len: usize, out: &mut Vec<u8>) {
    if len <= u8::MAX as usize {
        out.push(0xc4);
        out.push(len as u8);
    } else if len <= u16::MAX as usize {
        out.push(0xc5);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(0xc6);
        out.extend_from_slice(&(len.min(u32::MAX as usize) as u32).to_be_bytes());
    }
}

fn encode_int(value: i64, out: &mut Vec<u8>) {
    if value >= 0 {
        encode_uint(value as u64, out);
    } else if value >= -32 {
        out.push((value as i8) as u8);
    } else if value >= i8::MIN as i64 {
        out.push(0xd0);
        out.extend_from_slice(&(value as i8).to_be_bytes());
    } else if value >= i16::MIN as i64 {
        out.push(0xd1);
        out.extend_from_slice(&(value as i16).to_be_bytes());
    } else if value >= i32::MIN as i64 {
        out.push(0xd2);
        out.extend_from_slice(&(value as i32).to_be_bytes());
    } else {
        out.push(0xd3);
        out.extend_from_slice(&value.to_be_bytes());
    }
}

fn encode_uint(value: u64, out: &mut Vec<u8>) {
    if value < 128 {
        out.push(value as u8);
    } else if value <= u8::MAX as u64 {
        out.push(0xcc);
        out.push(value as u8);
    } else if value <= u16::MAX as u64 {
        out.push(0xcd);
        out.extend_from_slice(&(value as u16).to_be_bytes());
    } else if value <= u32::MAX as u64 {
        out.push(0xce);
        out.extend_from_slice(&(value as u32).to_be_bytes());
    } else {
        out.push(0xcf);
        out.extend_from_slice(&value.to_be_bytes());
    }
}

/// Decodes one MessagePack value. Trailing bytes are an error: every frame on this
/// wire carries exactly one value.
pub fn decode(bytes: &[u8]) -> Result<Msgpack, String> {
    if bytes.len() > MAX_MESSAGE_BYTES {
        return Err(err("dexter message exceeds the size limit"));
    }
    let mut pos = 0usize;
    let value = decode_value(bytes, &mut pos, 0)?;
    if pos != bytes.len() {
        return Err(err("trailing bytes after the dexter message"));
    }
    Ok(value)
}

fn take<'a>(bytes: &'a [u8], pos: &mut usize, count: usize) -> Result<&'a [u8], String> {
    let end = pos
        .checked_add(count)
        .ok_or_else(|| err("dexter message size overflow"))?;
    let slice = bytes
        .get(*pos..end)
        .ok_or_else(|| err("dexter message is truncated"))?;
    *pos = end;
    Ok(slice)
}

fn take_array<const N: usize>(bytes: &[u8], pos: &mut usize) -> Result<[u8; N], String> {
    let slice = take(bytes, pos, N)?;
    let mut out = [0u8; N];
    out.copy_from_slice(slice);
    Ok(out)
}

fn decode_value(bytes: &[u8], pos: &mut usize, depth: usize) -> Result<Msgpack, String> {
    if depth > 32 {
        return Err(err("dexter message nests too deep"));
    }
    let tag = take(bytes, pos, 1)?[0];
    match tag {
        0x00..=0x7f => Ok(Msgpack::UInt(tag as u64)),
        0xe0..=0xff => Ok(Msgpack::Int(tag as i8 as i64)),
        0x80..=0x8f => decode_map(bytes, pos, (tag & 0x0f) as usize, depth),
        0x90..=0x9f => decode_array(bytes, pos, (tag & 0x0f) as usize, depth),
        0xa0..=0xbf => decode_str(bytes, pos, (tag & 0x1f) as usize),
        0xc0 => Ok(Msgpack::Nil),
        0xc2 => Ok(Msgpack::Bool(false)),
        0xc3 => Ok(Msgpack::Bool(true)),
        0xc4 => {
            let len = take(bytes, pos, 1)?[0] as usize;
            Ok(Msgpack::Bin(take(bytes, pos, len)?.to_vec()))
        }
        0xc5 => {
            let len = u16::from_be_bytes(take_array(bytes, pos)?) as usize;
            Ok(Msgpack::Bin(take(bytes, pos, len)?.to_vec()))
        }
        0xc6 => {
            let len = u32::from_be_bytes(take_array(bytes, pos)?) as usize;
            Ok(Msgpack::Bin(take(bytes, pos, len)?.to_vec()))
        }
        0xca => Ok(Msgpack::Float(
            f32::from_be_bytes(take_array(bytes, pos)?) as f64
        )),
        0xcb => Ok(Msgpack::Float(f64::from_be_bytes(take_array(bytes, pos)?))),
        0xcc => Ok(Msgpack::UInt(take(bytes, pos, 1)?[0] as u64)),
        0xcd => Ok(Msgpack::UInt(
            u16::from_be_bytes(take_array(bytes, pos)?) as u64
        )),
        0xce => Ok(Msgpack::UInt(
            u32::from_be_bytes(take_array(bytes, pos)?) as u64
        )),
        0xcf => Ok(Msgpack::UInt(u64::from_be_bytes(take_array(bytes, pos)?))),
        0xd0 => Ok(Msgpack::Int(
            i8::from_be_bytes(take_array(bytes, pos)?) as i64
        )),
        0xd1 => Ok(Msgpack::Int(
            i16::from_be_bytes(take_array(bytes, pos)?) as i64
        )),
        0xd2 => Ok(Msgpack::Int(
            i32::from_be_bytes(take_array(bytes, pos)?) as i64
        )),
        0xd3 => Ok(Msgpack::Int(i64::from_be_bytes(take_array(bytes, pos)?))),
        0xd9 => {
            let len = take(bytes, pos, 1)?[0] as usize;
            decode_str(bytes, pos, len)
        }
        0xda => {
            let len = u16::from_be_bytes(take_array(bytes, pos)?) as usize;
            decode_str(bytes, pos, len)
        }
        0xdb => {
            let len = u32::from_be_bytes(take_array(bytes, pos)?) as usize;
            decode_str(bytes, pos, len)
        }
        0xdc => {
            let len = u16::from_be_bytes(take_array(bytes, pos)?) as usize;
            decode_array(bytes, pos, len, depth)
        }
        0xdd => {
            let len = u32::from_be_bytes(take_array(bytes, pos)?) as usize;
            decode_array(bytes, pos, len, depth)
        }
        0xde => {
            let len = u16::from_be_bytes(take_array(bytes, pos)?) as usize;
            decode_map(bytes, pos, len, depth)
        }
        0xdf => {
            let len = u32::from_be_bytes(take_array(bytes, pos)?) as usize;
            decode_map(bytes, pos, len, depth)
        }
        other => Err(err(format!("unsupported dexter message byte {other:#04x}"))),
    }
}

fn decode_str(bytes: &[u8], pos: &mut usize, len: usize) -> Result<Msgpack, String> {
    let raw = take(bytes, pos, len)?;
    String::from_utf8(raw.to_vec())
        .map(Msgpack::Str)
        .map_err(|_| err("dexter message text is not UTF-8"))
}

fn decode_array(
    bytes: &[u8],
    pos: &mut usize,
    len: usize,
    depth: usize,
) -> Result<Msgpack, String> {
    let mut items = Vec::with_capacity(len.min(1024));
    for _ in 0..len {
        items.push(decode_value(bytes, pos, depth + 1)?);
    }
    Ok(Msgpack::Array(items))
}

fn decode_map(bytes: &[u8], pos: &mut usize, len: usize, depth: usize) -> Result<Msgpack, String> {
    let mut entries = Vec::with_capacity(len.min(1024));
    for _ in 0..len {
        let key = match decode_value(bytes, pos, depth + 1)? {
            Msgpack::Str(text) => text,
            _ => return Err(err("dexter map key is not text")),
        };
        let value = decode_value(bytes, pos, depth + 1)?;
        entries.push((key, value));
    }
    Ok(Msgpack::Map(entries))
}

// ---------------------------------------------------------------------------
// Wire messages
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct DexRect {
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
}

fn rect_value(rect: DexRect) -> Msgpack {
    Msgpack::Map(vec![
        ("x".to_string(), Msgpack::Int(rect.x)),
        ("y".to_string(), Msgpack::Int(rect.y)),
        ("w".to_string(), Msgpack::Int(rect.w)),
        ("h".to_string(), Msgpack::Int(rect.h)),
    ])
}

fn rect_from(value: &Msgpack) -> Result<DexRect, String> {
    let field = |key: &str| {
        value
            .get(key)
            .and_then(Msgpack::as_i64)
            .ok_or_else(|| err(format!("dexter rectangle misses {key}")))
    };
    Ok(DexRect {
        x: field("x")?,
        y: field("y")?,
        w: field("w")?,
        h: field("h")?,
    })
}

fn typed(type_name: &str, fields: Vec<(&str, Msgpack)>) -> Msgpack {
    let mut entries = vec![("type".to_string(), Msgpack::Str(type_name.to_string()))];
    entries.extend(fields.into_iter().map(|(k, v)| (k.to_string(), v)));
    Msgpack::Map(entries)
}

/// The handshake: the client version, platform, and no optional features.
pub fn config_message(platform: &str, package_version: &str) -> Msgpack {
    typed(
        "config",
        vec![
            ("protocol_version", Msgpack::Int(PROTOCOL_VERSION)),
            ("package_version", Msgpack::Str(package_version.to_string())),
            ("platform", Msgpack::Str(platform.to_string())),
            ("features", Msgpack::Array(Vec::new())),
        ],
    )
}

/// The view request. The server reads both rectangles (`display` is the screen being driven,
/// `wanted` the capture the client would like) and refuses the message with "missing field"
/// when `display` is absent; seen on a live server on 2026-12-17.
pub fn view_message(display: DexRect, wanted: DexRect) -> Msgpack {
    typed(
        "view",
        vec![
            ("display", rect_value(display)),
            ("wanted", rect_value(wanted)),
        ],
    )
}

pub fn warmup_message(jpeg: &[u8]) -> Msgpack {
    typed("warmup", vec![("frame", Msgpack::Bin(jpeg.to_vec()))])
}

pub fn session_begin_message(session_id: &str) -> Msgpack {
    typed(
        "session_begin",
        vec![("session_id", Msgpack::Str(session_id.to_string()))],
    )
}

pub fn instruction_message(session_id: &str, text: &str) -> Msgpack {
    typed(
        "instruction",
        vec![
            ("session_id", Msgpack::Str(session_id.to_string())),
            ("text", Msgpack::Str(text.to_string())),
            ("frame_id", Msgpack::UInt(0)),
        ],
    )
}

pub fn obs_message(
    session_id: &str,
    jpeg: &[u8],
    state: [f64; 5],
    frame_id: u64,
    t: f64,
    request: bool,
) -> Msgpack {
    typed(
        "obs",
        vec![
            ("session_id", Msgpack::Str(session_id.to_string())),
            ("frame", Msgpack::Bin(jpeg.to_vec())),
            (
                "state",
                Msgpack::Array(state.into_iter().map(Msgpack::Float).collect()),
            ),
            ("frame_id", Msgpack::UInt(frame_id)),
            ("t", Msgpack::Float(t)),
            ("request", Msgpack::Bool(request)),
        ],
    )
}

pub fn session_end_message(session_id: &str) -> Msgpack {
    typed(
        "session_end",
        vec![("session_id", Msgpack::Str(session_id.to_string()))],
    )
}

/// Rows to one screen action. Buttons above 0.5 count as pressed, scroll at or above
/// 0.5 counts as one notch in its sign direction. Positive scroll reads as down;
/// verify that sign against a live server before trusting long scrolls.
pub fn rows_to_action(rows: &[[f64; 5]]) -> Option<ScreenAction> {
    let first = rows.first()?;
    let to_space = |value: f64| ((value.clamp(0.0, 1.0) * 1000.0).round() as u32).min(1000);
    let (x, y) = (to_space(first[0]), to_space(first[1]));
    let pressed =
        |index: usize, column: usize| rows.get(index).is_some_and(|row| row[column] > 0.5);
    if pressed(0, 3) {
        return Some(ScreenAction::RightClick { x, y });
    }
    if pressed(0, 2) && pressed(2, 2) {
        return Some(ScreenAction::DoubleClick { x, y });
    }
    if pressed(0, 2) {
        return Some(ScreenAction::Click { x, y });
    }
    let scroll = rows.iter().map(|row| row[4]).max_by(|a, b| {
        a.abs()
            .partial_cmp(&b.abs())
            .unwrap_or(std::cmp::Ordering::Equal)
    })?;
    if scroll.abs() >= 0.5 {
        return Some(ScreenAction::Scroll {
            dx: 0,
            dy: if scroll > 0.0 { 600 } else { -600 },
        });
    }
    Some(ScreenAction::Move { x, y })
}

/// Reads an `actions` message into rows and the step status.
pub fn parse_actions(message: &Msgpack) -> Result<(Vec<[f64; 5]>, StepStatus), String> {
    let rows_value = message
        .get("rows")
        .ok_or_else(|| err("dexter actions miss rows"))?;
    let Msgpack::Array(items) = rows_value else {
        return Err(err("dexter action rows are not an array"));
    };
    let mut rows = Vec::with_capacity(items.len());
    for item in items {
        let Msgpack::Array(cells) = item else {
            return Err(err("dexter action row is not an array"));
        };
        if cells.len() < 5 {
            return Err(err("dexter action row has fewer than five cells"));
        }
        let mut row = [0.0f64; 5];
        for (index, cell) in cells.iter().take(5).enumerate() {
            row[index] = cell
                .as_f64()
                .ok_or_else(|| err("dexter action cell is not a number"))?;
        }
        rows.push(row);
    }
    let status = match message.get("step_status").and_then(Msgpack::as_str) {
        Some("complete") => StepStatus::Done,
        Some("impossible") => StepStatus::Impossible,
        Some("none") => StepStatus::InProgress,
        other => return Err(err(format!("dexter step status is {other:?}"))),
    };
    Ok((rows, status))
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// One Dexter conversation: handshake, view, warmup, then instruction sessions.
/// The capture rectangle comes back from `connect`; every JPEG after that must be
/// exactly that size, cropped to it.
pub struct DexterSession {
    stream: WsStream,
    session_id: Option<String>,
    frame_id: u64,
    frames_since_request: u64,
    awaiting: bool,
    started: Instant,
}

impl DexterSession {
    /// Connects, handshakes, and fixes the view. `wanted` is the rectangle the caller
    /// would like; the server answers with the capture rectangle it will serve.
    pub async fn connect(
        url: &str,
        api_key: Option<&str>,
        wanted: DexRect,
    ) -> Result<(Self, DexRect), String> {
        let mut request = url
            .into_client_request()
            .map_err(|error| err(format!("dexter url refused: {error}")))?;
        if let Some(key) = api_key {
            let value = HeaderValue::from_str(&format!("Bearer {key}"))
                .map_err(|_| err("dexter api key is not a valid header value"))?;
            request.headers_mut().insert(header::AUTHORIZATION, value);
        }
        let (stream, _) = tokio_tungstenite::connect_async(request)
            .await
            .map_err(|error| err(format!("dexter server unreachable: {error}")))?;
        let mut session = Self {
            stream,
            session_id: None,
            frame_id: 0,
            frames_since_request: u64::MAX,
            awaiting: false,
            started: Instant::now(),
        };
        session
            .send_value(config_message(
                std::env::consts::OS,
                env!("CARGO_PKG_VERSION"),
            ))
            .await?;
        let server_config = session.recv_value().await?;
        check_server_config(&server_config)?;
        // The screen is taken to be the size the caller wants; a capture source that knows the
        // real display passes it here once one exists.
        session.send_value(view_message(wanted, wanted)).await?;
        let answer = session.recv_value().await?;
        match answer.get("type").and_then(Msgpack::as_str) {
            Some("view_set") => {
                let capture = answer
                    .get("capture")
                    .ok_or_else(|| err("dexter view answer misses the capture rectangle"))?;
                let rect = rect_from(capture)?;
                Ok((session, rect))
            }
            Some("view_refused") => Err(err(format!(
                "dexter server refused the view: {}",
                answer
                    .get("reason")
                    .and_then(Msgpack::as_str)
                    .unwrap_or("no reason given")
            ))),
            other => Err(err(format!("unexpected dexter view answer {other:?}"))),
        }
    }

    /// Warms the model for the capture size with one real frame.
    pub async fn warmup(&mut self, jpeg: &[u8]) -> Result<(), String> {
        if jpeg.is_empty() {
            return Err(err("dexter warmup needs a frame"));
        }
        self.send_value(warmup_message(jpeg)).await?;
        match self
            .recv_value()
            .await?
            .get("type")
            .and_then(Msgpack::as_str)
        {
            Some("warmup_done") => Ok(()),
            other => Err(err(format!("unexpected dexter warmup answer {other:?}"))),
        }
    }

    /// Starts one instruction session on this connection.
    pub async fn begin(&mut self, instruction: &str) -> Result<(), String> {
        let session_id = Uuid::new_v4().simple().to_string();
        self.send_value(session_begin_message(&session_id)).await?;
        match self
            .recv_value()
            .await?
            .get("type")
            .and_then(Msgpack::as_str)
        {
            Some("session_ready") => {}
            other => return Err(err(format!("unexpected dexter session answer {other:?}"))),
        }
        self.send_value(instruction_message(&session_id, instruction))
            .await?;
        self.session_id = Some(session_id);
        self.frame_id = 0;
        self.frames_since_request = u64::MAX;
        self.awaiting = false;
        self.started = Instant::now();
        Ok(())
    }

    /// Sends one observation and waits for the next prediction. Acks and keepalives
    /// are drained. Callers drive the cadence: a fresh frame per call, state as
    /// `[x, y, left, right, scroll]` normalised over the capture rectangle.
    pub async fn next_step(
        &mut self,
        jpeg: &[u8],
        state: [f64; 5],
    ) -> Result<ManipulatorStep, String> {
        let session_id = self
            .session_id
            .clone()
            .ok_or_else(|| err("dexter session has no instruction"))?;
        if jpeg.is_empty() {
            return Err(err("dexter step needs a frame"));
        }
        self.frames_since_request = self.frames_since_request.saturating_add(1);
        let request = !self.awaiting && self.frames_since_request >= 4;
        if request {
            self.awaiting = true;
            self.frames_since_request = 0;
        }
        let frame_id = self.frame_id;
        self.frame_id += 1;
        let t = self.started.elapsed().as_secs_f64();
        self.send_value(obs_message(&session_id, jpeg, state, frame_id, t, request))
            .await?;
        loop {
            let message = self.recv_value().await?;
            match message.get("type").and_then(Msgpack::as_str) {
                Some("obs_ack") | Some("keepalive") => continue,
                Some("actions") => {
                    self.awaiting = false;
                    let (rows, status) = parse_actions(&message)?;
                    return Ok(ManipulatorStep {
                        status,
                        action: rows_to_action(&rows),
                    });
                }
                other => return Err(err(format!("unexpected dexter message {other:?}"))),
            }
        }
    }

    /// Ends the current instruction session, if any.
    pub async fn end(&mut self) -> Result<(), String> {
        let Some(session_id) = self.session_id.take() else {
            return Ok(());
        };
        self.send_value(session_end_message(&session_id)).await?;
        match self
            .recv_value()
            .await?
            .get("type")
            .and_then(Msgpack::as_str)
        {
            Some("session_ended") => Ok(()),
            _ => Ok(()),
        }
    }

    async fn send_value(&mut self, value: Msgpack) -> Result<(), String> {
        self.stream
            .send(Message::Binary(value.encode().into()))
            .await
            .map_err(|error| err(format!("dexter send failed: {error}")))
    }

    async fn recv_value(&mut self) -> Result<Msgpack, String> {
        loop {
            let frame = tokio::time::timeout(RECV_TIMEOUT, self.stream.next())
                .await
                .map_err(|_| err("dexter server did not answer in time"))?
                .ok_or_else(|| err("dexter server closed the connection"))?
                .map_err(|error| err(format!("dexter receive failed: {error}")))?;
            match frame {
                Message::Ping(data) => {
                    self.stream
                        .send(Message::Pong(data))
                        .await
                        .map_err(|error| err(format!("dexter pong failed: {error}")))?;
                }
                Message::Binary(bytes) => return decode(&bytes),
                Message::Text(_) => return Err(err("dexter server sent text, the wire is binary")),
                Message::Close(close) => {
                    let detail = close
                        .map(|frame| format!("{} {}", frame.code, frame.reason))
                        .unwrap_or_else(|| "no reason".to_string());
                    return Err(err(format!("dexter server closed: {detail}")));
                }
                _ => continue,
            }
        }
    }
}

fn check_server_config(message: &Msgpack) -> Result<(), String> {
    if message.get("type").and_then(Msgpack::as_str) != Some("server_config") {
        return Err(err("dexter handshake did not answer server_config"));
    }
    if message.get("protocol_version").and_then(Msgpack::as_i64) != Some(PROTOCOL_VERSION) {
        return Err(err("dexter server speaks another protocol version"));
    }
    let combine = message
        .get("combine")
        .and_then(|value| value.get("name"))
        .and_then(Msgpack::as_str);
    if combine != Some("play_steps") {
        return Err(err("dexter server does not offer play_steps predictions"));
    }
    Ok(())
}

/// The wanted rectangle when the caller does not pick one: a capture size the
/// server grid knows, at the origin.
pub const DEFAULT_WANTED: DexRect = DexRect {
    x: 0,
    y: 0,
    w: 1366,
    h: 768,
};

/// [`Manipulator`] over a Dexter session. Frames arrive through
/// `StepRequest::frame_jpeg`; without bytes the step reports impossible so the loop
/// stops instead of spinning. The mouse state sent to the server is derived from the
/// executed history (last pointer position, last scroll sign), because the capture
/// side that owns the real mouse state is a later slice.
pub struct DexterManipulator {
    url: String,
    api_key: Option<String>,
    session: Option<DexterSession>,
    active_instruction: Option<String>,
}

impl DexterManipulator {
    /// From `KEPLER_DEXTER_URL` and the optional `KEPLER_DEXTER_API_KEY`.
    pub fn from_env() -> Option<Self> {
        let url = std::env::var("KEPLER_DEXTER_URL")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())?;
        Some(Self {
            url,
            api_key: std::env::var("KEPLER_DEXTER_API_KEY")
                .ok()
                .filter(|v| !v.is_empty()),
            session: None,
            active_instruction: None,
        })
    }
}

impl Manipulator for DexterManipulator {
    fn step<'a>(
        &'a mut self,
        request: &'a StepRequest,
    ) -> futures::future::BoxFuture<'a, ManipulatorStep> {
        Box::pin(async move {
            if request.frame_jpeg.is_empty() {
                return ManipulatorStep::impossible();
            }
            if self.session.is_none() {
                match DexterSession::connect(&self.url, self.api_key.as_deref(), DEFAULT_WANTED)
                    .await
                {
                    Ok((session, _capture)) => self.session = Some(session),
                    Err(_) => return ManipulatorStep::impossible(),
                }
            }
            let session = self.session.as_mut().expect("session connected above");
            if self.active_instruction.as_deref() != Some(request.instruction.as_str()) {
                if self.active_instruction.is_some() {
                    let _ = session.end().await;
                }
                if session.warmup(&request.frame_jpeg).await.is_err()
                    || session.begin(&request.instruction).await.is_err()
                {
                    return ManipulatorStep::impossible();
                }
                self.active_instruction = Some(request.instruction.clone());
            }
            let mut state = [0.5f64, 0.5, 0.0, 0.0, 0.0];
            for action in request.history.iter().rev() {
                match action {
                    ScreenAction::Move { x, y }
                    | ScreenAction::Click { x, y }
                    | ScreenAction::DoubleClick { x, y }
                    | ScreenAction::RightClick { x, y } => {
                        state[0] = *x as f64 / 1000.0;
                        state[1] = *y as f64 / 1000.0;
                        break;
                    }
                    _ => {}
                }
            }
            if let Some(ScreenAction::Scroll { dy, .. }) = request.history.last() {
                state[4] = if *dy > 0 {
                    1.0
                } else if *dy < 0 {
                    -1.0
                } else {
                    0.0
                };
            }
            match session.next_step(&request.frame_jpeg, state).await {
                Ok(step) => {
                    if step.status != StepStatus::InProgress {
                        self.active_instruction = None;
                    }
                    step
                }
                Err(_) => ManipulatorStep::impossible(),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_message() -> Msgpack {
        Msgpack::Map(vec![
            ("type".to_string(), Msgpack::Str("obs".to_string())),
            (
                "frame".to_string(),
                Msgpack::Bin(vec![0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
            ),
            (
                "state".to_string(),
                Msgpack::Array(vec![
                    Msgpack::Float(0.25),
                    Msgpack::Float(0.75),
                    Msgpack::Float(0.0),
                    Msgpack::Float(1.0),
                    Msgpack::Float(-0.5),
                ]),
            ),
            ("frame_id".to_string(), Msgpack::UInt(42)),
            ("delta".to_string(), Msgpack::Int(-300)),
            ("request".to_string(), Msgpack::Bool(true)),
        ])
    }

    #[test]
    fn msgpack_round_trip_covers_the_wire_types() {
        let value = sample_message();
        let decoded = decode(&value.encode()).expect("decode");
        assert_eq!(decoded, value);
    }

    #[test]
    fn msgpack_rejects_truncated_and_foreign_bytes() {
        let mut bytes = sample_message().encode();
        bytes.truncate(bytes.len() - 2);
        assert!(decode(&bytes).is_err());
        assert!(decode(&[0xc1]).is_err(), "0xc1 is never valid");
        let mut trailing = sample_message().encode();
        trailing.push(0xc0);
        assert!(decode(&trailing).is_err());
    }

    #[test]
    fn wide_strings_and_bins_round_trip() {
        let long_text = "x".repeat(40);
        let value = Msgpack::Map(vec![
            ("text".to_string(), Msgpack::Str(long_text.clone())),
            ("frame".to_string(), Msgpack::Bin(vec![7u8; 300])),
        ]);
        assert_eq!(decode(&value.encode()).expect("decode"), value);
    }

    #[test]
    fn handshake_messages_carry_the_protocol_shape() {
        let config = config_message("linux", "1.2.3");
        assert_eq!(config.get("type").and_then(Msgpack::as_str), Some("config"));
        assert_eq!(
            config.get("protocol_version").and_then(Msgpack::as_i64),
            Some(PROTOCOL_VERSION)
        );
        assert_eq!(
            config.get("platform").and_then(Msgpack::as_str),
            Some("linux")
        );
        let obs = obs_message("s1", &[1, 2], [0.0, 0.0, 0.0, 0.0, 0.0], 7, 1.5, true);
        assert_eq!(obs.get("frame_id").and_then(Msgpack::as_i64), Some(7));
        assert_eq!(
            obs.get("frame"),
            Some(&Msgpack::Bin(vec![1, 2])),
            "frames travel as binary"
        );
    }

    #[test]
    fn server_config_is_checked_before_any_view() {
        let good = Msgpack::Map(vec![
            (
                "type".to_string(),
                Msgpack::Str("server_config".to_string()),
            ),
            (
                "protocol_version".to_string(),
                Msgpack::Int(PROTOCOL_VERSION),
            ),
            (
                "combine".to_string(),
                Msgpack::Map(vec![(
                    "name".to_string(),
                    Msgpack::Str("play_steps".to_string()),
                )]),
            ),
        ]);
        assert!(check_server_config(&good).is_ok());
        let wrong_combine = Msgpack::Map(vec![
            (
                "type".to_string(),
                Msgpack::Str("server_config".to_string()),
            ),
            (
                "protocol_version".to_string(),
                Msgpack::Int(PROTOCOL_VERSION),
            ),
            (
                "combine".to_string(),
                Msgpack::Map(vec![(
                    "name".to_string(),
                    Msgpack::Str("other".to_string()),
                )]),
            ),
        ]);
        assert!(check_server_config(&wrong_combine).is_err());
    }

    #[test]
    fn actions_parse_rows_and_status() {
        let message = Msgpack::Map(vec![
            ("type".to_string(), Msgpack::Str("actions".to_string())),
            (
                "rows".to_string(),
                Msgpack::Array(vec![Msgpack::Array(vec![
                    Msgpack::Float(0.5),
                    Msgpack::Float(0.25),
                    Msgpack::Float(1.0),
                    Msgpack::Float(0.0),
                    Msgpack::Float(0.0),
                ])]),
            ),
            ("step_status".to_string(), Msgpack::Str("none".to_string())),
        ]);
        let (rows, status) = parse_actions(&message).expect("parse");
        assert_eq!(status, StepStatus::InProgress);
        assert_eq!(
            rows_to_action(&rows),
            Some(ScreenAction::Click { x: 500, y: 250 })
        );
    }

    #[test]
    fn rows_map_to_the_gesture_the_server_expanded() {
        let row = |left: f64, right: f64, scroll: f64| [0.5, 0.5, left, right, scroll];
        assert_eq!(
            rows_to_action(&[
                row(1.0, 0.0, 0.0),
                row(0.0, 0.0, 0.0),
                row(1.0, 0.0, 0.0),
                row(0.0, 0.0, 0.0)
            ]),
            Some(ScreenAction::DoubleClick { x: 500, y: 500 })
        );
        assert_eq!(
            rows_to_action(&[row(0.0, 1.0, 0.0)]),
            Some(ScreenAction::RightClick { x: 500, y: 500 })
        );
        assert_eq!(
            rows_to_action(&[row(0.0, 0.0, 0.9)]),
            Some(ScreenAction::Scroll { dx: 0, dy: 600 })
        );
        assert_eq!(
            rows_to_action(&[row(0.0, 0.0, -0.9)]),
            Some(ScreenAction::Scroll { dx: 0, dy: -600 })
        );
        assert_eq!(
            rows_to_action(&[row(0.0, 0.0, 0.0)]),
            Some(ScreenAction::Move { x: 500, y: 500 })
        );
        assert_eq!(rows_to_action(&[]), None);
    }

    #[test]
    fn the_view_message_carries_both_the_display_and_the_wanted_rectangle() {
        let rect = DexRect {
            x: 0,
            y: 0,
            w: 1366,
            h: 768,
        };
        let message = view_message(rect, rect);
        for key in ["display", "wanted"] {
            let value = message.get(key).unwrap_or_else(|| panic!("{key} missing"));
            assert_eq!(rect_from(value).expect("rect"), rect, "{key}");
        }
    }

    #[tokio::test]
    async fn live_pointer_cycle_runs_when_a_server_is_configured() {
        let Some(url) = std::env::var("KEPLER_DEXTER_LIVE_URL").ok() else {
            return;
        };
        let key = std::env::var("KEPLER_DEXTER_LIVE_KEY").ok();
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/dexter-frame.jpg");
        let jpeg = std::fs::read(&fixture).expect("dexter frame fixture");
        let (mut session, capture) = DexterSession::connect(&url, key.as_deref(), DEFAULT_WANTED)
            .await
            .expect("handshake");
        assert!(capture.w > 0 && capture.h > 0);
        session.warmup(&jpeg).await.expect("warmup at capture size");
        session
            .begin("Click the centre button")
            .await
            .expect("begin instruction");
        let step = session
            .next_step(&jpeg, [0.5, 0.5, 0.0, 0.0, 0.0])
            .await
            .expect("one prediction");
        assert!(matches!(
            step.status,
            StepStatus::InProgress | StepStatus::Done | StepStatus::Impossible
        ));
        if step.status == StepStatus::InProgress {
            assert!(
                step.action.is_some(),
                "a prediction in progress carries an action"
            );
        }
        session.end().await.expect("end session");
    }
}
