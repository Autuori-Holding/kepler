//! Channels: the board split by work area, with `main` always visible.
//!
//! Every member sees `main`; the coordinator, the narrator and the monitor see every channel. A
//! worker sees `main` plus the channels it is subscribed to. Posts in other channels still reach a
//! member when they name it: mentions cross channels.

use serde::{Deserialize, Serialize};

use crate::roster::Member;

/// The channel every member sees.
pub const MAIN: &str = "main";
/// The subscription that means every channel.
pub const ALL_CHANNELS: &str = "*";

/// A channel operation a control post carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChannelOp {
    Create,
    Subscribe,
    Unsubscribe,
    List,
    Archive,
}

impl ChannelOp {
    /// The word written in a control post.
    pub fn word(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Subscribe => "subscribe",
            Self::Unsubscribe => "unsubscribe",
            Self::List => "list",
            Self::Archive => "archive",
        }
    }

    pub fn parse(op: &str) -> Option<Self> {
        match op {
            "create" => Some(Self::Create),
            "subscribe" => Some(Self::Subscribe),
            "unsubscribe" => Some(Self::Unsubscribe),
            "list" => Some(Self::List),
            "archive" => Some(Self::Archive),
            _ => None,
        }
    }
}

/// A channel as the channel list shows it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelView {
    pub name: String,
    #[serde(default)]
    pub topic: String,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub members: Vec<String>,
}

/// Whether `member` sees posts in `channel`.
pub fn sees(member: &Member, name: &str, channel: &str) -> bool {
    if channel == MAIN {
        return true;
    }
    if member.role_of(name).is_watching() {
        return true;
    }
    match &member.channels {
        Some(list) if list.iter().any(|c| c == ALL_CHANNELS) => true,
        Some(list) => list.iter().any(|c| c == channel),
        None => false,
    }
}

/// Whether a member wakes for a post it can see, or only when named.
pub fn wakes_on_anything(member: &Member) -> bool {
    !matches!(member.wake_mode.as_deref(), Some("mentions"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(role: &str, channels: Option<&[&str]>) -> Member {
        Member {
            role: Some(role.into()),
            channels: channels.map(|list| list.iter().map(|c| c.to_string()).collect()),
            ..Member::default()
        }
    }

    #[test]
    fn main_is_everyone_and_other_channels_are_opt_in() {
        let worker = m("worker", None);
        assert!(sees(&worker, "parser", MAIN));
        assert!(!sees(&worker, "parser", "ui"));
        let subscribed = m("worker", Some(&["ui"]));
        assert!(sees(&subscribed, "parser", "ui"));
        assert!(!sees(&subscribed, "parser", "parser"));
    }

    #[test]
    fn a_star_subscription_sees_every_channel() {
        let worker = m("worker", Some(&["*"]));
        assert!(sees(&worker, "parser", "ui"));
        assert!(sees(&worker, "parser", "anything"));
    }

    #[test]
    fn the_watching_roles_see_every_channel() {
        for role in ["coordinator", "narrator", "monitor"] {
            assert!(sees(&m(role, None), role, "ui"));
        }
    }

    #[test]
    fn only_mentions_wait_for_a_name() {
        let mut mentions_only = m("worker", None);
        mentions_only.wake_mode = Some("mentions".into());
        assert!(!wakes_on_anything(&mentions_only));
        mentions_only.wake_mode = Some("anything".into());
        assert!(wakes_on_anything(&mentions_only));
        mentions_only.wake_mode = None;
        assert!(wakes_on_anything(&mentions_only));
    }

    #[test]
    fn operations_parse_and_refuse_unknown_words() {
        assert_eq!(ChannelOp::parse("create"), Some(ChannelOp::Create));
        assert_eq!(ChannelOp::parse("archive"), Some(ChannelOp::Archive));
        assert_eq!(ChannelOp::parse("destroy"), None);
    }
}
