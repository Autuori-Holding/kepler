//! The manipulator lane: a big planner thinks, small fast parts act.
//!
//! The pattern, reimplemented clean-room from public descriptions:
//!
//! - The planner (the model behind the Orchestrator chat) writes short imperative steps,
//!   one GUI action at a time, instead of doing the mouse work itself.
//! - A manipulator (a small vision-language-action model such as Dexter-1 0.8B, or the
//!   scripted demo backend) turns one instruction plus fresh frames into the next action
//!   and names the step status: in progress, done, or impossible.
//! - A decider answers bounded yes/no questions (is this speech for me, is the step done,
//!   is this action risky, is the plan stale). When a decider cannot answer, the caller
//!   falls back to the planner and never widens its permissions on a guess.
//! - Every action passes the safety gate before the executor touches anything. Modes:
//!   dry run records and performs nothing, guide shows and never acts, background and
//!   drive perform what the gate allows and stop for confirmation on risky actions.
//!
//! The Dexter wire client lives in [`super::dexter`]. Still to come: a capture source
//! that fills frame bytes, a desktop or browser executor behind [`Executor`], and
//! the voice session routing (wake word, follow-up window, same-session continuity).

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::Duration;

use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};

use super::chat::model::{self, ModelConfig};
use super::chat::ChatMessage;

/// One screen action. Pointer coordinates are normalised to `0..=1000` on each axis so
/// the executor on the machine that owns the screen maps them to real pixels.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScreenAction {
    Move { x: u32, y: u32 },
    Click { x: u32, y: u32 },
    DoubleClick { x: u32, y: u32 },
    RightClick { x: u32, y: u32 },
    Drag { from: (u32, u32), to: (u32, u32) },
    Scroll { dx: i32, dy: i32 },
    Type { text: String },
    Press { keys: String },
    Open { target: String },
    Wait { ms: u64 },
    Say { text: String },
}

impl ScreenAction {
    /// Lowercase text the risky check reads: the payload a human would review.
    pub fn describe(&self) -> String {
        match self {
            ScreenAction::Type { text } | ScreenAction::Say { text } => text.clone(),
            ScreenAction::Open { target } => target.clone(),
            ScreenAction::Press { keys } => keys.clone(),
            other => format!("{other:?}"),
        }
    }
}

/// What the manipulator believes about the instruction after this step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StepStatus {
    InProgress,
    Done,
    Impossible,
}

/// One prediction from the manipulator: the next action, when still in progress.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManipulatorStep {
    pub status: StepStatus,
    pub action: Option<ScreenAction>,
}

impl ManipulatorStep {
    pub fn act(action: ScreenAction) -> Self {
        Self {
            status: StepStatus::InProgress,
            action: Some(action),
        }
    }

    pub fn done() -> Self {
        Self {
            status: StepStatus::Done,
            action: None,
        }
    }

    pub fn impossible() -> Self {
        Self {
            status: StepStatus::Impossible,
            action: None,
        }
    }
}

/// What one step may look at. Frames carry identity and time only; the pixels stay on
/// the machine that owns the screen, as they do in a brain-server split.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrameRef {
    pub id: String,
    pub captured_at_ms: i64,
    /// JPEG bytes when the capture side has them. Skipped in JSON: pixels do not
    /// belong in persisted outcomes.
    #[serde(skip)]
    pub jpeg: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct StepRequest {
    pub instruction: String,
    pub frame: FrameRef,
    /// The frame bytes for manipulators that look at pixels (Dexter). Empty when the
    /// capture side has none.
    pub frame_jpeg: Vec<u8>,
    pub history: Vec<ScreenAction>,
}

/// Turns one instruction plus frames into the next screen action.
pub trait Manipulator: Send {
    fn step<'a>(&'a mut self, request: &'a StepRequest) -> BoxFuture<'a, ManipulatorStep>;
}

/// Performs one gated action on the machine that owns the screen.
pub trait Executor: Send + Sync {
    fn perform<'a>(&'a self, action: &'a ScreenAction) -> BoxFuture<'a, Result<(), String>>;
}

/// Supplies fresh frames, change-gated by the capture side.
pub trait FrameSource: Send {
    fn next_frame(&mut self) -> BoxFuture<'_, Option<FrameRef>>;
}

