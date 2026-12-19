//! What is on the project's board right now: open cards and the latest runs with their tasks.
//!
//! Without this the Orchestrator plans blind: it cannot say what is blocked, what a worker finished
//! yesterday or that the card it is about to propose already exists. The block is facts only, bounded,
//! and read with the project's own id, so it never crosses into another project.

use std::collections::BTreeMap;

use sqlx::PgPool;
use uuid::Uuid;

/// Open cards listed in full. More than this is a backlog, and the counts say so.
const CARDS: i64 = 30;
/// Runs listed, newest first.
const RUNS: i64 = 5;
/// Tasks listed per run.
const TASKS_PER_RUN: usize = 12;
/// Characters of the whole block.
const BUDGET: usize = 6_000;

fn clip(text: &str, max: usize) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        flat
    } else {
        format!("{}…", flat.chars().take(max).collect::<String>())
    }
}

pub struct Card {
    pub key: String,
    pub title: String,
    pub status: String,
    pub priority: String,
}

pub struct RunLine {
    pub goal: String,
    pub status: String,
    pub tasks: Vec<(String, String)>,
}

/// The block appended to the Orchestrator's instructions, or `None` when there is nothing yet.
pub fn compose(counts: &[(String, i64)], cards: &[Card], runs: &[RunLine]) -> Option<String> {
    if counts.is_empty() && runs.is_empty() {
        return None;
    }
    let mut out = String::from(
        "# The board of this project, as it is now\nThese are facts read from the board. Do not \
         propose a card that is already here, and say plainly when something is blocked or failed.",
    );
    if !counts.is_empty() {
        let summary: Vec<String> = counts
            .iter()
            .map(|(status, n)| format!("{status} {n}"))
            .collect();
        out.push_str(&format!("\n\nCards: {}.", summary.join(", ")));
    }
    if !cards.is_empty() {
        out.push_str("\n\n## Open cards");
        for card in cards {
            out.push_str(&format!(
                "\n- {} [{}, {}] {}",
                card.key,
                card.status,
                card.priority,
                clip(&card.title, 120)
            ));
        }
    }
    if !runs.is_empty() {
        out.push_str("\n\n## Latest runs");
        for run in runs {
            out.push_str(&format!("\n- {}: {}", run.status, clip(&run.goal, 160)));
            for (title, status) in run.tasks.iter().take(TASKS_PER_RUN) {
                out.push_str(&format!("\n  - {status}: {}", clip(title, 120)));
            }
            if run.tasks.len() > TASKS_PER_RUN {
                out.push_str(&format!(
                    "\n  - …and {} more",
                    run.tasks.len() - TASKS_PER_RUN
                ));
            }
        }
    }
    Some(out.chars().take(BUDGET).collect())
}

