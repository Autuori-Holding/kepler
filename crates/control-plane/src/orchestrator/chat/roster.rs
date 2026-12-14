//! Who the Orchestrator may give an order to: the project's current team, as it is today.

use sqlx::PgPool;
use uuid::Uuid;

/// Members listed in the prompt. A larger team is not a team one plan can use.
const LISTED: usize = 30;

/// The block appended to the Orchestrator's instructions, or `None` without workers.
pub fn compose(workers: &[(String, String)]) -> Option<String> {
    if workers.is_empty() {
        return None;
    }
    let mut out = String::from(
        "# The team of this project\nIn an order's `vertical:` line use one of these keys, and no \
         other. They replace any list of verticals given above.",
    );
    for (key, name) in workers.iter().take(LISTED) {
        out.push_str(&format!("\n- {key}: {name}"));
    }
    Some(out)
}

/// The workers of the project's current team version that carry a `vertical` key.
pub async fn load(pool: &PgPool, project_id: Uuid) -> Option<String> {
    let workers: Vec<(String, String)> = sqlx::query_as(
        "SELECT m.vertical, a.name FROM project_teams t \
         JOIN team_versions v ON v.team_id = t.id AND v.version = t.current_version \
         JOIN team_members m ON m.team_version_id = v.id \
         JOIN agent_registrations a ON a.id = m.agent_id \
         WHERE t.project_id = $1 AND m.role = 'worker' AND m.vertical IS NOT NULL AND a.enabled \
         ORDER BY a.name",
    )
    .bind(project_id)
    .fetch_all(pool)
    .await
    .map_err(|error| tracing::warn!(%error, "failed to read the project's team"))
    .ok()?;
    compose(&workers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_team_is_listed_by_key_and_an_empty_one_adds_nothing() {
        assert!(compose(&[]).is_none());
        let text = compose(&[("catalog-game-designer".into(), "Game Designer".into())]);
        assert!(text
            .expect("block")
            .contains("\n- catalog-game-designer: Game Designer"));
    }
}
