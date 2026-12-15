//! The approved Brain notes an agent reads before it works.
//!
//! Only `active` notes are included: a draft is a proposal that no agent follows yet.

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

/// The block appended to an agent's instructions, or `None` when there is nothing approved.
/// Notes arrive ordered from the general to the specific; those over the budget are counted.
pub fn compose(notes: &[Note]) -> Option<String> {
    if notes.is_empty() {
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
    Some(out)
}

/// Owner, project and team notes of the project, plus the agent's own when one is named.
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
    compose(&notes)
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
