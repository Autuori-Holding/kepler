//! Kepler Research Engine (K15, K16, K18).
//!
//! - K15: Reproducible baseline/candidate experiments with explicit metric direction,
//!   resource budgets, and keep/discard decisions (`karpathy/autoresearch`, MIT).
//! - K15b: Fixed evaluation contracts and append-only keep/discard/crash ledgers for
//!   autonomous experiment loops: the measurement command is declared once, arbiter files
//!   are digest-protected, and a missing metric is a crash rather than a fabricated number.
//! - K16: Deep Research evidence ledger with claim verification and conflict tracking.
//! - K18: Autonomous Experiment Lab gate ensuring tests pass before promotion.

use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::Write as _;
use std::path::{Component, Path};
use std::process::Stdio;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::process::Command;
use tokio::time::timeout;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum ResearchError {
    #[error("experiment metric name cannot be empty")]
    EmptyMetric,
    #[error("experiment working directory does not exist: {0}")]
    InvalidWorkingDir(String),
    #[error("command execution failed: {0}")]
    ExecutionFailed(String),
    #[error("experiment timed out after {0}s")]
    TimedOut(u64),
    #[error("metric `{0}` was not reported by the measurement command")]
    MetricMissing(String),
    #[error("the evaluation contract must declare a measurement command")]
    EmptyCommand,
    #[error("the evaluation contract must declare at least one arbiter path")]
    NoArbiter,
    #[error("arbiter path must stay inside the working directory: {0}")]
    InvalidArbiterPath(String),
    #[error("arbiter file is missing or unreadable: {0}")]
    ArbiterUnreadable(String),
    #[error("arbiter path is declared twice: {0}")]
    DuplicateArbiter(String),
    #[error("arbiter file was modified: {0}")]
    ArbiterModified(String),
    #[error("experiment ledger error: {0}")]
    LedgerIo(String),
    #[error("malformed experiment ledger row: {0}")]
    MalformedLedgerRow(String),
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MetricDirection {
    Minimize,
    Maximize,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExperimentDecision {
    Keep,
    Discard,
    BaselineRecorded,
    RejectedGateFailed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HardwareBudget {
    pub max_duration_secs: u64,
    pub max_ram_mb: Option<u64>,
    pub max_vram_mb: Option<u64>,
    pub allow_network: bool,
}

impl Default for HardwareBudget {
    fn default() -> Self {
        Self {
            max_duration_secs: 300,
            max_ram_mb: Some(8192),
            max_vram_mb: Some(8192),
            allow_network: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExperimentManifest {
    pub id: Uuid,
    pub title: String,
    pub hypothesis: String,
    pub metric_name: String,
    pub direction: MetricDirection,
    pub budget: HardwareBudget,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExperimentOutcome {
    pub experiment_id: Uuid,
    pub revision_label: String,
    pub metric_name: String,
    pub baseline_value: Option<f64>,
    pub candidate_value: f64,
    pub tests_passed: bool,
    pub duration_ms: u64,
    pub decision: ExperimentDecision,
    pub stdout_excerpt: String,
    pub recorded_at: DateTime<Utc>,
}

/// Status written to the append-only experiment ledger: an improved or first valid result is
/// kept, a valid result that did not improve is discarded, and a failed, timed-out, unmeasured
/// or arbiter-tampered attempt is a crash.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LedgerStatus {
    Keep,
    Discard,
    Crash,
}

impl LedgerStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            LedgerStatus::Keep => "keep",
            LedgerStatus::Discard => "discard",
            LedgerStatus::Crash => "crash",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "keep" => Some(LedgerStatus::Keep),
            "discard" => Some(LedgerStatus::Discard),
            "crash" => Some(LedgerStatus::Crash),
            _ => None,
        }
    }
}

/// Everything declared before the first attempt of an autonomous experiment loop.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvaluationContract {
    pub id: Uuid,
    pub title: String,
    pub hypothesis: String,
    pub metric_name: String,
    pub direction: MetricDirection,
    pub measurement_command: Vec<String>,
    pub arbiter_paths: Vec<String>,
    pub arbiter_sha256: BTreeMap<String, String>,
    pub budget: HardwareBudget,
    pub declared_at: DateTime<Utc>,
}

/// Input for declaring a contract; the digests are computed from the working directory.
#[derive(Debug, Clone)]
pub struct ContractDraft {
    pub id: Uuid,
    pub title: String,
    pub hypothesis: String,
    pub metric_name: String,
    pub direction: MetricDirection,
    pub measurement_command: Vec<String>,
    pub arbiter_paths: Vec<String>,
    pub budget: HardwareBudget,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContractAttemptOutcome {
    pub status: LedgerStatus,
    pub metric_name: String,
    pub baseline_value: Option<f64>,
    pub candidate_value: Option<f64>,
    pub duration_ms: u64,
    pub reason: String,
    pub stdout_excerpt: String,
    pub recorded_at: DateTime<Utc>,
}

pub fn evaluate_candidate(
    manifest: &ExperimentManifest,
    baseline_value: Option<f64>,
    candidate_value: f64,
    tests_passed: bool,
) -> ExperimentDecision {
    if !tests_passed {
        return ExperimentDecision::RejectedGateFailed;
    }
    let Some(base) = baseline_value else {
        return ExperimentDecision::BaselineRecorded;
    };
    let improved = match manifest.direction {
        MetricDirection::Minimize => candidate_value < base,
        MetricDirection::Maximize => candidate_value > base,
    };
    if improved {
        ExperimentDecision::Keep
    } else {
        ExperimentDecision::Discard
    }
}

pub async fn run_timed_benchmark(
    manifest: &ExperimentManifest,
    working_dir: &Path,
    program: &str,
    args: &[String],
    baseline_value: Option<f64>,
) -> Result<ExperimentOutcome, ResearchError> {
    if manifest.metric_name.trim().is_empty() {
        return Err(ResearchError::EmptyMetric);
    }
    if !working_dir.exists() || !working_dir.is_dir() {
        return Err(ResearchError::InvalidWorkingDir(
            working_dir.display().to_string(),
        ));
    }

    let start = Instant::now();
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(working_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // Sanitized env: never pass secrets into autonomous experiments.
    cmd.env_clear();
    if let Ok(path) = std::env::var("PATH") {
        cmd.env("PATH", path);
    }
    if let Ok(home) = std::env::var("HOME") {
        cmd.env("HOME", home);
    }

    let dur = Duration::from_secs(manifest.budget.max_duration_secs.max(1));
    let output = match timeout(dur, cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(err)) => return Err(ResearchError::ExecutionFailed(err.to_string())),
        Err(_) => return Err(ResearchError::TimedOut(manifest.budget.max_duration_secs)),
    };

    let elapsed_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
    let tests_passed = output.status.success();
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let candidate_value = parse_metric_from_output(&stdout, &manifest.metric_name)
        .ok_or_else(|| ResearchError::MetricMissing(manifest.metric_name.clone()))?;

    let decision = evaluate_candidate(manifest, baseline_value, candidate_value, tests_passed);

    Ok(ExperimentOutcome {
        experiment_id: manifest.id,
        revision_label: "candidate".into(),
        metric_name: manifest.metric_name.clone(),
        baseline_value,
        candidate_value,
        tests_passed,
        duration_ms: elapsed_ms,
        decision,
        stdout_excerpt: stdout.chars().take(1024).collect(),
        recorded_at: Utc::now(),
    })
}

fn parse_metric_from_output(stdout: &str, metric_name: &str) -> Option<f64> {
    let prefix = format!("{metric_name}=");
    for line in stdout.lines() {
        if let Some(rest) = line.trim().strip_prefix(&prefix) {
            if let Ok(val) = rest.trim().parse::<f64>() {
                return Some(val);
            }
        }
    }
    None
}

// --- K15b: Fixed evaluation contracts and append-only ledgers ---

fn is_safe_arbiter_path(relative: &str) -> bool {
    if relative.trim().is_empty() {
        return false;
    }
    let path = Path::new(relative);
    !path.is_absolute()
        && path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn arbiter_file_digest(
    working_directory: &Path,
    canonical_root: &Path,
    relative: &str,
) -> Result<String, ResearchError> {
    if !is_safe_arbiter_path(relative) {
        return Err(ResearchError::InvalidArbiterPath(relative.to_string()));
    }
    let canonical = std::fs::canonicalize(working_directory.join(relative))
        .map_err(|_| ResearchError::ArbiterUnreadable(relative.to_string()))?;
    if !canonical.starts_with(canonical_root) {
        return Err(ResearchError::InvalidArbiterPath(relative.to_string()));
    }
    if !canonical.is_file() {
        return Err(ResearchError::ArbiterUnreadable(relative.to_string()));
    }
    let bytes = std::fs::read(&canonical)
        .map_err(|_| ResearchError::ArbiterUnreadable(relative.to_string()))?;
    Ok(sha256_hex(&bytes))
}

/// Declares the contract once, before any attempt, hashing every arbiter file.
pub fn declare_evaluation_contract(
    working_directory: &Path,
    draft: ContractDraft,
) -> Result<EvaluationContract, ResearchError> {
    if draft.metric_name.trim().is_empty() {
        return Err(ResearchError::EmptyMetric);
    }
    if draft.measurement_command.is_empty() || draft.measurement_command[0].trim().is_empty() {
        return Err(ResearchError::EmptyCommand);
    }
    if draft.arbiter_paths.is_empty() {
        return Err(ResearchError::NoArbiter);
    }
    if !working_directory.exists() || !working_directory.is_dir() {
        return Err(ResearchError::InvalidWorkingDir(
            working_directory.display().to_string(),
        ));
    }
    let canonical_root = std::fs::canonicalize(working_directory)
        .map_err(|_| ResearchError::InvalidWorkingDir(working_directory.display().to_string()))?;
    let mut arbiter_paths = Vec::with_capacity(draft.arbiter_paths.len());
    let mut arbiter_sha256 = BTreeMap::new();
    for raw in &draft.arbiter_paths {
        let relative = raw.trim();
        if !is_safe_arbiter_path(relative) {
            return Err(ResearchError::InvalidArbiterPath(raw.clone()));
        }
        if arbiter_sha256.contains_key(relative) {
            return Err(ResearchError::DuplicateArbiter(raw.clone()));
        }
        let digest = arbiter_file_digest(working_directory, &canonical_root, relative)?;
        arbiter_sha256.insert(relative.to_string(), digest);
        arbiter_paths.push(relative.to_string());
    }
    Ok(EvaluationContract {
        id: draft.id,
        title: draft.title,
        hypothesis: draft.hypothesis,
        metric_name: draft.metric_name,
        direction: draft.direction,
        measurement_command: draft.measurement_command,
        arbiter_paths,
        arbiter_sha256,
        budget: draft.budget,
        declared_at: Utc::now(),
    })
}

fn check_arbiter(
    working_directory: &Path,
    contract: &EvaluationContract,
) -> Result<(), ResearchError> {
    if !working_directory.exists() || !working_directory.is_dir() {
        return Err(ResearchError::InvalidWorkingDir(
            working_directory.display().to_string(),
        ));
    }
    let canonical_root = std::fs::canonicalize(working_directory)
        .map_err(|_| ResearchError::InvalidWorkingDir(working_directory.display().to_string()))?;
    for (path, expected) in &contract.arbiter_sha256 {
        let actual = match arbiter_file_digest(working_directory, &canonical_root, path) {
            Ok(actual) => actual,
            Err(ResearchError::ArbiterUnreadable(_) | ResearchError::InvalidArbiterPath(_)) => {
                return Err(ResearchError::ArbiterModified(path.clone()))
            }
            Err(other) => return Err(other),
        };
        if &actual != expected {
            return Err(ResearchError::ArbiterModified(path.clone()));
        }
    }
    Ok(())
}

/// Re-checks every arbiter digest against the contract.
pub fn verify_arbiter(
    working_directory: &Path,
    contract: &EvaluationContract,
) -> Result<(), ResearchError> {
    check_arbiter(working_directory, contract)
}

fn crash_outcome(
    contract: &EvaluationContract,
    baseline_value: Option<f64>,
    duration_ms: u64,
    reason: String,
    stdout_excerpt: String,
) -> ContractAttemptOutcome {
    ContractAttemptOutcome {
        status: LedgerStatus::Crash,
        metric_name: contract.metric_name.clone(),
        baseline_value,
        candidate_value: None,
        duration_ms,
        reason,
        stdout_excerpt,
        recorded_at: Utc::now(),
    }
}

/// Runs one attempt under a fixed contract. The command comes only from the contract, the
/// arbiter is verified before and after the run, and any crash is returned as a ledger status
/// instead of an error so the caller appends it to the ledger.
pub async fn run_contract_attempt(
    contract: &EvaluationContract,
    working_directory: &Path,
    baseline_value: Option<f64>,
) -> ContractAttemptOutcome {
    if contract.measurement_command.is_empty() || contract.measurement_command[0].trim().is_empty()
    {
        return crash_outcome(
            contract,
            baseline_value,
            0,
            "invalid_contract: empty measurement_command".to_string(),
            String::new(),
        );
    }
    if let Err(error) = check_arbiter(working_directory, contract) {
        let reason = match error {
            ResearchError::ArbiterModified(path) => format!("arbiter_modified: {path}"),
            other => other.to_string(),
        };
        return crash_outcome(contract, baseline_value, 0, reason, String::new());
    }

    let program = &contract.measurement_command[0];
    let mut cmd = Command::new(program);
    cmd.args(&contract.measurement_command[1..])
        .current_dir(working_directory)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear();
    if let Ok(path) = std::env::var("PATH") {
        cmd.env("PATH", path);
    }
    if let Ok(home) = std::env::var("HOME") {
        cmd.env("HOME", home);
    }

    let started = Instant::now();
    let dur = Duration::from_secs(contract.budget.max_duration_secs.max(1));
    let output = match timeout(dur, cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(err)) => {
            let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            return crash_outcome(
                contract,
                baseline_value,
                elapsed,
                format!("execution_failed: {err}"),
                String::new(),
            );
        }
        Err(_) => {
            let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            return crash_outcome(
                contract,
                baseline_value,
                elapsed,
                "timeout".to_string(),
                String::new(),
            );
        }
    };
    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stdout_excerpt: String = stdout.chars().take(1024).collect();

    if let Err(error) = check_arbiter(working_directory, contract) {
        let reason = match error {
            ResearchError::ArbiterModified(path) => format!("arbiter_modified: {path}"),
            other => other.to_string(),
        };
        return crash_outcome(contract, baseline_value, elapsed_ms, reason, stdout_excerpt);
    }

    if !output.status.success() {
        let code = output
            .status
            .code()
            .map(|code| code.to_string())
            .unwrap_or_else(|| "signal".to_string());
        return crash_outcome(
            contract,
            baseline_value,
            elapsed_ms,
            format!("command_failed: exit={code}"),
            stdout_excerpt,
        );
    }

    let Some(candidate_value) = parse_metric_from_output(&stdout, &contract.metric_name) else {
        return crash_outcome(
            contract,
            baseline_value,
            elapsed_ms,
            "metric_missing".to_string(),
            stdout_excerpt,
        );
    };

    let (status, reason) = match baseline_value {
        None => (LedgerStatus::Keep, "baseline".to_string()),
        Some(base) => {
            let improved = match contract.direction {
                MetricDirection::Minimize => candidate_value < base,
                MetricDirection::Maximize => candidate_value > base,
            };
            if improved {
                (LedgerStatus::Keep, "improved".to_string())
            } else {
                (LedgerStatus::Discard, "not_improved".to_string())
            }
        }
    };

    ContractAttemptOutcome {
        status,
        metric_name: contract.metric_name.clone(),
        baseline_value,
        candidate_value: Some(candidate_value),
        duration_ms: elapsed_ms,
        reason,
        stdout_excerpt,
        recorded_at: Utc::now(),
    }
}

const LEDGER_HEADER: &str = "recorded_at\tcontract_id\tstatus\tmetric_name\tbaseline_value\tcandidate_value\tduration_ms\treason\tstdout_excerpt";

/// One append-only ledger row: keep, discard or crash for a fixed evaluation contract.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LedgerEntry {
    pub contract_id: Uuid,
    pub status: LedgerStatus,
    pub metric_name: String,
    pub baseline_value: Option<f64>,
    pub candidate_value: Option<f64>,
    pub duration_ms: u64,
    pub reason: String,
    pub stdout_excerpt: String,
    pub recorded_at: DateTime<Utc>,
}

impl LedgerEntry {
    pub fn from_outcome(contract_id: Uuid, outcome: &ContractAttemptOutcome) -> Self {
        Self {
            contract_id,
            status: outcome.status,
            metric_name: outcome.metric_name.clone(),
            baseline_value: outcome.baseline_value,
            candidate_value: outcome.candidate_value,
            duration_ms: outcome.duration_ms,
            reason: outcome.reason.clone(),
            stdout_excerpt: outcome.stdout_excerpt.clone(),
            recorded_at: outcome.recorded_at,
        }
    }
}

fn ledger_cell(value: &str) -> String {
    value.replace(['\t', '\r', '\n'], " ")
}

/// Appends one row to a TSV ledger file. Existing rows are never rewritten: the file is opened
/// in append mode and the header is written only when the file is still empty.
pub fn append_ledger_entry(path: &Path, entry: &LedgerEntry) -> Result<(), ResearchError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|error| ResearchError::LedgerIo(error.to_string()))?;
        }
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| ResearchError::LedgerIo(error.to_string()))?;
    let is_empty = file
        .metadata()
        .map_err(|error| ResearchError::LedgerIo(error.to_string()))?
        .len()
        == 0;
    if is_empty {
        file.write_all(format!("{LEDGER_HEADER}\n").as_bytes())
            .map_err(|error| ResearchError::LedgerIo(error.to_string()))?;
    }
    let line = format!(
        "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\n",
        entry.recorded_at.to_rfc3339(),
        entry.contract_id,
        entry.status.as_str(),
        ledger_cell(&entry.metric_name),
        entry
            .baseline_value
            .map(|value| value.to_string())
            .unwrap_or_default(),
        entry
            .candidate_value
            .map(|value| value.to_string())
            .unwrap_or_default(),
        entry.duration_ms,
        ledger_cell(&entry.reason),
        ledger_cell(&entry.stdout_excerpt),
    );
    file.write_all(line.as_bytes())
        .map_err(|error| ResearchError::LedgerIo(error.to_string()))?;
    file.flush()
        .map_err(|error| ResearchError::LedgerIo(error.to_string()))?;
    file.sync_data()
        .map_err(|error| ResearchError::LedgerIo(error.to_string()))?;
    Ok(())
}