/// The board of one project. A read that fails leaves the block out: the chat still answers.
pub async fn load(pool: &PgPool, project_id: Uuid) -> Option<String> {
    let counts: Vec<(String, i64)> = sqlx::query_as(
        "SELECT status, count(*) FROM project_task_cards \
         WHERE project_id = $1 AND status <> 'done' GROUP BY status ORDER BY status",
    )
    .bind(project_id)
    .fetch_all(pool)
    .await
    .map_err(|error| tracing::warn!(%error, "failed to count the board's cards"))
    .ok()?;

    let rows: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT key, title, status, priority FROM project_task_cards \
         WHERE project_id = $1 AND status <> 'done' \
         ORDER BY CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, \
                  seq DESC LIMIT $2",
    )
    .bind(project_id)
    .bind(CARDS)
    .fetch_all(pool)
    .await
    .map_err(|error| tracing::warn!(%error, "failed to read the board's cards"))
    .ok()?;
    let cards: Vec<Card> = rows
        .into_iter()
        .map(|(key, title, status, priority)| Card {
            key,
            title,
            status,
            priority,
        })
        .collect();

    let run_rows: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT id, goal, status FROM runs WHERE project_id = $1 \
         ORDER BY created_at DESC LIMIT $2",
    )
    .bind(project_id)
    .bind(RUNS)
    .fetch_all(pool)
    .await
    .map_err(|error| tracing::warn!(%error, "failed to read the project's runs"))
    .ok()?;
    let ids: Vec<Uuid> = run_rows.iter().map(|(id, _, _)| *id).collect();
    let task_rows: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT run_id, title, status FROM tasks WHERE run_id = ANY($1) ORDER BY created_at",
    )
    .bind(&ids)
    .fetch_all(pool)
    .await
    .map_err(|error| tracing::warn!(%error, "failed to read the runs' tasks"))
    .ok()?;
    let mut by_run: BTreeMap<Uuid, Vec<(String, String)>> = BTreeMap::new();
    for (run_id, title, status) in task_rows {
        by_run.entry(run_id).or_default().push((title, status));
    }
    let runs: Vec<RunLine> = run_rows
        .into_iter()
        .map(|(id, goal, status)| RunLine {
            goal,
            status,
            tasks: by_run.remove(&id).unwrap_or_default(),
        })
        .collect();

    compose(&counts, &cards, &runs)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(key: &str, title: &str, status: &str) -> Card {
        Card {
            key: key.into(),
            title: title.into(),
            status: status.into(),
            priority: "high".into(),
        }
    }

    #[test]
    fn an_empty_board_adds_nothing() {
        assert!(compose(&[], &[], &[]).is_none());
    }

    #[test]
    fn the_block_names_cards_runs_and_what_is_blocked() {
        let block = compose(
            &[("blocked".into(), 1), ("todo".into(), 2)],
            &[card("KEP-7", "Fix the login redirect", "blocked")],
            &[RunLine {
                goal: "Ship the login fix".into(),
                status: "running".into(),
                tasks: vec![("Write the test".into(), "done".into())],
            }],
        )
        .expect("block");
        assert!(block.contains("Cards: blocked 1, todo 2."));
        assert!(block.contains("- KEP-7 [blocked, high] Fix the login redirect"));
        assert!(block.contains("- running: Ship the login fix"));
        assert!(block.contains("  - done: Write the test"));
    }

    #[test]
    fn a_long_title_is_clipped_and_a_long_run_says_how_many_are_left() {
        let tasks: Vec<(String, String)> = (0..TASKS_PER_RUN + 3)
            .map(|n| (format!("task {n}"), "todo".to_string()))
            .collect();
        let block = compose(
            &[("todo".into(), 1)],
            &[card("KEP-1", &"word ".repeat(100), "todo")],
            &[RunLine {
                goal: "g".into(),
                status: "running".into(),
                tasks,
            }],
        )
        .expect("block");
        assert!(block.contains("…and 3 more"));
        assert!(block.contains('…'));
        assert!(block.chars().count() <= BUDGET);
    }

    /// The queries run against PostgreSQL, like the other database cases.
    #[tokio::test]
    async fn the_board_of_one_project_is_read_and_another_projects_is_not() {
        let Ok(url) = std::env::var("KEPLER_TEST_DATABASE_URL") else {
            eprintln!("KEPLER_TEST_DATABASE_URL is unset: skipping the board case");
            return;
        };
        let pool = sqlx::PgPool::connect(&url).await.expect("database");
        sqlx::migrate!("../../migrations")
            .run(&pool)
            .await
            .expect("migrations");

        let organization = Uuid::new_v4();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'board-test')")
            .bind(organization)
            .execute(&pool)
            .await
            .expect("organization");
        let user = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, status) \
             VALUES ($1, $2, 'test-hash', 'Board Test', 'active')",
        )
        .bind(user)
        .bind(format!("board-{user}@example.test"))
        .execute(&pool)
        .await
        .expect("user");
        let mut projects = Vec::new();
        for name in ["board-mine", "board-other"] {
            let id = Uuid::new_v4();
            sqlx::query("INSERT INTO projects (id, name, organization_id) VALUES ($1, $2, $3)")
                .bind(id)
                .bind(name)
                .bind(organization)
                .execute(&pool)
                .await
                .expect("project");
            projects.push(id);
        }
        let (mine, other) = (projects[0], projects[1]);
        for (project, title, status) in [
            (mine, "Mine: fix the login redirect", "blocked"),
            (mine, "Mine: write the docs", "todo"),
            (mine, "Mine: already shipped", "done"),
            (other, "Other: secret roadmap", "todo"),
        ] {
            sqlx::query(
                "INSERT INTO project_task_cards \
                 (organization_id, project_id, key, title, status, created_by) \
                 VALUES ($1, $2, $3, $4, $5, $6)",
            )
            .bind(organization)
            .bind(project)
            .bind(format!("T-{}", Uuid::new_v4().simple()))
            .bind(title)
            .bind(status)
            .bind(user)
            .execute(&pool)
            .await
            .expect("card");
        }
        let run = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO runs (id, project_id, goal, status) VALUES ($1, $2, $3, 'running')",
        )
        .bind(run)
        .bind(mine)
        .bind("Ship the login fix")
        .execute(&pool)
        .await
        .expect("run");
        sqlx::query(
            "INSERT INTO tasks (id, run_id, agent, title, status, acceptance_criteria) \
             VALUES ($1, $2, 'worker', 'Write the regression test', 'done', 'passes')",
        )
        .bind(Uuid::new_v4())
        .bind(run)
        .execute(&pool)
        .await
        .expect("task");

        let block = load(&pool, mine).await.expect("a board");
        assert!(block.contains("Cards: blocked 1, todo 1."), "{block}");
        assert!(block.contains("Mine: fix the login redirect"), "{block}");
        assert!(
            !block.contains("already shipped"),
            "done cards are left out"
        );
        assert!(!block.contains("secret roadmap"), "another project's card");
        assert!(block.contains("- running: Ship the login fix"), "{block}");
        assert!(
            block.contains("  - done: Write the regression test"),
            "{block}"
        );
    }
}
