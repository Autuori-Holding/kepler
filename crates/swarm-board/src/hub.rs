//! A board on disk that several processes share.
//!
//! The board file is append-only, so a reader never needs a lock to read; the roster changes and a
//! member may wait for a post, so both go through one mutex and one condvar. Every method here is
//! synchronous and short: a sidecar or an engine holds it for the duration of one file write.
//!
//! Identity: a member is a name. The engine puts `KEPLER_SWARM_AGENT` in a worker's environment and
//! the MCP server of that worker opens the board with that name, so a tool call cannot post as
//! somebody else by asking nicely.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::board::{Board, BoardError, Control, Draft, Edge, Message};
use crate::channels::{self, ChannelOp, MAIN};
use crate::mentions::mentions_of;
use crate::roster::{Member, MemberState, Role, Roster, RunState};

/// What a wait came back with.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Waited {
    /// The highest sequence number on the board when the wait ended.
    pub head: u64,
    /// Whether the wait ended because something was posted, as opposed to a timeout.
    pub woken: bool,
    /// The posts the member had not read when the wait ended.
    pub messages: Vec<Message>,
}

/// One member as the panel and the tools show it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MemberStatus {
    pub name: String,
    pub role: String,
    pub state: String,
    pub wake_mode: String,
    pub unread: u64,
    pub last_read_seq: u64,
    pub model: Option<String>,
    pub channels: Vec<String>,
}

struct Inner {
    board: Board,
    roster: Roster,
}

/// The shared board of one swarm.
#[derive(Clone)]
pub struct Hub {
    dir: PathBuf,
    inner: Arc<Mutex<Inner>>,
    changed: Arc<Condvar>,
}