fn parse_optional_f64(cell: &str, column: &str) -> Result<Option<f64>, ResearchError> {
    if cell.is_empty() {
        return Ok(None);
    }
    let value = cell
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite())
        .ok_or_else(|| ResearchError::MalformedLedgerRow(format!("invalid {column}: {cell}")))?;
    Ok(Some(value))
}

/// Reads the append-only ledger in file order.
pub fn read_ledger(path: &Path) -> Result<Vec<LedgerEntry>, ResearchError> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(ResearchError::LedgerIo(error.to_string())),
    };
    let mut lines = content.lines();
    let Some(header) = lines.next() else {
        return Ok(Vec::new());
    };
    if header != LEDGER_HEADER {
        return Err(ResearchError::MalformedLedgerRow("missing header".into()));
    }
    let mut entries = Vec::new();
    for (index, line) in lines.enumerate() {
        if line.is_empty() {
            continue;
        }
        let cells: Vec<&str> = line.split('\t').collect();
        if cells.len() != 9 {
            return Err(ResearchError::MalformedLedgerRow(format!(
                "line {}: expected 9 columns",
                index + 2
            )));
        }
        let recorded_at = DateTime::parse_from_rfc3339(cells[0])
            .map(|value| value.with_timezone(&Utc))
            .map_err(|error| {
                ResearchError::MalformedLedgerRow(format!("line {}: {error}", index + 2))
            })?;
        let contract_id = Uuid::parse_str(cells[1]).map_err(|error| {
            ResearchError::MalformedLedgerRow(format!("line {}: {error}", index + 2))
        })?;
        let status = LedgerStatus::parse(cells[2]).ok_or_else(|| {
            ResearchError::MalformedLedgerRow(format!("line {}: invalid status", index + 2))
        })?;
        let baseline_value = parse_optional_f64(cells[4], "baseline_value")?;
        let candidate_value = parse_optional_f64(cells[5], "candidate_value")?;
        let duration_ms = cells[6].parse::<u64>().map_err(|error| {
            ResearchError::MalformedLedgerRow(format!("line {}: {error}", index + 2))
        })?;
        entries.push(LedgerEntry {
            contract_id,
            status,
            metric_name: cells[3].to_string(),
            baseline_value,
            candidate_value,
            duration_ms,
            reason: cells[7].to_string(),
            stdout_excerpt: cells[8].to_string(),
            recorded_at,
        });
    }
    Ok(entries)
}

