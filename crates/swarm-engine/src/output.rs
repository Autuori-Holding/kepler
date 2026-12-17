//! Output sink contract and deterministic previews for worker and verify output.
//!
//! The engine keeps the full bounded capture in memory only long enough to hand it to the sink,
//! which in the control plane persists it to `tool_outputs`. Prompts, retries, evidence and events
//! receive a small preview plus the stable handle of the stored output.

use std::fmt;
use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Serialize};

/// What produced an output. Stored as `tool_outputs.kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutputKind {
    Worker,
    Verify,
    Review,
    Other,
}

impl OutputKind {
    pub fn as_str(self) -> &'static str {
        match self {
            OutputKind::Worker => "worker",
            OutputKind::Verify => "verify",
            OutputKind::Review => "review",
            OutputKind::Other => "other",
        }
    }
}

/// One complete bounded output, before any preview truncation.
#[derive(Debug, Clone)]
pub struct OutputRecord {
    pub kind: OutputKind,
    /// The plan task id (for example `greet` or `review-greet`).
    pub task_id: String,
    pub label: String,
    pub content: String,
    /// Bytes observed from the process; may exceed `content.len()` when the hard cap hit.
    pub total_bytes: u64,
    pub truncated: bool,
}

/// A stored output's stable handle and size metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredOutput {
    pub id: String,
    pub bytes: u64,
    pub total_bytes: u64,
    pub truncated: bool,
}

pub type OutputSinkFuture<'a> =
    Pin<Box<dyn Future<Output = Result<StoredOutput, String>> + Send + 'a>>;

/// Receives full outputs from the engine. The control plane writes them to PostgreSQL before the
/// engine builds a preview or a retry feedback prompt.
pub trait OutputSink: fmt::Debug + Send + Sync {
    fn store<'a>(&'a self, record: OutputRecord) -> OutputSinkFuture<'a>;
}

/// The line appended to previews and evidence summaries. It is the only long-output text a prompt
/// or a retry sees.
pub fn output_handle_line(stored: &StoredOutput) -> String {
    if stored.truncated {
        format!(
            "[output {}: {} B; truncated to {} B stored; retrieve/search by id]",
            stored.id, stored.total_bytes, stored.bytes
        )
    } else {
        format!(
            "[output {}: {} B; retrieve/search by id]",
            stored.id, stored.total_bytes
        )
    }
}

/// Deterministic head-and-tail preview of at most `max_chars` characters. A marker states how many
/// characters were omitted, so a reader knows the excerpt is not the whole output.
pub fn bounded_preview(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    if max_chars <= 24 {
        return text.chars().take(max_chars).collect();
    }
    // Leave room for the omission marker (digit count is negligible at the sizes here).
    let reserve = 64.min(max_chars / 4);
    let budget = max_chars - reserve;
    let head_len = budget / 2;
    let tail_len = budget - head_len;
    let omitted = count.saturating_sub(head_len + tail_len);
    let head: String = text.chars().take(head_len).collect();
    let tail: String = text.chars().skip(count - tail_len).collect();
    format!("{head}\n... [{omitted} chars omitted] ...\n{tail}")
}

/// A preview with the stored handle line: the only representation of long output that goes into
/// prompts, retry feedback, evidence summaries and reports.
pub fn output_preview(text: &str, max_chars: usize, stored: &StoredOutput) -> String {
    let preview = bounded_preview(text, max_chars);
    let handle = output_handle_line(stored);
    if preview.is_empty() {
        handle
    } else {
        format!("{preview}\n{handle}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(truncated: bool) -> StoredOutput {
        StoredOutput {
            id: "out_abc123".to_string(),
            bytes: 100,
            total_bytes: 100,
            truncated,
        }
    }

    #[test]
    fn short_output_is_kept_whole_with_its_handle() {
        let text = "hello output";
        let rendered = output_preview(text, 4000, &stored(false));
        assert!(rendered.contains(text));
        assert!(rendered.contains("[output out_abc123: 100 B; retrieve/search by id]"));
    }

    #[test]
    fn long_output_keeps_head_and_tail_and_stays_bounded() {
        let mut text = String::from("HEAD-MARKER");
        text.push_str(&"middle ".repeat(1200));
        text.push_str("TAIL-MARKER");
        let rendered = output_preview(&text, 200, &stored(false));
        let body = rendered.lines().collect::<Vec<_>>();
        assert!(rendered.starts_with("HEAD-MARKER"));
        assert!(rendered.contains("chars omitted"));
        assert!(rendered.contains("TAIL-MARKER"));
        assert!(rendered.contains("[output out_abc123: 100 B; retrieve/search by id]"));
        assert!(
            rendered.chars().count() <= 260,
            "preview plus handle is bounded: {}",
            rendered.chars().count()
        );
        assert!(body.len() > 2);
    }

    #[test]
    fn truncated_handle_line_carries_both_sizes() {
        let line = output_handle_line(&StoredOutput {
            id: "out_x".to_string(),
            bytes: 4096,
            total_bytes: 9000,
            truncated: true,
        });
        assert_eq!(
            line,
            "[output out_x: 9000 B; truncated to 4096 B stored; retrieve/search by id]"
        );
    }

    #[test]
    fn preview_is_deterministic() {
        let text = "a".repeat(500);
        let first = bounded_preview(&text, 100);
        let second = bounded_preview(&text, 100);
        assert_eq!(first, second);
    }
}