/// A queued manipulator script: the demo backend, and the test double with a script.
#[derive(Debug, Default)]
pub struct ScriptedManipulator {
    steps: VecDeque<ManipulatorStep>,
}

impl ScriptedManipulator {
    pub fn new(steps: Vec<ManipulatorStep>) -> Self {
        Self {
            steps: steps.into(),
        }
    }
}

impl Manipulator for ScriptedManipulator {
    fn step<'a>(&'a mut self, _request: &'a StepRequest) -> BoxFuture<'a, ManipulatorStep> {
        let step = self
            .steps
            .pop_front()
            .unwrap_or_else(ManipulatorStep::impossible);
        Box::pin(std::future::ready(step))
    }
}

/// Records performed actions instead of touching a screen. Alone in dry-run mode it is
/// the whole executor; in tests it proves what would have happened.
#[derive(Debug, Default)]
pub struct RecordingExecutor(pub Mutex<Vec<ScreenAction>>);

impl Executor for RecordingExecutor {
    fn perform<'a>(&'a self, action: &'a ScreenAction) -> BoxFuture<'a, Result<(), String>> {
        let action = action.clone();
        Box::pin(async move {
            if let Ok(mut done) = self.0.lock() {
                done.push(action);
            }
            Ok(())
        })
    }
}

/// Frames from a fixed list, for tests and scripted runs.
#[derive(Debug, Default)]
pub struct VecFrameSource {
    frames: VecDeque<FrameRef>,
}

impl VecFrameSource {
    pub fn new(frames: Vec<FrameRef>) -> Self {
        Self {
            frames: frames.into(),
        }
    }
}

impl FrameSource for VecFrameSource {
    fn next_frame(&mut self) -> BoxFuture<'_, Option<FrameRef>> {
        let frame = self.frames.pop_front();
        Box::pin(std::future::ready(frame))
    }
}

/// The bounded questions a fast decider may answer. Anything outside this set belongs
/// to the planner, not to the fast lane.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionQuestion {
    ForMe,
    Done,
    Risky,
    Stale,
}

/// A decider answer. `Unknown` is a real answer: the caller escalates to the planner
/// and treats the risky question as risky, so uncertainty never widens permissions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Yes,
    No,
    Unknown,
}

/// Reads a decider answer strictly: one word, `yes` or `no`, nothing else.
pub fn parse_decision(text: &str) -> Decision {
    match text.trim().to_ascii_lowercase().as_str() {
        "yes" => Decision::Yes,
        "no" => Decision::No,
        _ => Decision::Unknown,
    }
}

/// Answers bounded questions. Implementations must return [`Decision::Unknown`]
/// instead of guessing when they cannot tell.
pub trait Decider: Send + Sync {
    fn decide<'a>(
        &'a self,
        question: DecisionQuestion,
        context: &'a str,
    ) -> BoxFuture<'a, Decision>;
}

/// Words that make an action risky until a human says otherwise.
const RISKY_WORDS: [&str; 9] = [
    "send", "delete", "pay", "password", "purchase", "buy", "submit", "remove", "erase",
];

/// The offline decider. It answers the risky question from the instruction text and
/// refuses every other question: word shapes cannot tell whether speech was meant for
/// the agent or whether a step finished, so those escalate to the planner.
#[derive(Debug, Clone, Copy, Default)]
pub struct HeuristicDecider;

impl Decider for HeuristicDecider {
    fn decide<'a>(
        &'a self,
        question: DecisionQuestion,
        context: &'a str,
    ) -> BoxFuture<'a, Decision> {
        let decision = match question {
            DecisionQuestion::Risky => {
                let lower = context.to_lowercase();
                if RISKY_WORDS.iter().any(|word| lower.contains(word)) {
                    Decision::Yes
                } else {
                    Decision::No
                }
            }
            DecisionQuestion::ForMe | DecisionQuestion::Done | DecisionQuestion::Stale => {
                Decision::Unknown
            }
        };
        Box::pin(std::future::ready(decision))
    }
}

/// The model decider: one small chat completion per bounded question, strict parsing,
/// and `Unknown` on any error or timeout so the planner takes over.
#[derive(Debug, Clone)]
pub struct ModelDecider {
    config: ModelConfig,
    timeout: Duration,
}

impl ModelDecider {
    pub fn new(config: ModelConfig) -> Self {
        Self {
            config,
            timeout: Duration::from_secs(10),
        }
    }

