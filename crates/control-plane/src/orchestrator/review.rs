//! The cold review: a worker with read-only hands reads the diff and answers `OK` or `FAIL`.
//!
//! The review runs in its own worktree, based on the worker's branch, with a fresh context. The
//! engine refuses the review if it writes a single file, so "read-only" is checked, not promised.
//! A verdict the parse does not recognise never passes: silence is a failure.

use kepler_swarm_engine::AgentLaunch;

use super::orders::Order;

/// At most this many diff lines reach the reviewer. Beyond it the file list carries the rest.
pub const DIFF_LINE_CAP: usize = 800;

/// What a reviewer said. `notes` holds one `FAIL` line each.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewVerdict {
    pub ok: bool,
    pub notes: Vec<String>,
}

/// Reads the reviewer's answer. `OK` alone on a line passes; any `FAIL <file>:<line> <why>` fails.
/// An answer with neither is unrecognised, and an unrecognised answer must never pass a task.
pub fn parse_verdict(output: &str) -> Option<ReviewVerdict> {
    let mut saw_ok = false;
    let mut notes = Vec::new();
    for line in output.lines() {
        let line = line.trim();
        if line.eq_ignore_ascii_case("OK") {
            saw_ok = true;
        } else if let Some(rest) = line
            .strip_prefix("FAIL ")
            .or_else(|| line.strip_prefix("FAIL: "))
        {
            notes.push(rest.trim().to_string());
        }
    }
    if !notes.is_empty() {
        return Some(ReviewVerdict { ok: false, notes });
    }
    saw_ok.then_some(ReviewVerdict {
        ok: true,
        notes: Vec::new(),
    })
}

/// The reviewer receives the goal, the perimeter, the files the worker changed and the diff.
pub fn review_prompt(order: &Order, changed: &[String], diff: &str) -> String {
    let mut out = String::from(
        "You are the reviewer. You may read files and run read-only commands. \
         Do not edit, create or delete a single file.\n\n",
    );
    out.push_str(&format!("WORKER GOAL: {}\n", order.goal));
    out.push_str(&format!(
        "FILES THE WORKER WAS ALLOWED TO TOUCH: {}\n",
        order.files.join(", ")
    ));
    out.push_str(&format!(
        "FILES IT CHANGED: {}\n\nDIFF:\n{}\n\n",
        changed.join(", "),
        cap_lines(diff, DIFF_LINE_CAP)
    ));
    out.push_str(
        "Answer with one line only: `OK`, or one `FAIL <file>:<line> <why>` line for every \
         defect you can prove. Judge only what the diff shows.\n",
    );
    out
}

fn cap_lines(text: &str, max: usize) -> String {
    let mut lines: Vec<&str> = text.lines().collect();
    if lines.len() <= max {
        return text.to_string();
    }
    let dropped = lines.len() - max;
    lines.truncate(max);
    format!("{}\n... {dropped} more lines", lines.join("\n"))
}

/// The reviewer's launch: the worker's runtime, or `KEPLER_REVIEW_MODEL` (`runtime/model`) when
/// set, so a cold review can use a different model than the one that wrote the code.
pub fn reviewer_launch(
    worker: &AgentLaunch,
    model_line: Option<&str>,
) -> Result<AgentLaunch, String> {
    match model_line.map(str::trim).filter(|line| !line.is_empty()) {
        Some(line) => super::dispatch::launch_for_model(line),
        None => Ok(worker.clone()),
    }
}

/// A stable name for the reviewer, recorded on the review row.
pub fn reviewer_name(launch: &AgentLaunch) -> String {
    match launch.model.as_deref() {
        Some(model) if !model.is_empty() => format!("{}/{model}", launch.runtime),
        _ => format!("{}/default", launch.runtime),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn order() -> Order {
        Order {
            model: "opencode/a".to_string(),
            kind: "file".to_string(),
            files: vec!["src/a.rs".to_string()],
            read: Vec::new(),
            goal: "Add a greeting.".to_string(),
            steps: vec!["Write the greeting.".to_string()],
            check: vec!["It compiles.".to_string()],
            verify: Some("cargo check".to_string()),
            agent_id: None,
            role: None,
            vertical: None,
        }
    }

    #[test]
    fn ok_passes_and_every_fail_line_is_kept() {
        assert_eq!(
            parse_verdict("...\nOK\n"),
            Some(ReviewVerdict {
                ok: true,
                notes: Vec::new()
            })
        );
        let verdict =
            parse_verdict("FAIL src/a.rs:12 unwrap on None\nFAIL src/a.rs:20 dead code\n")
                .expect("verdict");
        assert!(!verdict.ok);
        assert_eq!(verdict.notes.len(), 2);
        assert_eq!(verdict.notes[0], "src/a.rs:12 unwrap on None");
    }

    #[test]
    fn a_reviewer_that_does_not_answer_never_passes() {
        assert_eq!(parse_verdict(""), None);
        assert_eq!(parse_verdict("I looked at it, seems fine."), None);
        assert_eq!(
            parse_verdict("OK, looks good to me"),
            None,
            "the answer must be exactly OK, not a sentence that starts with it"
        );
        assert!(parse_verdict("ok").is_some(), "case does not matter");
    }

    #[test]
    fn a_fail_wins_over_an_ok_in_the_same_answer() {
        let verdict = parse_verdict("OK\nFAIL src/a.rs:1 wrong\n").expect("verdict");
        assert!(!verdict.ok);
        assert_eq!(verdict.notes, vec!["src/a.rs:1 wrong".to_string()]);
    }

    #[test]
    fn the_prompt_carries_the_perimeter_the_changed_files_and_a_capped_diff() {
        let diff = "x\n".repeat(DIFF_LINE_CAP + 20);
        let prompt = review_prompt(&order(), &["src/a.rs".to_string()], &diff);
        assert!(prompt.contains("src/a.rs"));
        assert!(prompt.contains("Do not edit, create or delete a single file"));
        assert!(prompt.contains("more lines"), "long diff must be capped");
        assert!(prompt.contains("`OK`"));
    }

    #[test]
    fn the_reviewer_is_named_after_its_runtime_and_model() {
        let launch = AgentLaunch {
            runtime: "claude_code".to_string(),
            command: "claude".to_string(),
            base_args: Vec::new(),
            model: Some("sonnet".to_string()),
            fallbacks: Vec::new(),
            timeout_secs: None,
            env: Default::default(),
        };
        assert_eq!(reviewer_name(&launch), "claude_code/sonnet");
        assert_eq!(reviewer_launch(&launch, None).unwrap(), launch);
    }
}
