use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Run {
    pub id: Uuid,
    pub project_id: Uuid,
    pub goal: String,
    pub status: String,
    pub current_round: u32,
    /// The team version this run pinned at creation. A later roster change never reaches it.
    pub team_version_id: Option<Uuid>,
    /// Budget held in integer cents. A gate on money cannot be a float.
    pub budget_reserved_cents: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Task {
    pub id: Uuid,
    pub run_id: Uuid,
    pub agent: String,
    pub title: String,
    pub status: String,
    pub depends_on: Vec<Uuid>,
    pub acceptance_criteria: String,
    pub result_summary: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub priority: i32,
    /// Evidence taxonomy: the plan exists and has not started running.
    #[serde(rename = "planNotRun")]
    pub plan_not_run: bool,
    /// Evidence taxonomy: a worker reported the code done, with or without verified tests.
    #[serde(rename = "codeReportedDone")]
    pub code_reported_done: bool,
    /// Evidence taxonomy: a verification or test run passed and is recorded as evidence.
    #[serde(rename = "testVerified")]
    pub test_verified: bool,
}

/// The statuses a memory may hold. `draft` is what the API writes; `approved` is what the
/// Brain may learn from; `rejected` keeps the text without trusting it.
pub const MEMORY_STATUSES: [&str; 3] = ["draft", "approved", "rejected"];

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Memory {
    pub id: Uuid,
    pub project_id: Uuid,
    pub agent: String,
    pub kind: String,
    pub title: String,
    pub content: String,
    pub importance: u8,
    /// One of `MEMORY_STATUSES`.
    pub status: String,
    /// Starts at 1 and grows by one at every governance change.
    pub version: i32,
    pub reviewer: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SwarmEvent {
    pub id: u64,
    pub run_id: Uuid,
    pub agent: String,
    pub kind: String,
    #[schema(value_type = Object)]
    pub payload: Value,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct EvidenceRecord {
    pub id: Uuid,
    pub task_id: Uuid,
    pub run_id: Uuid,
    pub commit_sha: String,
    pub commands: Vec<String>,
    pub exit_codes: Vec<i32>,
    pub test_report: String,
    pub artifact_url: Option<String>,
    pub passed: bool,
    pub created_at: DateTime<Utc>,
}

/// A read-only reviewer's verdict on one task.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TaskReview {
    pub id: Uuid,
    pub task_id: Uuid,
    pub run_id: Uuid,
    pub reviewer: String,
    /// The team member who reviewed, when the reviewer came from the pinned roster.
    pub reviewer_member_id: Option<Uuid>,
    /// `ok` or `fail`.
    pub verdict: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewer_model: Option<String>,
    pub notes: String,
    /// The files the worker changed, as the reviewer saw them. The lesson effect uses this to count
    /// reviews that actually touched a lesson's file.
    pub files: Vec<String>,
    pub created_at: DateTime<Utc>,
}

/// What the database says about a task's evidence and its latest review.
#[derive(Debug, Clone, Copy)]
pub struct CompletionGate {
    pub passing_evidence: bool,
    pub latest_review_ok: bool,
}

/// A task may be marked done only with passing evidence and an OK review from a reviewer.
pub fn may_complete(gate: &CompletionGate) -> bool {
    gate.passing_evidence && gate.latest_review_ok
}

/// `true` when a memory may hold this status. The database check constraint allows the same
/// three values; the helper lets the store reject a bad status before touching Postgres.
pub fn memory_status_is_valid(status: &str) -> bool {
    MEMORY_STATUSES.contains(&status)
}

/// A governance change bumps the version by exactly one.
pub fn next_memory_version(version: i32) -> i32 {
    version + 1
}

/// First-attempt verification results of the worker tasks of one model in one project.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct ModelPassRate {
    /// Worker model label (`runtime/model`) recorded for the task's first attempt.
    pub model: String,
    pub tasks: u64,
    pub passed_first_attempt: u64,
    /// `passed_first_attempt / tasks`; zero when the model has no finished task yet.
    pub pass_rate: f64,
    pub verify_passed: u64,
    pub average_attempts: f64,
    pub total_seconds: f64,
    pub average_seconds: f64,
    /// Sum of known task costs; `None` when no task reported a cost.
    pub total_cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct ProjectModelStats {
    pub project_id: Uuid,
    pub models: Vec<ModelPassRate>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct AgentNode {
    pub agent: String,
    pub tasks: Vec<Task>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct RunNode {
    pub run: Run,
    pub agents: Vec<AgentNode>,
    pub event_count: usize,
    pub memory_count: usize,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct ProjectTree {
    pub project_id: Uuid,
    pub runs: Vec<RunNode>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn done_needs_evidence_and_a_review_ok() {
        assert!(may_complete(&CompletionGate {
            passing_evidence: true,
            latest_review_ok: true,
        }));
        assert!(!may_complete(&CompletionGate {
            passing_evidence: true,
            latest_review_ok: false,
        }));
        assert!(!may_complete(&CompletionGate {
            passing_evidence: false,
            latest_review_ok: true,
        }));
    }

    #[test]
    fn the_three_memory_statuses_are_allowed() {
        for status in ["draft", "approved", "rejected"] {
            assert!(
                memory_status_is_valid(status),
                "{status} must be a memory status"
            );
        }
    }

    #[test]
    fn any_other_memory_status_is_rejected() {
        for status in ["verified", "accepted", "APPROVED", "", "draft "] {
            assert!(
                !memory_status_is_valid(status),
                "{status:?} must not be a memory status"
            );
        }
    }

    #[test]
    fn a_governance_change_bumps_the_version_by_one() {
        assert_eq!(next_memory_version(1), 2);
        assert_eq!(next_memory_version(7), 8);
    }
}
