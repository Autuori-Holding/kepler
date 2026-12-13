use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Row, Transaction};
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

const ENTRY_COLUMNS: &str = "id, organization_id, scope, owner_user_id, team_id, project_id, agent_id, kind, title, content, tags, status, version, source_entry_id, created_by, updated_by, created_at, updated_at";

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct ScopedBrainEntry {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub scope: String,
    pub scope_id: Uuid,
    pub kind: String,
    pub title: String,
    pub content: String,
    pub tags: Vec<String>,
    pub status: String,
    pub version: i32,
    pub source_entry_id: Option<Uuid>,
    pub created_by: Uuid,
    pub updated_by: Uuid,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct ScopedBrainEntryVersion {
    pub entry_id: Uuid,
    pub version: i32,
    pub title: String,
    pub content: String,
    pub tags: Vec<String>,
    pub status: String,
    pub source_entry_id: Option<Uuid>,
    pub created_by: Uuid,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct BrainScopeTarget {
    pub scope: String,
    pub owner_user_id: Option<Uuid>,
    pub team_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub agent_id: Option<Uuid>,
}

impl BrainScopeTarget {
    fn is_valid(&self) -> bool {
        matches!(
            (
                self.scope.as_str(),
                self.owner_user_id.is_some(),
                self.team_id.is_some(),
                self.project_id.is_some(),
                self.agent_id.is_some()
            ),
            ("owner", true, false, false, false)
                | ("team", false, true, false, false)
                | ("project", false, false, true, false)
                | ("agent", false, false, false, true)
        )
    }
}

#[derive(Debug, Clone)]
pub struct ScopedBrainEntryDraft {
    pub kind: String,
    pub title: String,
    pub content: String,
    pub tags: Vec<String>,
    pub source_entry_id: Option<Uuid>,
    pub actor_id: Uuid,
}

#[derive(Debug, Clone, Default)]
pub struct ScopedBrainEntryPatch {
    pub title: Option<String>,
    pub content: Option<String>,
    pub tags: Option<Vec<String>>,
    pub status: Option<String>,
    pub actor_id: Uuid,
    pub can_manage: bool,
}

#[derive(Debug, thiserror::Error)]
#[error("member can modify only their own draft Brain entries")]
pub struct ScopedBrainEditForbidden;


#[derive(Debug, Deserialize, ToSchema)]
pub struct CreateScopedBrainEntryPayload {
    pub scope: String,
    /// Omit for the private owner scope. Required for team, project and agent scopes.
    pub scope_id: Option<Uuid>,
    pub kind: String,
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Deserialize, IntoParams, ToSchema)]
pub struct ScopedBrainEntryQuery {
    pub scope: String,
    pub scope_id: Option<Uuid>,
    pub q: Option<String>,
    pub status: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct UpdateScopedBrainEntryPayload {
    pub title: Option<String>,
    pub content: Option<String>,
    pub tags: Option<Vec<String>>,
    /// Draft entries can be activated or archived by an owner/admin.
    pub status: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PromoteScopedBrainEntryPayload {
    pub target_scope: String,
    /// Target team id for owner -> team, and target agent id for project -> agent.
    /// Team -> project resolves to the project's only project team.
    pub target_id: Option<Uuid>,
}

#[derive(Clone)]
pub struct ScopedBrainStore {
    pool: PgPool,
}

impl ScopedBrainStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn create(
        &self,
        organization_id: Uuid,
        target: &BrainScopeTarget,
        draft: ScopedBrainEntryDraft,
    ) -> anyhow::Result<ScopedBrainEntry> {
        if !target.is_valid() {
            anyhow::bail!("Brain scope target is invalid");
        }
        let ScopedBrainEntryDraft {
            kind,
            title,
            content,
            tags,
            source_entry_id,
            actor_id,
        } = draft;
        let now = Utc::now();
        let tags_json = serde_json::to_value(&tags)?;
        let mut tx = self.pool.begin().await?;
        let sql = format!(
            "INSERT INTO scoped_brain_entries
             (id, organization_id, scope, owner_user_id, team_id, project_id, agent_id,
              kind, title, content, tags, status, version, source_entry_id,
              created_by, updated_by, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'draft', 1, $12, $13, $13, $14, $14)
             RETURNING {ENTRY_COLUMNS}"
        );
        let row = sqlx::query(&sql)
            .bind(Uuid::new_v4())
            .bind(organization_id)
            .bind(&target.scope)
            .bind(target.owner_user_id)
            .bind(target.team_id)
            .bind(target.project_id)
            .bind(target.agent_id)
            .bind(&kind)
            .bind(title)
            .bind(content)
            .bind(tags_json)
            .bind(source_entry_id)
            .bind(actor_id)
            .bind(now)
            .fetch_one(&mut *tx)
            .await?;
        let entry = map_entry(row)?;
        insert_version(&mut tx, &entry).await?;
        tx.commit().await?;
        Ok(entry)
    }

    pub async fn get(
        &self,
        organization_id: Uuid,
        entry_id: Uuid,
    ) -> anyhow::Result<Option<ScopedBrainEntry>> {
        let sql = format!(
            "SELECT {ENTRY_COLUMNS} FROM scoped_brain_entries WHERE organization_id = $1 AND id = $2"
        );
        let row = sqlx::query(&sql)
            .bind(organization_id)
            .bind(entry_id)
            .fetch_optional(&self.pool)
            .await?;
        row.map(map_entry).transpose()
    }

    pub async fn list(
        &self,
        organization_id: Uuid,
        target: &BrainScopeTarget,
        query: Option<String>,
        status: Option<String>,
    ) -> anyhow::Result<Vec<ScopedBrainEntry>> {
        if !target.is_valid() {
            anyhow::bail!("Brain scope target is invalid");
        }
        let pattern = format!("%{}%", query.unwrap_or_default());
        let sql = format!(
            "SELECT {ENTRY_COLUMNS} FROM scoped_brain_entries
             WHERE organization_id = $1
               AND scope = $2
               AND (($2 = 'owner' AND owner_user_id = $3)
                 OR ($2 = 'team' AND team_id = $4)
                 OR ($2 = 'project' AND project_id = $5)
                 OR ($2 = 'agent' AND agent_id = $6))
               AND ($7::text IS NULL OR status = $7)
               AND ($8 = '%%' OR title ILIKE $8 OR content ILIKE $8 OR tags::text ILIKE $8)
             ORDER BY updated_at DESC, id DESC"
        );
        let rows = sqlx::query(&sql)
            .bind(organization_id)
            .bind(&target.scope)
            .bind(target.owner_user_id)
            .bind(target.team_id)
            .bind(target.project_id)
            .bind(target.agent_id)
            .bind(status)
            .bind(pattern)
            .fetch_all(&self.pool)
            .await?;
        rows.into_iter().map(map_entry).collect()
    }

    pub async fn list_versions(
        &self,
        organization_id: Uuid,
        entry_id: Uuid,
    ) -> anyhow::Result<Vec<ScopedBrainEntryVersion>> {
        let rows = sqlx::query(
            "SELECT v.entry_id, v.version, v.title, v.content, v.tags, v.status,
                    v.source_entry_id, v.created_by, v.created_at
             FROM scoped_brain_entry_versions v
             JOIN scoped_brain_entries e ON e.id = v.entry_id
             WHERE e.organization_id = $1 AND e.id = $2
             ORDER BY v.version DESC",
        )
        .bind(organization_id)
        .bind(entry_id)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter().map(map_version).collect()
    }

    pub async fn update(
        &self,
        organization_id: Uuid,
        entry_id: Uuid,
        patch: ScopedBrainEntryPatch,
    ) -> anyhow::Result<Option<ScopedBrainEntry>> {
        let ScopedBrainEntryPatch {
            title,
            content,
            tags,
            status,
            actor_id,
            can_manage,
        } = patch;
        let mut tx = self.pool.begin().await?;
        let sql = format!(
            "SELECT {ENTRY_COLUMNS} FROM scoped_brain_entries
             WHERE organization_id = $1 AND id = $2 FOR UPDATE"
        );
        let Some(row) = sqlx::query(&sql)
            .bind(organization_id)
            .bind(entry_id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.rollback().await?;
            return Ok(None);
        };
        let current = map_entry(row)?;
        // Re-check the member's draft ownership after locking the row. The API-level preflight
        // check is useful for fast feedback, but must not be the only guard: an owner may activate
        // the entry between that check and this transaction's SELECT ... FOR UPDATE.
        let forbidden_status_change =
            status.as_deref().is_some_and(|next| next != "archived");
        if !can_manage
            && (current.status != "draft"
                || current.created_by != actor_id
                || forbidden_status_change)
        {
            return Err(ScopedBrainEditForbidden.into());
        }
        let next_title = title.unwrap_or_else(|| current.title.clone());
        let next_content = content.unwrap_or_else(|| current.content.clone());
        let next_tags = tags.unwrap_or_else(|| current.tags.clone());
        let next_status = status.unwrap_or_else(|| current.status.clone());
        let next_version = current
            .version
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("Brain entry version limit reached"))?;
        let now = Utc::now();

        sqlx::query(
            "UPDATE scoped_brain_entries
             SET title = $1, content = $2, tags = $3, status = $4,
                 version = $5, updated_by = $6, updated_at = $7
             WHERE id = $8 AND organization_id = $9",
        )
        .bind(&next_title)
        .bind(&next_content)
        .bind(serde_json::to_value(&next_tags)?)
        .bind(&next_status)
        .bind(next_version)
        .bind(actor_id)
        .bind(now)
        .bind(entry_id)
        .bind(organization_id)
        .execute(&mut *tx)
        .await?;

        let updated = ScopedBrainEntry {
            title: next_title,
            content: next_content,
            tags: next_tags,
            status: next_status,
            version: next_version,
            updated_by: actor_id,
            updated_at: now,
            ..current
        };
        insert_version(&mut tx, &updated).await?;
        tx.commit().await?;
        Ok(Some(updated))
    }

    /// Archives rather than physically deleting a Brain entry. The history remains queryable.
    pub async fn archive(
        &self,
        organization_id: Uuid,
        entry_id: Uuid,
        actor_id: Uuid,
        can_manage: bool,
    ) -> anyhow::Result<Option<ScopedBrainEntry>> {
        self.update(
            organization_id,
            entry_id,
            ScopedBrainEntryPatch {
                title: None,
                content: None,
                tags: None,
                status: Some("archived".to_string()),
                actor_id,
                can_manage,
            },
        )
        .await
    }

    /// Promotion creates a new draft in the next scope and keeps a pointer to the source entry.
    /// The caller validates the hierarchy and scope permissions before reaching this method.
    pub async fn promote(
        &self,
        organization_id: Uuid,
        source: &ScopedBrainEntry,
        target: &BrainScopeTarget,
        actor_id: Uuid,
    ) -> anyhow::Result<ScopedBrainEntry> {
        self.create(
            organization_id,
            target,
            ScopedBrainEntryDraft {
                kind: source.kind.clone(),
                title: source.title.clone(),
                content: source.content.clone(),
                tags: source.tags.clone(),
                source_entry_id: Some(source.id),
                actor_id,
            },
        )
        .await
    }
}

async fn insert_version(
    tx: &mut Transaction<'_, sqlx::Postgres>,
    entry: &ScopedBrainEntry,
) -> anyhow::Result<()> {
    sqlx::query(
        "INSERT INTO scoped_brain_entry_versions
         (entry_id, version, title, content, tags, status, source_entry_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(entry.id)
    .bind(entry.version)
    .bind(&entry.title)
    .bind(&entry.content)
    .bind(serde_json::to_value(&entry.tags)?)
    .bind(&entry.status)
    .bind(entry.source_entry_id)
    .bind(entry.updated_by)
    .bind(entry.updated_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn map_version(row: sqlx::postgres::PgRow) -> anyhow::Result<ScopedBrainEntryVersion> {
    let tags: serde_json::Value = row.try_get(4)?;
    Ok(ScopedBrainEntryVersion {
        entry_id: row.try_get(0)?,
        version: row.try_get(1)?,
        title: row.try_get(2)?,
        content: row.try_get(3)?,
        tags: serde_json::from_value(tags)?,
        status: row.try_get(5)?,
        source_entry_id: row.try_get(6)?,
        created_by: row.try_get(7)?,
        created_at: row.try_get(8)?,
    })
}

fn map_entry(row: sqlx::postgres::PgRow) -> anyhow::Result<ScopedBrainEntry> {
    let scope: String = row.try_get(2)?;
    let owner_user_id: Option<Uuid> = row.try_get(3)?;
    let team_id: Option<Uuid> = row.try_get(4)?;
    let project_id: Option<Uuid> = row.try_get(5)?;
    let agent_id: Option<Uuid> = row.try_get(6)?;
    let scope_id = match scope.as_str() {
        "owner" => owner_user_id,
        "team" => team_id,
        "project" => project_id,
        "agent" => agent_id,
        _ => None,
    }
    .ok_or_else(|| anyhow::anyhow!("persisted Brain entry has an invalid scope target"))?;
    let tags: serde_json::Value = row.try_get(10)?;

    Ok(ScopedBrainEntry {
        id: row.try_get(0)?,
        organization_id: row.try_get(1)?,
        scope,
        scope_id,
        kind: row.try_get(7)?,
        title: row.try_get(8)?,
        content: row.try_get(9)?,
        tags: serde_json::from_value(tags)?,
        status: row.try_get(11)?,
        version: row.try_get(12)?,
        source_entry_id: row.try_get(13)?,
        created_by: row.try_get(14)?,
        updated_by: row.try_get(15)?,
        created_at: row.try_get(16)?,
        updated_at: row.try_get(17)?,
    })
}
