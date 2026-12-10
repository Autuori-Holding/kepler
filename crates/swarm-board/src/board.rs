//! The append-only feed, on disk as `board.jsonl`.
//!
//! One JSON object per line, in order, forever: a post outlives the turn that wrote it and a member
//! that loses its place reads `since: 0` again. The file is the board; there is no database to
//! drift from it, and a reader that only appends can never rewrite what was said.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::mentions::mentions_of;

/// Something that went wrong opening or appending to a board.
#[derive(Debug, thiserror::Error)]
pub enum BoardError {
    #[error("board file {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("board file {path}, line {line}: {source}")]
    Corrupt {
        path: PathBuf,
        line: usize,
        #[source]
        source: serde_json::Error,
    },
}

/// A channel operation, written by the board itself when a channel is created, joined or archived.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Control {
    pub op: String,
    #[serde(default)]
    pub channel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev: Option<Value>,
}

/// One line of the board.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub seq: u64,
    pub agent: String,
    #[serde(default)]
    pub text: String,
    /// The language server's local time, `YYYY-MM-DD HH:MM:SS`, kept as written.
    #[serde(default)]
    pub time: String,
    /// `brief` for a worker's first brief; absent for ordinary posts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Absent or `main` for the main channel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control: Option<Control>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Message {
    /// A channel change is a board event, not something a member said.
    pub fn is_control(&self) -> bool {
        self.control.is_some()
    }

    pub fn channel(&self) -> &str {
        self.channel.as_deref().unwrap_or(crate::channels::MAIN)
    }
}

/// A post before it gets its sequence number.
#[derive(Debug, Clone, Default)]
pub struct Draft {
    pub agent: String,
    pub text: String,
    pub time: String,
    pub kind: Option<String>,
    pub request_id: Option<String>,
    pub channel: Option<String>,
    pub control: Option<Control>,
}

impl Draft {
    pub fn post(agent: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            agent: agent.into(),
            text: text.into(),
            ..Self::default()
        }
    }

    pub fn at(mut self, time: impl Into<String>) -> Self {
        self.time = time.into();
        self
    }

    pub fn in_channel(mut self, channel: impl Into<String>) -> Self {
        self.channel = Some(channel.into());
        self
    }
}

/// A line of the mention graph: who called whom, how many times.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Edge {
    pub from: String,
    pub to: String,
    pub count: u32,
    /// Named directly at least once.
    pub direct: bool,
    /// Reached at least once through `@all`.
    pub via_all: bool,
}

/// The board of one swarm.
#[derive(Debug, Clone)]
pub struct Board {
    dir: PathBuf,
    messages: Vec<Message>,
    next_seq: u64,
}

