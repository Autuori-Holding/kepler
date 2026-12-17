//! The approved Brain notes an agent reads before it works.
//!
//! Only `active` notes are included: a draft is a proposal that no agent follows yet.
//! Fresh active mental models share the same total character budget.

use chrono::{DateTime, SecondsFormat, Utc};
use sqlx::PgPool;
use uuid::Uuid;

/// Characters of notes added to one prompt.
const BUDGET: usize = 6_000;
/// Characters kept from one note, so a long one cannot crowd out the others.
const NOTE_BUDGET: usize = 1_200;

#[derive(Debug, sqlx::FromRow)]
pub struct Note {
    pub scope: String,
    pub kind: String,
    pub title: String,
    pub content: String,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct MentalModelNote {
    pub scope: String,
    pub name: String,
    pub content: String,
    pub version: i32,
    pub last_refreshed_at: DateTime<Utc>,
}

/// The block appended to an agent's instructions, or `None` when there is nothing approved.
/// Notes arrive ordered from the general to the specific; those over the budget are counted.
pub fn compose(notes: &[Note]) -> Option<String> {
    compose_with_mental_models(notes, &[])
}

/// Composes approved notes and fresh active mental models inside the one prompt budget.
pub fn compose_with_mental_models(notes: &[Note], models: &[MentalModelNote]) -> Option<String> {
    if notes.is_empty() && models.is_empty() {
        return None;
    }
    let mut out = String::from(
        "# Brain notes approved for this work\nFollow them. When two disagree, the more specific \
         one wins: agent, then team, then project, then owner. A note never grants a permission.",
    );
    let mut used = 0;
    let mut left_out = 0;
    for note in notes {
        let mut body: String = note.content.trim().chars().take(NOTE_BUDGET).collect();
        if note.content.trim().chars().count() > NOTE_BUDGET {
            body.push('…');
        }
        let entry = format!(
            "\n\n## [{} · {}] {}\n{body}",
            note.scope,
            note.kind,
            note.title.trim()
        );
        let size = entry.chars().count();
        if used + size > BUDGET {
            left_out += 1;
            continue;
        }
        used += size;
        out.push_str(&entry);
    }
    if left_out > 0 {
        out.push_str(&format!(
            "\n\n({left_out} more approved notes did not fit.)"
        ));
    }
    if !models.is_empty() {
        out.push_str("\n\n## Fresh mental models");
    }
    let mut models_left_out = 0;
    for model in models {
        let mut body: String = model.content.trim().chars().take(NOTE_BUDGET).collect();
        if model.content.trim().chars().count() > NOTE_BUDGET {
            body.push('…');
        }
        let refreshed = model
            .last_refreshed_at
            .to_rfc3339_opts(SecondsFormat::Secs, true);
        let entry = format!(
            "\n\n### [{} · mental model · fresh · v{} · refreshed {}] {}\n{body}",
            model.scope,
            model.version,
            refreshed,
            model.name.trim()
        );
        let size = entry.chars().count();
        if used + size > BUDGET {
            models_left_out += 1;
            continue;
        }
        used += size;
        out.push_str(&entry);
    }
    if models_left_out > 0 {
        out.push_str(&format!(
            "\n\n({models_left_out} more mental models did not fit.)"
        ));
    }
    Some(out)
}

/// Owner, project and team notes of the project, plus the agent's own when one is named.
/// Fresh active mental models in the same scope are injected with their freshness stamp.
/// A read failure is logged and leaves the prompt as it was: it must not stop the work.
pub async fn load(pool: &PgPool, project_id: Uuid, agent_id: Option<Uuid>) -> Option<String> {
    let notes: Vec<Note> = sqlx::query_as(
        "SELECT scope, kind, title, content FROM scoped_brain_entries \
         WHERE organization_id = (SELECT organization_id FROM projects WHERE id = $1) \
           AND status = 'active' \
           AND (scope = 'organization' \
             OR scope = 'owner' \
             OR (scope = 'project' AND project_id = $1) \
             OR (scope = 'team' AND team_id = (SELECT id FROM project_teams WHERE project_id = $1)) \
             OR (scope = 'agent' AND agent_id = $2)) \
         ORDER BY array_position(ARRAY['organization', 'owner', 'project', 'team', 'agent'], scope), \
                  updated_at DESC, id \
         LIMIT 100",
    )
    .bind(project_id)
    .bind(agent_id)
    .fetch_all(pool)
    .await
    .map_err(|error| tracing::warn!(%error, "failed to read the Brain notes"))
    .ok()?;
    let organization_id: Option<Uuid> =
        sqlx::query_scalar("SELECT organization_id FROM projects WHERE id = $1")
            .bind(project_id)
            .fetch_optional(pool)
            .await
            .ok()
            .flatten();
    let organization_id = organization_id?;
    let visibility = crate::brain::recall::RecallVisibility {
        privileged: false,
        accessible: std::collections::HashSet::new(),
    };
    let watermark = crate::brain::recall::memory_watermark(
        pool,
        organization_id,
        Some(project_id),
        agent_id,
        &visibility,
    )
    .await
    .map_err(|error| tracing::warn!(%error, "failed to read the Brain memory watermark"))
    .ok()?;
    let models: Vec<MentalModelNote> = sqlx::query_as(
        "SELECT scope, name, content, version, last_refreshed_at \
         FROM brain_mental_models m \
         WHERE m.organization_id = $4 \
           AND m.status = 'active' \
           AND (m.scope = 'organization' \
             OR m.scope = 'owner' \
             OR (m.scope = 'project' AND m.project_id = $1) \
             OR (m.scope = 'team' AND m.team_id = (SELECT id FROM project_teams WHERE project_id = $1)) \
             OR (m.scope = 'agent' AND m.agent_id = $2)) \
           AND ($3::timestamptz IS NULL \
                OR (m.last_memory_seen_at IS NOT NULL AND m.last_memory_seen_at >= $3::timestamptz)) \
         ORDER BY array_position(ARRAY['organization', 'owner', 'project', 'team', 'agent'], m.scope), \
                  m.last_refreshed_at DESC, m.id \
         LIMIT 20",
    )
    .bind(project_id)
    .bind(agent_id)
    .bind(watermark)
    .bind(organization_id)
    .fetch_all(pool)
    .await
    .map_err(|error| tracing::warn!(%error, "failed to read the Brain mental models"))
    .ok()?;
    compose_with_mental_models(&notes, &models)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(scope: &str, title: &str, content: &str) -> Note {
        Note {
            scope: scope.to_string(),
            kind: "standard".to_string(),
            title: title.to_string(),
            content: content.to_string(),
        }
    }

    #[test]
    fn nothing_approved_adds_nothing() {
        assert!(compose(&[]).is_none());
    }

    #[test]
    fn a_long_note_is_cut_and_the_overflow_is_counted() {
        let notes: Vec<Note> = (0..8)
            .map(|i| note("project", &format!("n{i}"), &"x".repeat(3_000)))
            .collect();
        let text = compose(&notes).expect("block");
        assert!(text.contains("] n0\n") && text.contains('…'));
        assert!(text.contains("more approved notes did not fit"));
        assert!(text.chars().count() < BUDGET + 500);
    }

    #[test]
    fn mental_models_share_the_prompt_budget_and_show_freshness() {
        let notes = vec![note("project", "rule", "body")];
        let model = MentalModelNote {
            scope: "project".to_string(),
            name: "Service map".to_string(),
            content: "The API calls the worker.".to_string(),
            version: 2,
            last_refreshed_at: DateTime::parse_from_rfc3339("2026-12-17T10:00:00Z")
                .expect("timestamp")
                .with_timezone(&Utc),
        };
        let text = compose_with_mental_models(&notes, &[model]).expect("block");
        assert!(text.contains("Fresh mental models"));
        assert!(text.contains("Service map"));
        assert!(text.contains("mental model · fresh · v2"));
        assert!(text.chars().count() <= BUDGET + 100);
    }

    /// Needs PostgreSQL: `KEPLER_TEST_DATABASE_URL` pointing at a throwaway database.
    #[tokio::test]
    async fn only_active_notes_of_this_project_reach_the_prompt() {
        let Ok(url) = std::env::var("KEPLER_TEST_DATABASE_URL") else {
            eprintln!("KEPLER_TEST_DATABASE_URL is unset: skipping the PostgreSQL note case");
            return;
        };
        let pool = sqlx::PgPool::connect(&url).await.expect("test database");
        sqlx::migrate!("../../migrations")
            .run(&pool)
            .await
            .expect("migrations");

        let organization = Uuid::new_v4();
        let project = Uuid::new_v4();
        let other = Uuid::new_v4();
        let user = Uuid::new_v4();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(organization)
            .bind("brain-prompt-test")
            .execute(&pool)
            .await
            .expect("organization");
        sqlx::query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'x')")
            .bind(user)
            .bind(format!("{user}@example.invalid"))
            .execute(&pool)
            .await
            .expect("user");
        for id in [project, other] {
            sqlx::query("INSERT INTO projects (id, name, organization_id) VALUES ($1, $2, $3)")
                .bind(id)
                .bind(format!("brain-prompt-{id}"))
                .bind(organization)
                .execute(&pool)
                .await
                .expect("project");
        }
        for (scope, owner, target, title, status) in [
            ("owner", Some(user), None, "owner rule", "active"),
            ("project", None, Some(project), "project rule", "active"),
            ("project", None, Some(project), "still a draft", "draft"),
            ("project", None, Some(other), "other project", "active"),
        ] {
            sqlx::query(
                "INSERT INTO scoped_brain_entries (id, organization_id, scope, owner_user_id, \
                 project_id, kind, title, content, status, created_by, updated_by) \
                 VALUES ($1, $2, $3, $4, $5, 'standard', $6, 'body', $7, $8, $8)",
            )
            .bind(Uuid::new_v4())
            .bind(organization)
            .bind(scope)
            .bind(owner)
            .bind(target)
            .bind(title)
            .bind(status)
            .bind(user)
            .execute(&pool)
            .await
            .expect("note");
        }

        let text = load(&pool, project, None).await.expect("block");
        let owner = text.find("owner rule").expect("owner note");
        assert!(owner < text.find("project rule").expect("project note"));
        assert!(!text.contains("still a draft"));
        assert!(!text.contains("other project"));
    }
}