impl Hub {
    /// Opens the board and the roster in `dir`, creating neither until the first write.
    pub fn open(dir: impl Into<PathBuf>) -> Result<Self, BoardError> {
        let dir = dir.into();
        let board = Board::open(&dir)?;
        let roster = read_roster(&dir)?;
        Ok(Self {
            dir,
            inner: Arc::new(Mutex::new(Inner { board, roster })),
            changed: Arc::new(Condvar::new()),
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /// Adds a member if the name is new; keeps what is there otherwise.
    pub fn ensure_member(&self, name: &str, role: Role, wake_mode: &str) {
        let mut inner = self.lock();
        if inner.roster.members.contains_key(name) {
            return;
        }
        inner.roster.members.insert(
            name.to_string(),
            Member {
                role: Some(role_word(role).to_string()),
                wake_mode: Some(wake_mode.to_string()),
                ..Member::default()
            },
        );
        save_roster(&self.dir, &inner.roster);
    }

    pub fn set_title(&self, title: &str) -> Result<(), BoardError> {
        let mut inner = self.lock();
        inner.roster.title = title.to_string();
        save_roster(&self.dir, &inner.roster);
        self.changed.notify_all();
        Ok(())
    }

    pub fn title(&self) -> String {
        self.lock().roster.title.clone()
    }

    pub fn set_wake(&self, name: &str, wake_mode: &str) {
        let mut inner = self.lock();
        if let Some(member) = inner.roster.members.get_mut(name) {
            member.wake_mode = Some(wake_mode.to_string());
            save_roster(&self.dir, &inner.roster);
        }
    }

    /// A killed name stays killed: it is not reused, and the member is not removed.
    pub fn kill(&self, name: &str) -> bool {
        let mut inner = self.lock();
        let Some(member) = inner.roster.members.get_mut(name) else {
            return false;
        };
        member.killed = true;
        member.wake_mode = Some("working".to_string());
        save_roster(&self.dir, &inner.roster);
        self.changed.notify_all();
        true
    }

    pub fn members(&self) -> Roster {
        self.lock().roster.clone()
    }

    pub fn head(&self) -> u64 {
        self.lock().board.head()
    }

    /// Appends a post and moves the sender's read cursor to it, because it has seen its own words.
    pub fn post(
        &self,
        agent: &str,
        text: &str,
        channel: Option<&str>,
        kind: Option<&str>,
    ) -> Result<u64, BoardError> {
        self.post_at(agent, text, channel, kind, &crate::now())
    }

    /// Appends a post with a time chosen by the caller, for a replay or a test.
    pub fn post_at(
        &self,
        agent: &str,
        text: &str,
        channel: Option<&str>,
        kind: Option<&str>,
        time: &str,
    ) -> Result<u64, BoardError> {
        let mut inner = self.lock();
        let seq = inner.board.append(Draft {
            agent: agent.to_string(),
            text: text.to_string(),
            time: time.to_string(),
            kind: kind.map(str::to_string),
            request_id: None,
            channel: channel.map(str::to_string),
            control: None,
        })?;
        if let Some(member) = inner.roster.members.get_mut(agent) {
            member.last_read_seq = member.last_read_seq.max(seq);
        }
        save_roster(&self.dir, &inner.roster);
        drop(inner);
        self.changed.notify_all();
        Ok(seq)
    }

    /// A channel event: on the board, not in the mention graph, from nobody.
    pub fn control(&self, control: Control) -> Result<u64, BoardError> {
        let mut inner = self.lock();
        let seq = inner.board.append(Draft {
            control: Some(control),
            time: crate::now(),
            ..Draft::default()
        })?;
        save_roster(&self.dir, &inner.roster);
        drop(inner);
        self.changed.notify_all();
        Ok(seq)
    }

    /// Opens a channel and subscribes nobody: a worker opts in with `swarm` `channel subscribe`.
    pub fn create_channel(&self, name: &str, topic: Option<&str>) -> Result<u64, BoardError> {
        self.control(Control {
            op: ChannelOp::Create.word().to_string(),
            channel: name.to_string(),
            topic: topic.map(str::to_string),
            ..Control::default()
        })
    }

    pub fn archive_channel(&self, name: &str) -> Result<u64, BoardError> {
        self.control(Control {
            op: ChannelOp::Archive.word().to_string(),
            channel: name.to_string(),
            ..Control::default()
        })
    }

    pub fn subscribe(&self, name: &str, channel: &str) -> bool {
        let mut inner = self.lock();
        let Some(member) = inner.roster.members.get_mut(name) else {
            return false;
        };
        let list = member
            .channels
            .get_or_insert_with(|| vec![MAIN.to_string()]);
        if !list.iter().any(|c| c == channel) {
            list.push(channel.to_string());
        }
        save_roster(&self.dir, &inner.roster);
        true
    }

    /// The channels the board knows about, from the control posts and the subscriptions.
    pub fn channel_list(&self) -> Vec<channels::ChannelView> {
        let inner = self.lock();
        let mut views: Vec<channels::ChannelView> = Vec::new();
        let find = |name: &str, views: &mut Vec<channels::ChannelView>| {
            if !views.iter().any(|v| v.name == name) {
                views.push(channels::ChannelView {
                    name: name.to_string(),
                    ..channels::ChannelView::default()
                });
            }
        };
        find(MAIN, &mut views);
        for message in inner.board.messages() {
            let Some(control) = &message.control else {
                continue;
            };
            if control.channel.is_empty() {
                continue;
            }
            find(&control.channel, &mut views);
            if let Some(view) = views.iter_mut().find(|v| v.name == control.channel) {
                match ChannelOp::parse(&control.op) {
                    Some(ChannelOp::Create) => {
                        if let Some(topic) = &control.topic {
                            view.topic = topic.clone();
                        }
                        view.archived = false;
                    }
                    Some(ChannelOp::Archive) => view.archived = true,
                    _ => {}
                }
            }
        }
        for (name, member) in &inner.roster.members {
            for channel in member.channels.clone().unwrap_or_default() {
                if channel == channels::ALL_CHANNELS {
                    continue;
                }
                find(&channel, &mut views);
                if let Some(view) = views.iter_mut().find(|v| v.name == channel) {
                    if !view.members.iter().any(|m| m == name) {
                        view.members.push(name.clone());
                    }
                }
            }
        }
        views.sort_by(|a, b| (a.name != MAIN, &a.name).cmp(&(b.name != MAIN, &b.name)));
        views
    }

    /// Posts `from` onwards that `name` can see, in order.
    pub fn visible_since(&self, name: &str, since: u64, channel: Option<&str>) -> Vec<Message> {
        let inner = self.lock();
        let member = inner.roster.members.get(name).cloned().unwrap_or_default();
        inner
            .board
            .since(since)
            .iter()
            .filter(|message| !message.is_control() && message.seq > since)
            .filter(|message| visible(&member, name, message.channel(), channel))
            .cloned()
            .collect()
    }

    /// Reads from `since`, marks the posts read, and returns them. `channel` narrowed to one
    /// channel; `None` is every channel the member sees.
    pub fn read(
        &self,
        name: &str,
        since: u64,
        channel: Option<&str>,
        limit: usize,
    ) -> Result<Vec<Message>, BoardError> {
        let messages = self.visible_since(name, since, channel);
        let taken: Vec<Message> = messages.into_iter().take(limit.max(1)).collect();
        let head = taken.iter().map(|m| m.seq).max().unwrap_or(0);
        let mut inner = self.lock();
        if let Some(member) = inner.roster.members.get_mut(name) {
            if head > member.last_read_seq {
                member.last_read_seq = head;
                save_roster(&self.dir, &inner.roster);
            }
        }
        Ok(taken)
    }

    /// Sleeps until a post arrives after `since`, or the timeout ends. A zero timeout is a read.
    pub fn wait(
        &self,
        name: &str,
        since: u64,
        channel: Option<&str>,
        timeout: Duration,
    ) -> Result<Waited, BoardError> {
        let deadline = Instant::now() + timeout;
        let mut inner = self.lock();
        let mut woken = false;
        while inner.board.head() <= since {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            let (guard, result) = self
                .changed
                .wait_timeout(inner, left)
                .unwrap_or_else(|poison| poison.into_inner());
            inner = guard;
            if result.timed_out() {
                break;
            }
            woken = true;
        }
        let head = inner.board.head();
        let member = inner.roster.members.get(name).cloned().unwrap_or_default();
        let messages: Vec<Message> = inner
            .board
            .since(since)
            .iter()
            .filter(|message| !message.is_control())
            .filter(|message| visible(&member, name, message.channel(), channel))
            .cloned()
            .collect();
        let read_to = messages.iter().map(|m| m.seq).max().unwrap_or(0);
        if let Some(entry) = inner.roster.members.get_mut(name) {
            if read_to > entry.last_read_seq {
                entry.last_read_seq = read_to;
                save_roster(&self.dir, &inner.roster);
            }
        }
        Ok(Waited {
            head,
            woken: woken && head > since,
            messages,
        })
    }

    /// The roster with each member's state, which without a transcript is `wake_mode`.
    pub fn status(&self) -> Vec<MemberStatus> {
        let inner = self.lock();
        let head = inner.board.head();
        inner
            .roster
            .members
            .iter()
            .map(|(name, member)| {
                let role = member.role_of(name);
                let state = member.state(RunState::Unknown);
                MemberStatus {
                    name: name.clone(),
                    role: role_word(role).to_string(),
                    state: state_word(state).to_string(),
                    wake_mode: member.wake_mode.clone().unwrap_or_default(),
                    unread: member.unread(head),
                    last_read_seq: member.last_read_seq,
                    model: member.model.clone(),
                    channels: member
                        .channels
                        .clone()
                        .unwrap_or_else(|| vec![channels::ALL_CHANNELS.to_string()]),
                }
            })
            .collect()
    }

    pub fn edges(&self) -> Vec<Edge> {
        let inner = self.lock();
        let names = inner.roster.names();
        inner.board.edges(&names)
    }

    pub fn messages(&self) -> Vec<Message> {
        self.lock().board.messages().to_vec()
    }

    /// Who a text calls on, out of the roster.
    pub fn mentions(&self, text: &str) -> crate::mentions::Mentions {
        let inner = self.lock();
        mentions_of(text, &inner.roster.names())
    }

    /// Rewrites `members.json` from the roster in memory.
    pub fn save(&self) {
        let inner = self.lock();
        save_roster(&self.dir, &inner.roster);
    }
}

fn visible(member: &Member, name: &str, message_channel: &str, only: Option<&str>) -> bool {
    if let Some(only) = only {
        if only != "*" && only != message_channel {
            return false;
        }
    }
    channels::sees(member, name, message_channel)
}

/// The string `members.json` and the tools use for a role.
pub fn role_word(role: Role) -> &'static str {
    match role {
        Role::Coordinator => "coordinator",
        Role::Worker => "worker",
        Role::Narrator => "narrator",
        Role::Monitor => "monitor",
        Role::Other => "other",
    }
}

pub fn state_word(state: MemberState) -> &'static str {
    match state {
        MemberState::Killed => "killed",
        MemberState::Waiting => "waiting",
        MemberState::Working => "working",
    }
}

fn read_roster(dir: &Path) -> Result<Roster, BoardError> {
    let path = dir.join("members.json");
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map_err(|source| BoardError::Corrupt {
            path,
            line: 1,
            source,
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Roster::default()),
        Err(source) => Err(BoardError::Io { path, source }),
    }
}

/// Writes the roster through a temporary file and a rename, so a reader never sees half a file.
fn save_roster(dir: &Path, roster: &Roster) {
    let path = dir.join("members.json");
    let temp = dir.join("members.json.tmp");
    let Ok(text) = serde_json::to_string_pretty(roster) else {
        return;
    };
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    let mut file = match fs::File::create(&temp) {
        Ok(file) => file,
        Err(_) => return,
    };
    if file.write_all(text.as_bytes()).is_err() || file.flush().is_err() {
        let _ = fs::remove_file(&temp);
        return;
    }
    drop(file);
    let _ = fs::rename(&temp, &path);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kepler-hub-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn a_brief_wakes_the_worker_and_the_cursor_persists() {
        let dir = temp_dir("brief");
        let hub = Hub::open(&dir).unwrap();
        hub.ensure_member("coordinator", Role::Coordinator, "working");
        hub.ensure_member("parser", Role::Worker, "mentions");

        hub.post("coordinator", "@parser take the lexer", None, Some("brief"))
            .unwrap();

        let status = hub.status();
        let parser = status.iter().find(|m| m.name == "parser").unwrap();
        assert_eq!(parser.unread, 1);
        assert_eq!(parser.state, "waiting");

        let read = hub.read("parser", 0, None, 100).unwrap();
        assert_eq!(read.len(), 1);
        assert!(read[0].text.contains("@parser"));
        assert_eq!(
            hub.status()
                .iter()
                .find(|m| m.name == "parser")
                .unwrap()
                .unread,
            0
        );

        let reopened = Hub::open(&dir).unwrap();
        assert_eq!(
            reopened
                .status()
                .iter()
                .find(|m| m.name == "parser")
                .unwrap()
                .last_read_seq,
            1
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn wait_returns_when_another_thread_posts_and_on_timeout() {
        let dir = temp_dir("wait");
        let hub = Hub::open(&dir).unwrap();
        hub.ensure_member("coordinator", Role::Coordinator, "working");
        hub.ensure_member("parser", Role::Worker, "mentions");

        let writer = hub.clone();
        let thread = thread::spawn(move || {
            thread::sleep(Duration::from_millis(80));
            writer
                .post("coordinator", "@parser the api is ready", None, None)
                .unwrap();
        });
        let waited = hub.wait("parser", 0, None, Duration::from_secs(5)).unwrap();
        thread.join().unwrap();
        assert!(waited.woken);
        assert_eq!(waited.messages.len(), 1);
        assert_eq!(waited.head, 1);

        let quiet = hub
            .wait("parser", 1, None, Duration::from_millis(30))
            .unwrap();
        assert!(!quiet.woken);
        assert!(quiet.messages.is_empty());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_channel_is_opt_in_but_a_mention_crosses_it() {
        let dir = temp_dir("channels");
        let hub = Hub::open(&dir).unwrap();
        hub.ensure_member("coordinator", Role::Coordinator, "working");
        hub.ensure_member("parser", Role::Worker, "mentions");
        hub.ensure_member("docs", Role::Worker, "mentions");
        hub.create_channel("lexer", Some("the lexer")).unwrap();
        hub.subscribe("parser", "lexer");

        hub.post("docs", "#10 in #lexer", Some("lexer"), None)
            .unwrap();
        assert_eq!(hub.visible_since("parser", 0, None).len(), 1);
        assert_eq!(hub.visible_since("coordinator", 0, None).len(), 1);
        hub.post("docs", "@parser see #10", Some("lexer"), None)
            .unwrap();

        let all = hub.read("parser", 0, None, 100).unwrap();
        assert_eq!(all.len(), 2);
        let main_only = hub.read("parser", 0, Some("main"), 100).unwrap();
        assert!(main_only.is_empty());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn killed_wins_and_a_control_post_is_not_a_post() {
        let dir = temp_dir("kill");
        let hub = Hub::open(&dir).unwrap();
        hub.ensure_member("coordinator", Role::Coordinator, "working");
        hub.ensure_member("parser", Role::Worker, "mentions");
        hub.create_channel("lexer", None).unwrap();
        assert!(hub.kill("parser"));
        assert!(!hub.kill("nobody"));

        let state = hub
            .status()
            .into_iter()
            .find(|m| m.name == "parser")
            .unwrap();
        assert_eq!(state.state, "killed");
        assert_eq!(hub.messages().len(), 1);
        assert!(hub.messages()[0].is_control());
        assert!(hub.channel_list().iter().any(|c| c.name == "lexer"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn status_reports_the_unread_count_against_the_head() {
        let dir = temp_dir("unread");
        let hub = Hub::open(&dir).unwrap();
        hub.ensure_member("coordinator", Role::Coordinator, "working");
        hub.ensure_member("parser", Role::Worker, "mentions");
        hub.post("coordinator", "@parser one", None, None).unwrap();
        hub.post("coordinator", "@parser two", None, None).unwrap();
        let parser = hub
            .status()
            .into_iter()
            .find(|m| m.name == "parser")
            .unwrap();
        assert_eq!(parser.unread, 2);
        assert_eq!(hub.head(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }
}