    pub fn from_env() -> Option<Self> {
        ModelConfig::from_env().map(Self::new)
    }
}

impl Decider for ModelDecider {
    fn decide<'a>(
        &'a self,
        question: DecisionQuestion,
        context: &'a str,
    ) -> BoxFuture<'a, Decision> {
        Box::pin(async move {
            let asked = match question {
                DecisionQuestion::ForMe => "Is this speech addressed to the assistant?",
                DecisionQuestion::Done => "Is this step already done on screen?",
                DecisionQuestion::Risky => {
                    "Is this action risky: sending, deleting, paying, or entering a password?"
                }
                DecisionQuestion::Stale => {
                    "Is this plan stale because the screen stopped changing?"
                }
            };
            let capped: String = context.chars().take(2_000).collect();
            let history = vec![ChatMessage {
                role: "user".to_string(),
                content: format!("{asked}\n\nContext:\n{capped}"),
            }];
            let answer = tokio::time::timeout(
                self.timeout,
                model::complete(
                    &self.config,
                    "Answer with exactly one word, yes or no. Never add anything else.",
                    &history,
                ),
            )
            .await;
            match answer {
                Ok(Ok(text)) => parse_decision(&text),
                _ => Decision::Unknown,
            }
        })
    }
}

/// How deeply an action may reach the screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Mode {
    /// Record the plan, perform nothing.
    DryRun,
    /// Show where it would act, never act.
    Guide,
    /// Act, but stop for confirmation on risky actions.
    Background,
    /// Act in the foreground with the same confirmation rule.
    Drive,
}

/// The safety gate verdict for one action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum GateVerdict {
    Allow,
    ShowOnly,
    NeedsConfirm(String),
    Block(String),
}

/// The gate every action passes, whatever lane produced it. An unknown risky answer
/// confirms: uncertainty never widens permissions.
pub fn gate(mode: Mode, risky: Decision) -> GateVerdict {
    match mode {
        Mode::Guide => GateVerdict::ShowOnly,
        Mode::DryRun => GateVerdict::Allow,
        Mode::Background | Mode::Drive => match risky {
            Decision::No => GateVerdict::Allow,
            Decision::Yes => GateVerdict::NeedsConfirm("the action looks risky".to_string()),
            Decision::Unknown => {
                GateVerdict::NeedsConfirm("the risky check could not be answered".to_string())
            }
        },
    }
}

/// Parses the instant command grammar: short spoken or typed phrases that run through
/// the same gate with no model call. Anything else returns `None` and goes to the
/// planner. Phrases match in English, the command language; other speech goes up.
pub fn parse_instant_command(
    text: &str,
    cursor: (u32, u32),
    last: Option<&ScreenAction>,
) -> Option<ScreenAction> {
    let raw = text.trim().trim_end_matches(['.', '!', '?']);
    let lower = raw.to_lowercase();
    match lower.as_str() {
        "scroll down" => Some(ScreenAction::Scroll { dx: 0, dy: 600 }),
        "scroll up" => Some(ScreenAction::Scroll { dx: 0, dy: -600 }),
        "again" | "a little more" | "more" => match last {
            Some(action @ ScreenAction::Scroll { .. }) => Some(action.clone()),
            _ => None,
        },
        "next tab" => Some(ScreenAction::Press {
            keys: "ctrl+tab".to_string(),
        }),
        "zoom in" => Some(ScreenAction::Press {
            keys: "ctrl+plus".to_string(),
        }),
        "zoom out" => Some(ScreenAction::Press {
            keys: "ctrl+minus".to_string(),
        }),
        "click" => Some(ScreenAction::Click {
            x: cursor.0,
            y: cursor.1,
        }),
        _ => strip_word_prefix(raw, &lower, "type ")
            .map(|rest| ScreenAction::Type {
                text: rest.to_string(),
            })
            .or_else(|| {
                strip_word_prefix(raw, &lower, "press ").map(|rest| ScreenAction::Press {
                    keys: rest.to_string(),
                })
            })
            .or_else(|| {
                strip_word_prefix(raw, &lower, "open ").map(|rest| ScreenAction::Open {
                    target: rest.to_string(),
                })
            }),
    }
}

fn strip_word_prefix<'a>(raw: &'a str, lower: &str, prefix: &str) -> Option<&'a str> {
    if lower.starts_with(prefix) {
        raw.get(prefix.len()..)
            .map(str::trim)
            .filter(|rest| !rest.is_empty())
    } else {
        None
    }
}

