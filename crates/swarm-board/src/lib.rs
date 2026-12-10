//! The shared board of a multi-agent swarm.
//!
//! A swarm is several agents in their own sessions, working on one task and talking on one board.
//! This crate owns the board's semantics, not its transport: an append-only feed of posts with a
//! sequence number, a roster with a read cursor per member, `@name`/`@all` mentions, channels, and
//! the derived mention graph a UI draws.
//!
//! The shapes follow the board Antigravity ships with its Swarm plugin (see
//! `docs/architecture/antigravity-swarm-plugin.md`), byte for byte where the file is JSONL:
//!
//! ```text
//! {"seq":7,"agent":"parser","text":"@verifier #4 is ready","time":1765200000000}
//! ```
//!
//! Nothing here starts an agent, reads a transcript or writes a view: it is the part every other
//! piece agrees on, so the UI, the tools and the runner can be tested against one implementation.

pub mod board;
pub mod channels;
pub mod mentions;
pub mod roster;

pub use board::{Board, BoardError, Control, Edge, Message};
pub use channels::{ChannelOp, ChannelView};
pub use mentions::{mentions, mentions_of, Mentions};
pub use roster::{Member, MemberState, Role, RunState};