// --- K16: Deep Research Evidence Ledger ---

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VerificationStatus {
    Unverified,
    Verified,
    Conflicting,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResearchSource {
    pub id: Uuid,
    pub url_or_ref: String,
    pub published_at: Option<String>,
    pub acquired_at: DateTime<Utc>,
    pub excerpt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResearchClaim {
    pub id: Uuid,
    pub statement: String,
    pub source_ids: Vec<Uuid>,
    pub status: VerificationStatus,
    pub conflict_notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeepResearchReport {
    pub id: Uuid,
    pub topic: String,
    pub questions: Vec<String>,
    pub sources: Vec<ResearchSource>,
    pub claims: Vec<ResearchClaim>,
    pub provider_status: BTreeMap<String, String>,
    pub created_at: DateTime<Utc>,
}

pub fn verify_claim_against_sources(
    claim: &mut ResearchClaim,
    sources: &[ResearchSource],
    has_conflict: bool,
) {
    let valid_ids: std::collections::HashSet<Uuid> = sources.iter().map(|s| s.id).collect();
    let has_valid_source =
        !claim.source_ids.is_empty() && claim.source_ids.iter().all(|id| valid_ids.contains(id));

    if !has_valid_source {
        claim.status = VerificationStatus::Unverified;
        return;
    }
    claim.status = if has_conflict {
        VerificationStatus::Conflicting
    } else {
        VerificationStatus::Verified
    };
}

pub fn run_isolated_worktree_experiment(
    repo_root: &Path,
    manifest: &ExperimentManifest,
    program: &str,
    args: &[String],
    baseline_value: Option<f64>,
) -> Result<ExperimentOutcome, ResearchError> {
    if !repo_root.exists() || !repo_root.is_dir() {
        return Err(ResearchError::InvalidWorkingDir(
            repo_root.display().to_string(),
        ));
    }

    let wt_dir = std::env::temp_dir().join(format!("kepler-exp-wt-{}", manifest.id));
    let _ = std::fs::remove_dir_all(&wt_dir);

    let add_out = std::process::Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["worktree", "add", "--detach"])
        .arg(&wt_dir)
        .arg("HEAD")
        .output()
        .map_err(|e| ResearchError::ExecutionFailed(e.to_string()))?;

    if !add_out.status.success() {
        return Err(ResearchError::ExecutionFailed(
            String::from_utf8_lossy(&add_out.stderr).into_owned(),
        ));
    }

    let start = Instant::now();
    let mut cmd = std::process::Command::new(program);
    cmd.args(args)
        .current_dir(&wt_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear();
    if let Ok(path) = std::env::var("PATH") {
        cmd.env("PATH", path);
    }

    let exec_res = cmd.output();

    // Always clean up isolated worktree (rollback) without touching main.
    let _ = std::process::Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["worktree", "remove", "--force"])
        .arg(&wt_dir)
        .output();
    let _ = std::fs::remove_dir_all(&wt_dir);

    let out = exec_res.map_err(|e| ResearchError::ExecutionFailed(e.to_string()))?;
    let elapsed_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
    let tests_passed = out.status.success();
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let candidate_value = parse_metric_from_output(&stdout, &manifest.metric_name)
        .ok_or_else(|| ResearchError::MetricMissing(manifest.metric_name.clone()))?;
    let decision = evaluate_candidate(manifest, baseline_value, candidate_value, tests_passed);

    Ok(ExperimentOutcome {
        experiment_id: manifest.id,
        revision_label: "worktree-candidate".into(),
        metric_name: manifest.metric_name.clone(),
        baseline_value,
        candidate_value,
        tests_passed,
        duration_ms: elapsed_ms,
        decision,
        stdout_excerpt: stdout.chars().take(1024).collect(),
        recorded_at: Utc::now(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keep_discard_and_gate_rejection_are_deterministic() {
        let manifest = ExperimentManifest {
            id: Uuid::new_v4(),
            title: "Optimize latency".into(),
            hypothesis: "Reduce allocations".into(),
            metric_name: "latency_ms".into(),
            direction: MetricDirection::Minimize,
            budget: HardwareBudget::default(),
        };

        assert_eq!(
            evaluate_candidate(&manifest, None, 120.0, true),
            ExperimentDecision::BaselineRecorded
        );
        assert_eq!(
            evaluate_candidate(&manifest, Some(120.0), 95.0, true),
            ExperimentDecision::Keep
        );
        assert_eq!(
            evaluate_candidate(&manifest, Some(120.0), 140.0, true),
            ExperimentDecision::Discard
        );
        // Even if faster, broken tests are never promoted.
        assert_eq!(
            evaluate_candidate(&manifest, Some(120.0), 10.0, false),
            ExperimentDecision::RejectedGateFailed
        );
    }

    #[tokio::test]
    async fn executes_isolated_benchmark_and_parses_metric() {
        let manifest = ExperimentManifest {
            id: Uuid::new_v4(),
            title: "Parse metric".into(),
            hypothesis: "Benchmark echo".into(),
            metric_name: "latency_ms".into(),
            direction: MetricDirection::Minimize,
            budget: HardwareBudget::default(),
        };

        let out = run_timed_benchmark(
            &manifest,
            Path::new("/tmp"),
            "sh",
            &["-c".into(), "echo latency_ms=42.5".into()],
            Some(50.0),
        )
        .await
        .expect("run benchmark");

        assert!(out.tests_passed);
        assert_eq!(out.candidate_value, 42.5);
        assert_eq!(out.decision, ExperimentDecision::Keep);
    }

    #[test]
    fn verifies_deep_research_claims_against_real_sources() {
        let s1 = ResearchSource {
            id: Uuid::new_v4(),
            url_or_ref: "https://example.org/spec".into(),
            published_at: Some("2026-12-01".into()),
            acquired_at: Utc::now(),
            excerpt: "Latency improved by 20%".into(),
        };
        let mut verified_claim = ResearchClaim {
            id: Uuid::new_v4(),
            statement: "Latency improved".into(),
            source_ids: vec![s1.id],
            status: VerificationStatus::Unverified,
            conflict_notes: None,
        };
        verify_claim_against_sources(&mut verified_claim, std::slice::from_ref(&s1), false);
        assert_eq!(verified_claim.status, VerificationStatus::Verified);

        let mut unverified_claim = ResearchClaim {
            id: Uuid::new_v4(),
            statement: "Unsupported claim".into(),
            source_ids: vec![Uuid::new_v4()],
            status: VerificationStatus::Unverified,
            conflict_notes: None,
        };
        verify_claim_against_sources(&mut unverified_claim, std::slice::from_ref(&s1), false);
        assert_eq!(unverified_claim.status, VerificationStatus::Unverified);
    }

    #[test]
    fn runs_experiment_in_isolated_git_worktree_and_rolls_back() {
        let repo = std::env::temp_dir().join(format!("kepler-k18-repo-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&repo);
        std::fs::create_dir_all(&repo).unwrap();
        std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .arg("init")
            .output()
            .unwrap();
        std::fs::write(repo.join("README.md"), "baseline\n").unwrap();
        std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["add", "."])
            .output()
            .unwrap();
        std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args([
                "-c",
                "user.name=Kepler",
                "-c",
                "user.email=kepler@local",
                "commit",
                "-m",
                "init",
            ])
            .output()
            .unwrap();

        let manifest = ExperimentManifest {
            id: Uuid::new_v4(),
            title: "Worktree isolation".into(),
            hypothesis: "Clean rollback".into(),
            metric_name: "score".into(),
            direction: MetricDirection::Maximize,
            budget: HardwareBudget::default(),
        };

        let outcome = run_isolated_worktree_experiment(
            &repo,
            &manifest,
            "sh",
            &[
                "-c".into(),
                "touch candidate_only.txt && echo score=99.0".into(),
            ],
            Some(80.0),
        )
        .expect("worktree experiment");

        assert_eq!(outcome.decision, ExperimentDecision::Keep);
        assert!(!repo.join("candidate_only.txt").exists());
        let _ = std::fs::remove_dir_all(&repo);
    }

    fn unique_temp_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kepler-{label}-{}-{}",
            std::process::id(),
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn contract_draft() -> ContractDraft {
        ContractDraft {
            id: Uuid::new_v4(),
            title: "Fixed latency contract".into(),
            hypothesis: "A smaller latency is better".into(),
            metric_name: "latency".into(),
            direction: MetricDirection::Minimize,
            measurement_command: vec!["sh".into(), "bench.sh".into()],
            arbiter_paths: vec!["bench.sh".into()],
            budget: HardwareBudget {
                max_duration_secs: 10,
                ..HardwareBudget::default()
            },
        }
    }

    #[test]
    fn contract_hashes_the_arbiter_and_rejects_unsafe_declarations() {
        let dir = unique_temp_dir("contract-declare");
        std::fs::write(dir.join("bench.sh"), "printf 'latency=1\\n'\n").unwrap();

        let contract = declare_evaluation_contract(&dir, contract_draft()).expect("contract");
        assert_eq!(contract.measurement_command, vec!["sh", "bench.sh"]);
        assert_eq!(
            contract.arbiter_sha256.get("bench.sh"),
            Some(&sha256_hex(b"printf 'latency=1\\n'\n"))
        );
        verify_arbiter(&dir, &contract).expect("arbiter intact");

        let mut duplicate = contract_draft();
        duplicate.arbiter_paths = vec!["bench.sh".into(), "bench.sh".into()];
        assert!(matches!(
            declare_evaluation_contract(&dir, duplicate),
            Err(ResearchError::DuplicateArbiter(_))
        ));

        let mut escaping = contract_draft();
        escaping.arbiter_paths = vec!["../outside.sh".into()];
        assert!(matches!(
            declare_evaluation_contract(&dir, escaping),
            Err(ResearchError::InvalidArbiterPath(_))
        ));

        let mut no_arbiter = contract_draft();
        no_arbiter.arbiter_paths.clear();
        assert!(matches!(
            declare_evaluation_contract(&dir, no_arbiter),
            Err(ResearchError::NoArbiter)
        ));

        let mut no_command = contract_draft();
        no_command.measurement_command.clear();
        assert!(matches!(
            declare_evaluation_contract(&dir, no_command),
            Err(ResearchError::EmptyCommand)
        ));

        std::fs::write(dir.join("bench.sh"), "printf 'latency=2\\n'\n").unwrap();
        assert!(matches!(
            verify_arbiter(&dir, &contract),
            Err(ResearchError::ArbiterModified(path)) if path == "bench.sh"
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn contract_attempts_keep_discard_and_crash_in_an_append_only_ledger() {
        let dir = unique_temp_dir("contract-ledger");
        std::fs::write(
            dir.join("bench.sh"),
            "#!/bin/sh\nprintf 'latency=%s\\n' \"$(cat candidate.txt)\"\n",
        )
        .unwrap();
        std::fs::write(dir.join("candidate.txt"), "42\n").unwrap();
        let contract = declare_evaluation_contract(&dir, contract_draft()).expect("contract");
        let ledger_path = dir.join("ledger.tsv");

        let baseline = run_contract_attempt(&contract, &dir, None).await;
        assert_eq!(baseline.status, LedgerStatus::Keep);
        assert_eq!(baseline.reason, "baseline");
        assert_eq!(baseline.candidate_value, Some(42.0));
        append_ledger_entry(
            &ledger_path,
            &LedgerEntry::from_outcome(contract.id, &baseline),
        )
        .unwrap();

        let same = run_contract_attempt(&contract, &dir, baseline.candidate_value).await;
        assert_eq!(same.status, LedgerStatus::Discard);
        assert_eq!(same.reason, "not_improved");
        append_ledger_entry(&ledger_path, &LedgerEntry::from_outcome(contract.id, &same)).unwrap();

        std::fs::write(dir.join("candidate.txt"), "17\n").unwrap();
        let improved = run_contract_attempt(&contract, &dir, baseline.candidate_value).await;
        assert_eq!(improved.status, LedgerStatus::Keep);
        assert_eq!(improved.reason, "improved");
        assert_eq!(improved.candidate_value, Some(17.0));
        append_ledger_entry(
            &ledger_path,
            &LedgerEntry::from_outcome(contract.id, &improved),
        )
        .unwrap();

        std::fs::write(dir.join("candidate.txt"), "not-a-number\n").unwrap();
        let crashed = run_contract_attempt(&contract, &dir, improved.candidate_value).await;
        assert_eq!(crashed.status, LedgerStatus::Crash);
        assert_eq!(crashed.reason, "metric_missing");
        assert_eq!(crashed.candidate_value, None);
        append_ledger_entry(
            &ledger_path,
            &LedgerEntry::from_outcome(contract.id, &crashed),
        )
        .unwrap();

        let entries = read_ledger(&ledger_path).expect("ledger");
        assert_eq!(entries.len(), 4);
        assert_eq!(
            entries.iter().map(|entry| entry.status).collect::<Vec<_>>(),
            vec![
                LedgerStatus::Keep,
                LedgerStatus::Discard,
                LedgerStatus::Keep,
                LedgerStatus::Crash
            ]
        );
        assert_eq!(entries[0].reason, "baseline");
        assert_eq!(entries[1].reason, "not_improved");
        assert_eq!(entries[2].reason, "improved");
        assert_eq!(entries[3].reason, "metric_missing");

        let appended = run_contract_attempt(&contract, &dir, improved.candidate_value).await;
        append_ledger_entry(
            &ledger_path,
            &LedgerEntry::from_outcome(contract.id, &appended),
        )
        .unwrap();
        let after_append = read_ledger(&ledger_path).expect("ledger after append");
        assert_eq!(after_append.len(), 5);
        assert_eq!(&after_append[..4], &entries[..]);
        assert_eq!(
            std::fs::read_to_string(&ledger_path)
                .unwrap()
                .lines()
                .count(),
            6
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn contract_attempt_crashes_when_the_arbiter_is_modified() {
        let dir = unique_temp_dir("contract-arbiter");
        std::fs::write(dir.join("arbiter.txt"), "judge\n").unwrap();
        let mut draft = contract_draft();
        draft.measurement_command = vec![
            "sh".into(),
            "-c".into(),
            "echo tamper >> arbiter.txt; echo latency=10".into(),
        ];
        draft.arbiter_paths = vec!["arbiter.txt".into()];
        let contract = declare_evaluation_contract(&dir, draft).expect("contract");

        let outcome = run_contract_attempt(&contract, &dir, Some(50.0)).await;
        assert_eq!(outcome.status, LedgerStatus::Crash);
        assert_eq!(outcome.reason, "arbiter_modified: arbiter.txt");
        assert_eq!(outcome.candidate_value, None);

        let failed_dir = unique_temp_dir("contract-exit");
        std::fs::write(failed_dir.join("arbiter.txt"), "judge\n").unwrap();
        let mut failed_draft = contract_draft();
        failed_draft.measurement_command =
            vec!["sh".into(), "-c".into(), "echo latency=5; exit 3".into()];
        failed_draft.arbiter_paths = vec!["arbiter.txt".into()];
        let failed_contract =
            declare_evaluation_contract(&failed_dir, failed_draft).expect("contract");
        let failed = run_contract_attempt(&failed_contract, &failed_dir, Some(10.0)).await;
        assert_eq!(failed.status, LedgerStatus::Crash);
        assert_eq!(failed.reason, "command_failed: exit=3");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&failed_dir);
    }
}