impl Board {
    /// Reads `<dir>/board.jsonl`, or an empty board when the file does not exist yet. A final line
    /// that does not parse and has no newline is a write cut short by a crash, and is ignored.
    pub fn open(dir: impl Into<PathBuf>) -> Result<Self, BoardError> {
        let dir = dir.into();
        let path = dir.join("board.jsonl");
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self {
                    dir,
                    messages: Vec::new(),
                    next_seq: 1,
                })
            }
            Err(source) => return Err(BoardError::Io { path, source }),
        };
        let mut messages = Vec::new();
        let complete = text.ends_with('\n');
        let lines: Vec<&str> = text.lines().collect();
        for (index, line) in lines.iter().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Message>(line) {
                Ok(message) => messages.push(message),
                Err(_) if index + 1 == lines.len() && !complete => break,
                Err(source) => {
                    return Err(BoardError::Corrupt {
                        path,
                        line: index + 1,
                        source,
                    })
                }
            }
        }
        let next_seq = messages.iter().map(|m| m.seq).max().unwrap_or(0) + 1;
        Ok(Self {
            dir,
            messages,
            next_seq,
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The highest sequence number on the board; 0 when nothing has been posted.
    pub fn head(&self) -> u64 {
        self.messages.last().map(|m| m.seq).unwrap_or(0)
    }

    pub fn messages(&self) -> &[Message] {
        &self.messages
    }

    pub fn posts(&self) -> impl Iterator<Item = &Message> {
        self.messages.iter().filter(|m| !m.is_control())
    }

    /// Posts after `seq`, which is what a member that has read up to `seq` has not seen.
    pub fn since(&self, seq: u64) -> &[Message] {
        let first = self.messages.partition_point(|m| m.seq <= seq);
        &self.messages[first..]
    }

    /// Appends a post, gives it the next sequence number and returns it.
    pub fn append(&mut self, draft: Draft) -> Result<u64, BoardError> {
        let seq = self.next_seq;
        let message = Message {
            seq,
            agent: draft.agent,
            text: draft.text,
            time: draft.time,
            kind: draft.kind,
            request_id: draft.request_id,
            channel: draft.channel,
            control: draft.control,
            extra: BTreeMap::new(),
        };
        let path = self.dir.join("board.jsonl");
        let mut line = serde_json::to_string(&message).expect("a message serializes");
        line.push('\n');
        fs::create_dir_all(&self.dir).map_err(|source| BoardError::Io {
            path: self.dir.clone(),
            source,
        })?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|source| BoardError::Io {
                path: path.clone(),
                source,
            })?;
        file.write_all(line.as_bytes())
            .and_then(|_| file.flush())
            .map_err(|source| BoardError::Io {
                path: path.clone(),
                source,
            })?;
        self.messages.push(message);
        self.next_seq += 1;
        Ok(seq)
    }

    /// The mention graph over the given roster, one line per pair that has at least one mention.
    /// `@all` reaches every member but the sender; a direct name counts as direct even when the same
    /// post also says `@all`.
    pub fn edges(&self, names: &[String]) -> Vec<Edge> {
        let mut counts: BTreeMap<(String, String), (u32, bool, bool)> = BTreeMap::new();
        for message in self.posts() {
            let found = mentions_of(&message.text, names);
            for name in &found.direct {
                if *name == message.agent {
                    continue;
                }
                let entry = counts
                    .entry((message.agent.clone(), name.clone()))
                    .or_default();
                entry.0 += 1;
                entry.1 = true;
            }
            if found.all {
                for name in names {
                    if *name == message.agent || name == crate::mentions::ALL_NAME {
                        continue;
                    }
                    let entry = counts
                        .entry((message.agent.clone(), name.clone()))
                        .or_default();
                    entry.0 += 1;
                    entry.2 = true;
                }
            }
        }
        counts
            .into_iter()
            .map(|((from, to), (count, direct, via_all))| Edge {
                from,
                to,
                count,
                direct,
                via_all,
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("kepler-board-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_post_survives_a_restart_with_its_fields() {
        let dir = temp_dir("restart");
        let mut board = Board::open(&dir).unwrap();
        assert_eq!(board.head(), 0);

        let seq = board
            .append(Draft::post("coordinator", "@parser take the lexer").at("2026-12-10 09:00:00"))
            .unwrap();
        assert_eq!(seq, 1);
        board
            .append(Draft::post("parser", "@coordinator [done] it passes").in_channel("parser"))
            .unwrap();

        let reopened = Board::open(&dir).unwrap();
        assert_eq!(reopened.head(), 2);
        assert_eq!(reopened.messages()[0].time, "2026-12-10 09:00:00");
        assert_eq!(reopened.messages()[1].channel(), "parser");
        assert_eq!(reopened.messages()[1].agent, "parser");
        let lines = fs::read_to_string(dir.join("board.jsonl")).unwrap();
        assert_eq!(lines.lines().count(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_line_cut_short_by_a_crash_is_ignored_and_a_bad_middle_line_is_not() {
        let dir = temp_dir("torn");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("board.jsonl"),
            "{\"seq\":1,\"agent\":\"coordinator\",\"text\":\"hello\"}\n{\"seq\":2,\"ag",
        )
        .unwrap();
        let board = Board::open(&dir).unwrap();
        assert_eq!(board.head(), 1);

        fs::write(
            dir.join("board.jsonl"),
            "{\"seq\":1,\"agent\":\"a\",\"text\":\"x\"}\nnot json\n{\"seq\":3,\"agent\":\"b\"}\n",
        )
        .unwrap();
        let error = Board::open(&dir).unwrap_err();
        assert!(matches!(error, BoardError::Corrupt { line: 2, .. }));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn since_returns_only_what_was_not_read() {
        let dir = temp_dir("since");
        let mut board = Board::open(&dir).unwrap();
        for i in 1..=4 {
            board.append(Draft::post("a", format!("post {i}"))).unwrap();
        }
        assert_eq!(board.since(0).len(), 4);
        assert_eq!(board.since(2).len(), 2);
        assert_eq!(board.since(2)[0].seq, 3);
        assert!(board.since(4).is_empty());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_control_post_is_on_the_board_but_not_in_the_graph() {
        let dir = temp_dir("control");
        let mut board = Board::open(&dir).unwrap();
        board
            .append(Draft {
                agent: String::new(),
                text: String::new(),
                control: Some(Control {
                    op: "create".into(),
                    channel: "parser".into(),
                    topic: Some("lexer".into()),
                    ..Control::default()
                }),
                ..Draft::default()
            })
            .unwrap();
        board
            .append(Draft::post("coordinator", "@parser go"))
            .unwrap();

        assert_eq!(board.head(), 2);
        assert_eq!(board.posts().count(), 1);
        assert_eq!(board.since(0).len(), 2);
        let edges = board.edges(&["coordinator".to_string(), "parser".to_string()]);
        assert_eq!(edges.len(), 1);
        assert_eq!(edges[0].from, "coordinator");
        assert_eq!(edges[0].to, "parser");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn all_reaches_everyone_but_the_sender_and_direct_names_stay_direct() {
        let dir = temp_dir("edges");
        let mut board = Board::open(&dir).unwrap();
        board
            .append(Draft::post("coordinator", "@all read #1"))
            .unwrap();
        board
            .append(Draft::post("coordinator", "@verifier check @parser"))
            .unwrap();

        let names = vec![
            "coordinator".to_string(),
            "narrator".to_string(),
            "parser".to_string(),
            "verifier".to_string(),
        ];
        let edges = board.edges(&names);
        let to_narrator = edges
            .iter()
            .find(|e| e.to == "narrator")
            .expect("an @all edge to the narrator");
        assert_eq!(to_narrator.count, 1);
        assert!(to_narrator.via_all);
        assert!(!to_narrator.direct);

        let to_parser = edges.iter().find(|e| e.to == "parser").unwrap();
        assert_eq!(to_parser.count, 2);
        assert!(to_parser.direct && to_parser.via_all);

        assert!(edges.iter().all(|e| e.from != e.to));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_brief_is_a_post_with_its_kind() {
        let dir = temp_dir("brief");
        let mut board = Board::open(&dir).unwrap();
        board
            .append(Draft {
                agent: "coordinator".into(),
                text: "@parser you own src/parser.rs".into(),
                kind: Some("brief".into()),
                ..Draft::default()
            })
            .unwrap();
        let reopened = Board::open(&dir).unwrap();
        assert_eq!(reopened.messages()[0].kind.as_deref(), Some("brief"));
        fs::remove_dir_all(&dir).unwrap();
    }
}