/// One gated action in a task outcome: what it was, and whether it reached a screen.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PerformedStep {
    pub action: ScreenAction,
    pub executed: bool,
    pub note: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum TaskStatus {
    Done,
    Impossible,
    Blocked,
    NeedsConfirm,
    MaxSteps,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TaskOutcome {
    pub status: TaskStatus,
    pub steps: Vec<PerformedStep>,
    pub stale_frames: usize,
}

/// Runs one instruction: fresh frame, manipulator step, decider risky check, safety
/// gate, executor. Stops on the manipulator's done or impossible, on a gate block or
/// confirmation, on a screen that stopped changing, or at `max_steps`.
pub async fn run_task<M: Manipulator, E: Executor, D: Decider>(
    instruction: &str,
    mode: Mode,
    manipulator: &mut M,
    executor: &E,
    decider: &D,
    frames: &mut dyn FrameSource,
    max_steps: usize,
) -> TaskOutcome {
    let mut outcome = TaskOutcome {
        status: TaskStatus::MaxSteps,
        steps: Vec::new(),
        stale_frames: 0,
    };
    let mut previous: Option<FrameRef> = None;
    let mut consecutive_stale = 0usize;

    for _ in 0..max_steps {
        let Some(frame) = frames.next_frame().await else {
            outcome.status = TaskStatus::Blocked;
            outcome.steps.push(PerformedStep {
                action: ScreenAction::Wait { ms: 0 },
                executed: false,
                note: "no fresh frame arrived".to_string(),
            });
            return outcome;
        };
        if previous.as_ref() == Some(&frame) {
            outcome.stale_frames += 1;
            consecutive_stale += 1;
            if consecutive_stale >= 2 {
                outcome.status = TaskStatus::Blocked;
                outcome.steps.push(PerformedStep {
                    action: ScreenAction::Wait { ms: 0 },
                    executed: false,
                    note: "screen stopped changing, the plan is stale".to_string(),
                });
                return outcome;
            }
        } else {
            consecutive_stale = 0;
        }
        previous = Some(frame.clone());

        let history: Vec<ScreenAction> = outcome
            .steps
            .iter()
            .filter(|step| step.executed)
            .map(|step| step.action.clone())
            .collect();
        let frame_jpeg = frame.jpeg.clone();
        let request = StepRequest {
            instruction: instruction.to_string(),
            frame,
            frame_jpeg,
            history,
        };
        let prediction = manipulator.step(&request).await;
        match prediction.status {
            StepStatus::Done => {
                outcome.status = TaskStatus::Done;
                return outcome;
            }
            StepStatus::Impossible => {
                outcome.status = TaskStatus::Impossible;
                return outcome;
            }
            StepStatus::InProgress => {}
        }
        let Some(action) = prediction.action else {
            outcome.status = TaskStatus::Blocked;
            outcome.steps.push(PerformedStep {
                action: ScreenAction::Wait { ms: 0 },
                executed: false,
                note: "manipulator returned no action while in progress".to_string(),
            });
            return outcome;
        };

        let context = format!("{instruction}: {}", action.describe());
        let risky = decider.decide(DecisionQuestion::Risky, &context).await;
        match gate(mode, risky) {
            GateVerdict::Allow => {
                if mode == Mode::DryRun {
                    outcome.steps.push(PerformedStep {
                        action,
                        executed: false,
                        note: "dry run: recorded, not performed".to_string(),
                    });
                } else if let Err(error) = executor.perform(&action).await {
                    outcome.status = TaskStatus::Blocked;
                    outcome.steps.push(PerformedStep {
                        action,
                        executed: false,
                        note: format!("executor failed: {error}"),
                    });
                    return outcome;
                } else {
                    outcome.steps.push(PerformedStep {
                        action,
                        executed: true,
                        note: String::new(),
                    });
                }
            }
            GateVerdict::ShowOnly => outcome.steps.push(PerformedStep {
                action,
                executed: false,
                note: "guide: shown, not performed".to_string(),
            }),
            GateVerdict::NeedsConfirm(reason) => {
                outcome.steps.push(PerformedStep {
                    action,
                    executed: false,
                    note: reason,
                });
                outcome.status = TaskStatus::NeedsConfirm;
                return outcome;
            }
            GateVerdict::Block(reason) => {
                outcome.steps.push(PerformedStep {
                    action,
                    executed: false,
                    note: reason,
                });
                outcome.status = TaskStatus::Blocked;
                return outcome;
            }
        }
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(id: &str, at: i64) -> FrameRef {
        FrameRef {
            id: id.to_string(),
            captured_at_ms: at,
            jpeg: Vec::new(),
        }
    }

    struct UnknownDecider;

    impl Decider for UnknownDecider {
        fn decide<'a>(
            &'a self,
            _question: DecisionQuestion,
            _context: &'a str,
        ) -> BoxFuture<'a, Decision> {
            Box::pin(std::future::ready(Decision::Unknown))
        }
    }

    fn click_step() -> ManipulatorStep {
        ManipulatorStep::act(ScreenAction::Click { x: 500, y: 300 })
    }

    #[test]
    fn instant_grammar_covers_the_short_phrases() {
        let cursor = (640, 480);
        assert_eq!(
            parse_instant_command("scroll down", cursor, None),
            Some(ScreenAction::Scroll { dx: 0, dy: 600 })
        );
        assert_eq!(
            parse_instant_command("Scroll up.", cursor, None),
            Some(ScreenAction::Scroll { dx: 0, dy: -600 })
        );
        assert_eq!(
            parse_instant_command("next tab", cursor, None),
            Some(ScreenAction::Press {
                keys: "ctrl+tab".to_string()
            })
        );
        assert_eq!(
            parse_instant_command("click", cursor, None),
            Some(ScreenAction::Click { x: 640, y: 480 })
        );
        assert_eq!(
            parse_instant_command("type hello world", cursor, None),
            Some(ScreenAction::Type {
                text: "hello world".to_string()
            })
        );
        assert_eq!(
            parse_instant_command("press ctrl+t", cursor, None),
            Some(ScreenAction::Press {
                keys: "ctrl+t".to_string()
            })
        );
        assert_eq!(
            parse_instant_command("open Safari", cursor, None),
            Some(ScreenAction::Open {
                target: "Safari".to_string()
            })
        );
        assert_eq!(
            parse_instant_command("find the invoice and pay it", cursor, None),
            None,
            "anything longer goes to the planner"
        );
    }

    #[test]
    fn again_repeats_only_the_last_scroll() {
        let last = ScreenAction::Scroll { dx: 0, dy: 600 };
        assert_eq!(
            parse_instant_command("again", (0, 0), Some(&last)),
            Some(last.clone())
        );
        assert_eq!(
            parse_instant_command("a little more", (0, 0), Some(&last)),
            Some(last)
        );
        let typed = ScreenAction::Type {
            text: "hi".to_string(),
        };
        assert_eq!(parse_instant_command("again", (0, 0), Some(&typed)), None);
        assert_eq!(parse_instant_command("again", (0, 0), None), None);
    }

    #[tokio::test]
    async fn the_heuristic_decider_only_answers_for_risky() {
        let decider = HeuristicDecider;
        assert_eq!(
            decider
                .decide(DecisionQuestion::Risky, "delete the file and send it")
                .await,
            Decision::Yes
        );
        assert_eq!(
            decider.decide(DecisionQuestion::Risky, "scroll down").await,
            Decision::No
        );
        assert_eq!(
            decider.decide(DecisionQuestion::ForMe, "hello").await,
            Decision::Unknown,
            "word shapes cannot tell who speech belongs to"
        );
        assert_eq!(
            decider
                .decide(DecisionQuestion::Done, "the button is blue")
                .await,
            Decision::Unknown
        );
    }

    #[test]
    fn a_decision_answer_must_be_one_word() {
        assert_eq!(parse_decision("yes"), Decision::Yes);
        assert_eq!(parse_decision(" No\n"), Decision::No);
        assert_eq!(
            parse_decision("yes, because the button is there"),
            Decision::Unknown
        );
        assert_eq!(parse_decision(""), Decision::Unknown);
    }

    #[test]
    fn the_gate_never_widens_on_unknown() {
        assert_eq!(gate(Mode::Guide, Decision::No), GateVerdict::ShowOnly);
        assert_eq!(gate(Mode::DryRun, Decision::Yes), GateVerdict::Allow);
        assert_eq!(gate(Mode::Drive, Decision::No), GateVerdict::Allow);
        assert!(matches!(
            gate(Mode::Drive, Decision::Unknown),
            GateVerdict::NeedsConfirm(_)
        ));
        assert!(matches!(
            gate(Mode::Background, Decision::Yes),
            GateVerdict::NeedsConfirm(_)
        ));
    }

    #[tokio::test]
    async fn dry_run_records_and_performs_nothing() {
        let mut manipulator = ScriptedManipulator::new(vec![click_step(), ManipulatorStep::done()]);
        let executor = RecordingExecutor::default();
        let mut frames = VecFrameSource::new(vec![frame("f1", 0), frame("f2", 133)]);
        let outcome = run_task(
            "Click the Apply button",
            Mode::DryRun,
            &mut manipulator,
            &executor,
            &HeuristicDecider,
            &mut frames,
            5,
        )
        .await;
        assert_eq!(outcome.status, TaskStatus::Done);
        assert_eq!(outcome.steps.len(), 1);
        assert!(!outcome.steps[0].executed);
        assert!(
            executor.0.lock().expect("lock").is_empty(),
            "dry run touches no screen"
        );
    }

    #[tokio::test]
    async fn drive_performs_what_the_gate_allows() {
        let mut manipulator = ScriptedManipulator::new(vec![click_step(), ManipulatorStep::done()]);
        let executor = RecordingExecutor::default();
        let mut frames = VecFrameSource::new(vec![frame("f1", 0), frame("f2", 133)]);
        let outcome = run_task(
            "Click the Apply button",
            Mode::Drive,
            &mut manipulator,
            &executor,
            &HeuristicDecider,
            &mut frames,
            5,
        )
        .await;
        assert_eq!(outcome.status, TaskStatus::Done);
        assert!(outcome.steps[0].executed);
        assert_eq!(executor.0.lock().expect("lock").len(), 1);
    }

    #[tokio::test]
    async fn unknown_risky_stops_for_confirmation_before_any_action() {
        let mut manipulator = ScriptedManipulator::new(vec![click_step()]);
        let executor = RecordingExecutor::default();
        let mut frames = VecFrameSource::new(vec![frame("f1", 0)]);
        let outcome = run_task(
            "Click the Apply button",
            Mode::Drive,
            &mut manipulator,
            &executor,
            &UnknownDecider,
            &mut frames,
            5,
        )
        .await;
        assert_eq!(outcome.status, TaskStatus::NeedsConfirm);
        assert!(!outcome.steps[0].executed);
        assert!(executor.0.lock().expect("lock").is_empty());
    }

    #[tokio::test]
    async fn a_risky_instruction_stops_in_drive_mode() {
        let mut manipulator = ScriptedManipulator::new(vec![click_step()]);
        let executor = RecordingExecutor::default();
        let mut frames = VecFrameSource::new(vec![frame("f1", 0)]);
        let outcome = run_task(
            "Delete the draft and send it",
            Mode::Background,
            &mut manipulator,
            &executor,
            &HeuristicDecider,
            &mut frames,
            5,
        )
        .await;
        assert_eq!(outcome.status, TaskStatus::NeedsConfirm);
        assert!(executor.0.lock().expect("lock").is_empty());
    }

    #[tokio::test]
    async fn impossible_and_stale_stop_the_task() {
        let mut manipulator = ScriptedManipulator::new(vec![ManipulatorStep::impossible()]);
        let executor = RecordingExecutor::default();
        let mut frames = VecFrameSource::new(vec![frame("f1", 0)]);
        let outcome = run_task(
            "Click the missing button",
            Mode::Drive,
            &mut manipulator,
            &executor,
            &HeuristicDecider,
            &mut frames,
            5,
        )
        .await;
        assert_eq!(outcome.status, TaskStatus::Impossible);

        let mut manipulator =
            ScriptedManipulator::new(vec![click_step(), click_step(), click_step()]);
        let mut frames =
            VecFrameSource::new(vec![frame("same", 0), frame("same", 0), frame("same", 0)]);
        let outcome = run_task(
            "Click the Apply button",
            Mode::Drive,
            &mut manipulator,
            &executor,
            &HeuristicDecider,
            &mut frames,
            5,
        )
        .await;
        assert_eq!(outcome.status, TaskStatus::Blocked);
        assert_eq!(outcome.stale_frames, 2);
    }
}
