//! The roster: who is in the swarm, where each member works and what it has read.
//!
//! `members.json` is one object per swarm, and every field a build does not know is kept, so a file
//! written by another build round-trips without losing what this one does not read.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// What a member is in the swarm.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Coordinator,
    Worker,
    Narrator,
    Monitor,
    Other,
}

impl Role {
    /// From the word a file or a command line uses.
    pub fn parse(word: &str) -> Option<Self> {
        match word.to_ascii_lowercase().as_str() {
            "coordinator" => Some(Role::Coordinator),
            "worker" => Some(Role::Worker),
            "narrator" => Some(Role::Narrator),
            "monitor" => Some(Role::Monitor),
            _ => None,
        }
    }

    /// From the `role` field, falling back to the name (`narrator`, `narrator-2`, `monitor`).
    pub fn of(member_name: &str, role: Option<&str>) -> Self {
        let base = member_name
            .split_once('-')
            .filter(|(_, digits)| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
            .map(|(base, _)| base)
            .unwrap_or(member_name)
            .to_ascii_lowercase();
        match role.map(|r| r.to_ascii_lowercase()).as_deref() {
            Some("coordinator") => Role::Coordinator,
            Some("narrator") => Role::Narrator,
            Some("monitor") => Role::Monitor,
            Some("worker") => Role::Worker,
            Some(_) => Role::Other,
            None => match base.as_str() {
                "coordinator" => Role::Coordinator,
                "narrator" => Role::Narrator,
                "monitor" => Role::Monitor,
                _ => Role::Worker,
            },
        }
    }

    /// Narrator, monitor and coordinator are watching roles: their work does not count as task work,
    /// and they see every channel.
    pub fn is_watching(self) -> bool {
        !matches!(self, Role::Worker | Role::Other)
    }
}

/// What a member is doing right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemberState {
    /// Gone for good. A killed name is never reused.
    Killed,
    /// Asleep on the board, costing nothing until somebody names it.
    Waiting,
    /// Somewhere in a turn.
    Working,
}

/// The part of a member's run a caller can observe. `Unknown` means no transcript was read, and the
/// state falls back to `wake_mode`, exactly as the Swarm pane does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunState {
    Running,
    Stopped,
    Unknown,
}

/// One member as `members.json` writes it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Member {
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    /// `mentions` (wakes only when named), `anything` or `working`.
    #[serde(default)]
    pub wake_mode: Option<String>,
    /// Channels this member is subscribed to. Absent means the role's default, `["*"]` all of them.
    #[serde(default)]
    pub channels: Option<Vec<String>>,
    /// The highest sequence number this member has read.
    #[serde(default)]
    pub last_read_seq: u64,
    #[serde(default)]
    pub wait_since: u64,
    #[serde(default)]
    pub killed: bool,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Member {
    pub fn role_of(&self, name: &str) -> Role {
        Role::of(name, self.role.as_deref())
    }

    /// Killed wins; then the run; then `wake_mode` when the run is unknown.
    pub fn state(&self, run: RunState) -> MemberState {
        if self.killed {
            return MemberState::Killed;
        }
        match run {
            RunState::Running => MemberState::Working,
            RunState::Stopped => MemberState::Waiting,
            RunState::Unknown => match self.wake_mode.as_deref() {
                Some("mentions") | Some("anything") => MemberState::Waiting,
                _ => MemberState::Working,
            },
        }
    }

    /// Posts this member has not read, given the board's head.
    pub fn unread(&self, head: u64) -> u64 {
        head.saturating_sub(self.last_read_seq)
    }
}

/// The roster file: a title and its members, keyed by name.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Roster {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub members: BTreeMap<String, Member>,
}

impl Roster {
    pub fn names(&self) -> Vec<String> {
        self.members.keys().cloned().collect()
    }

    /// Members that count as task work: not the narrator, not the monitor, not the coordinator.
    pub fn workers(&self) -> impl Iterator<Item = (&String, &Member)> {
        self.members
            .iter()
            .filter(|(name, m)| !m.role_of(name).is_watching())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(role: &str, wake: &str) -> Member {
        Member {
            role: Some(role.to_string()),
            wake_mode: Some(wake.to_string()),
            ..Member::default()
        }
    }

    #[test]
    fn state_follows_killed_then_run_then_wake_mode() {
        let mut killed = member("worker", "mentions");
        killed.killed = true;
        assert_eq!(killed.state(RunState::Running), MemberState::Killed);
        assert_eq!(
            member("worker", "mentions").state(RunState::Running),
            MemberState::Working
        );
        assert_eq!(
            member("worker", "working").state(RunState::Stopped),
            MemberState::Waiting
        );
        assert_eq!(
            member("worker", "mentions").state(RunState::Unknown),
            MemberState::Waiting
        );
        assert_eq!(
            member("worker", "anything").state(RunState::Unknown),
            MemberState::Waiting
        );
        assert_eq!(
            member("worker", "working").state(RunState::Unknown),
            MemberState::Working
        );
    }

    #[test]
    fn a_numbered_replacement_keeps_its_role() {
        assert_eq!(Role::of("narrator", None), Role::Narrator);
        assert_eq!(Role::of("narrator-3", None), Role::Narrator);
        assert_eq!(Role::of("monitor-2", None), Role::Monitor);
        assert_eq!(Role::of("parser-2", None), Role::Worker);
        assert_eq!(Role::of("helper", Some("worker")), Role::Worker);
        assert_eq!(Role::of("helper", Some("verifier")), Role::Other);
    }

    #[test]
    fn unread_never_underflows() {
        let mut m = member("worker", "mentions");
        m.last_read_seq = 12;
        assert_eq!(m.unread(15), 3);
        assert_eq!(m.unread(12), 0);
        assert_eq!(m.unread(4), 0);
    }

    #[test]
    fn unknown_fields_round_trip() {
        let raw = r#"{"title":"t","members":{"api":{"conversation_id":"c1","role":"worker",
            "desired_state":"KILLED","applied_model":"flash","workspace_mode":"inherit",
            "phase":"STOPPED","last_read_seq":22,"killed":true}}}"#;
        let roster: Roster = serde_json::from_str(raw).unwrap();
        let api = &roster.members["api"];
        assert!(api.killed);
        assert_eq!(api.last_read_seq, 22);
        assert_eq!(api.extra["desired_state"], Value::String("KILLED".into()));
        assert_eq!(api.extra["workspace_mode"], Value::String("inherit".into()));
        let written = serde_json::to_string(&roster).unwrap();
        let again: Roster = serde_json::from_str(&written).unwrap();
        assert_eq!(again, roster);
    }

    #[test]
    fn only_watching_roles_are_left_out_of_the_task_workers() {
        let mut roster = Roster::default();
        roster
            .members
            .insert("coordinator".into(), member("coordinator", "working"));
        roster
            .members
            .insert("narrator".into(), member("narrator", "mentions"));
        roster
            .members
            .insert("monitor".into(), member("monitor", "mentions"));
        roster
            .members
            .insert("parser".into(), member("worker", "mentions"));
        let workers: Vec<&str> = roster.workers().map(|(n, _)| n.as_str()).collect();
        assert_eq!(workers, ["parser"]);
    }
}
