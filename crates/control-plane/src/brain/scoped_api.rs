use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use sqlx::Row;
use uuid::Uuid;

use crate::{
    api::guards,
    auth::{AuthContext, Role},
    error::ApiError,
    state::AppState,
};

use super::scoped::{
    BrainScopeTarget, CreateScopedBrainEntryPayload, PromoteScopedBrainEntryPayload,
    ScopedBrainEditForbidden, ScopedBrainEntry, ScopedBrainEntryDraft, ScopedBrainEntryPatch,
    ScopedBrainEntryQuery, ScopedBrainEntryVersion, UpdateScopedBrainEntryPayload,
};

const BRAIN_KINDS: [&str; 9] = [
    "policy",
    "standard",
    "decision",
    "lesson",
    "context",
    "runbook",
    "memory",
    "preference",
    "pattern",
];
const BRAIN_STATUSES: [&str; 3] = ["draft", "active", "archived"];

fn map_scoped_brain_edit_error(error: anyhow::Error) -> ApiError {
    if error.downcast_ref::<ScopedBrainEditForbidden>().is_some() {
        ApiError::forbidden("Members can modify only their own draft Brain entries.")
    } else if let Some(blocked) =
        error.downcast_ref::<crate::brain::defense::MemoryDefenseBlocked>()
    {
        ApiError::validation(blocked.to_string())
    } else {
        ApiError::internal(error)
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/brain/entries",
            get(list_entries).post(create_entry),
        )
        .route(
            "/api/v1/brain/entries/{entry_id}",
            get(get_entry).patch(update_entry).delete(archive_entry),
        )
        .route(
            "/api/v1/brain/entries/{entry_id}/promote",
            post(promote_entry),
        )
        .route(
            "/api/v1/brain/entries/{entry_id}/versions",
            get(list_entry_versions),
        )
}

fn can_contribute(role: Role) -> bool {
    matches!(role, Role::Owner | Role::Admin | Role::Member)
}

fn can_manage(role: Role) -> bool {
    matches!(role, Role::Owner | Role::Admin)
}

fn validate_content(
    kind: &str,
    title: &str,
    content: &str,
    tags: &[String],
) -> Result<(), ApiError> {
    if !BRAIN_KINDS.contains(&kind) {
        return Err(ApiError::validation(format!(
            "Unknown Brain entry kind. Use one of {}.",
            BRAIN_KINDS.join(", ")
        )));
    }
    if title.trim().is_empty() || title.trim().len() > 200 {
        return Err(ApiError::validation(
            "Brain title must contain 1 to 200 characters.",
        ));
    }
    // A note may be empty: it is created first and written after.
    if content.len() > 100_000 {
        return Err(ApiError::validation(
            "Brain content must be at most 100000 bytes.",
        ));
    }
    if tags.len() > 40
        || tags
            .iter()
            .any(|tag| tag.trim().is_empty() || tag.len() > 64)
    {
        return Err(ApiError::validation(
            "Brain entries accept at most 40 non-empty tags of 64 bytes or less.",
        ));
    }
    Ok(())
}

async fn team_project(
    state: &AppState,
    context: &AuthContext,
    team_id: Uuid,
) -> Result<Uuid, ApiError> {
    let row = sqlx::query("SELECT organization_id, project_id FROM project_teams WHERE id = $1")
        .bind(team_id)
        .fetch_optional(&state.db)
        .await
        .map_err(ApiError::internal)?;

    let Some(row) = row else {
        return Err(ApiError::validation("Team not found."));
    };
    let organization_id: Uuid = row.try_get("organization_id").map_err(ApiError::internal)?;
    let project_id: Uuid = row.try_get("project_id").map_err(ApiError::internal)?;

    if organization_id != context.organization.id {
        return Err(ApiError::validation("Team not found."));
    }
    let project_organization: Option<Uuid> =
        sqlx::query_scalar("SELECT organization_id FROM projects WHERE id = $1")
            .bind(project_id)
            .fetch_optional(&state.db)
            .await
            .map_err(ApiError::internal)?;
    if project_organization != Some(context.organization.id) {
        return Err(ApiError::validation("Team project not found."));
    }
    Ok(project_id)
}

pub(crate) async fn authorize_target(
    state: &AppState,
    headers: &HeaderMap,
    context: &AuthContext,
    scope: &str,
    scope_id: Option<Uuid>,
) -> Result<BrainScopeTarget, ApiError> {
    match scope {
        "owner" => {
            if context.role != Role::Owner {
                return Err(ApiError::forbidden(
                    "Owner Brain is available only to the organization's owner.",
                ));
            }
            if scope_id.is_some_and(|id| id != context.user.id) {
                return Err(ApiError::forbidden(
                    "Owner Brain entries are private to their creator.",
                ));
            }
            Ok(BrainScopeTarget {
                scope: "owner".to_string(),
                owner_user_id: Some(context.user.id),
                team_id: None,
                project_id: None,
                agent_id: None,
            })
        }
        "team" => {
            let team_id =
                scope_id.ok_or_else(|| ApiError::validation("Team scope requires a team id."))?;
            let project_id = team_project(state, context, team_id).await?;
            guards::ensure_project_access(state, headers, project_id).await?;
            Ok(BrainScopeTarget {
                scope: "team".to_string(),
                owner_user_id: None,
                team_id: Some(team_id),
                project_id: None,
                agent_id: None,
            })
        }
        "project" => {
            let project_id = scope_id
                .ok_or_else(|| ApiError::validation("Project scope requires a project id."))?;
            guards::ensure_project_access(state, headers, project_id).await?;
            Ok(BrainScopeTarget {
                scope: "project".to_string(),
                owner_user_id: None,
                team_id: None,
                project_id: Some(project_id),
                agent_id: None,
            })
        }
        "agent" => {
            let agent_id = scope_id
                .ok_or_else(|| ApiError::validation("Agent scope requires an agent id."))?;
            guards::ensure_agent_access(state, headers, agent_id).await?;
            Ok(BrainScopeTarget {
                scope: "agent".to_string(),
                owner_user_id: None,
                team_id: None,
                project_id: None,
                agent_id: Some(agent_id),
            })
        }
        "organization" => Ok(BrainScopeTarget {
            scope: "organization".to_string(),
            owner_user_id: None,
            team_id: None,
            project_id: None,
            agent_id: None,
        }),
        _ => Err(ApiError::validation(
            "Brain scope must be organization, owner, team, project or agent.",
        )),
    }
}

async fn authorize_entry(
    state: &AppState,
    headers: &HeaderMap,
    context: &AuthContext,
    entry: &ScopedBrainEntry,
) -> Result<(), ApiError> {
    if entry.organization_id != context.organization.id {
        return Err(ApiError::validation("Brain entry not found."));
    }
    let target =
        authorize_target(state, headers, context, &entry.scope, Some(entry.scope_id)).await?;
    if target.scope != entry.scope {
        return Err(ApiError::forbidden(
            "Brain entry scope does not match its stored owner.",
        ));
    }
    Ok(())
}

#[utoipa::path(
    get,
    path = "/api/v1/brain/entries",
    tag = "scoped-brain",
    params(ScopedBrainEntryQuery),
    responses(
        (status = 200, description = "Entries visible in the selected Brain scope", body = Vec<ScopedBrainEntry>),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Invalid scope or query", body = ApiError)
    )
)]
pub async fn list_entries(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ScopedBrainEntryQuery>,
) -> Result<Json<Vec<ScopedBrainEntry>>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let target =
        authorize_target(&state, &headers, &context, &params.scope, params.scope_id).await?;
    let status = params.status.filter(|value| value != "all");
    if status
        .as_deref()
        .is_some_and(|value| !BRAIN_STATUSES.contains(&value))
    {
        return Err(ApiError::validation("Invalid Brain entry status."));
    }
    let entries = if params.semantic.unwrap_or(false)
        && status.as_deref().is_none_or(|value| value == "active")
    {
        match state
            .scoped_brain
            .semantic_search(
                context.organization.id,
                &target,
                params.q.as_deref().unwrap_or(""),
                100,
            )
            .await
            .map_err(ApiError::internal)?
        {
            Some(entries) => entries,
            None => state
                .scoped_brain
                .list(context.organization.id, &target, params.q, status)
                .await
                .map_err(ApiError::internal)?,
        }
    } else {
        state
            .scoped_brain
            .list(context.organization.id, &target, params.q, status)
            .await
            .map_err(ApiError::internal)?
    };
    Ok(Json(entries))
}

#[utoipa::path(
    post,
    path = "/api/v1/brain/entries",
    tag = "scoped-brain",
    request_body = CreateScopedBrainEntryPayload,
    responses(
        (status = 200, description = "Draft entry created", body = ScopedBrainEntry),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 422, description = "Invalid scope or content", body = ApiError)
    )
)]
pub async fn create_entry(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateScopedBrainEntryPayload>,
) -> Result<Json<ScopedBrainEntry>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    if !can_contribute(context.role) {
        return Err(ApiError::forbidden(
            "Viewer role cannot create Brain entries.",
        ));
    }
    validate_content(
        &payload.kind,
        &payload.title,
        &payload.content,
        &payload.tags,
    )?;
    let target =
        authorize_target(&state, &headers, &context, &payload.scope, payload.scope_id).await?;

    let (mut entry, suggestion) = state
        .scoped_brain
        .create_with_suggestion(
            context.organization.id,
            &target,
            ScopedBrainEntryDraft {
                kind: payload.kind,
                title: payload.title.trim().to_string(),
                content: payload.content,
                tags: payload.tags,
                source_entry_id: None,
                actor_id: context.user.id,
            },
        )
        .await
        .map_err(ApiError::from_brain_error)?;
    if let Some(item) = suggestion {
        entry.suggested_entry_id = Some(item.id);
        entry.suggestion = Some(item);
    }
    Ok(Json(entry))
}

#[utoipa::path(
    get,
    path = "/api/v1/brain/entries/{entry_id}",
    tag = "scoped-brain",
    params(("entry_id" = Uuid, Path, description = "Brain entry identifier")),
    responses(
        (status = 200, description = "Brain entry retrieved", body = ScopedBrainEntry),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 404, description = "Entry not found", body = ApiError)
    )
)]
pub async fn get_entry(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(entry_id): Path<Uuid>,
) -> Result<Json<ScopedBrainEntry>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let entry = state
        .scoped_brain
        .get(context.organization.id, entry_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("Brain entry not found."))?;
    authorize_entry(&state, &headers, &context, &entry).await?;
    Ok(Json(entry))
}

#[utoipa::path(
    patch,
    path = "/api/v1/brain/entries/{entry_id}",
    tag = "scoped-brain",
    params(("entry_id" = Uuid, Path, description = "Brain entry identifier")),
    request_body = UpdateScopedBrainEntryPayload,
    responses(
        (status = 200, description = "Brain entry version updated", body = ScopedBrainEntry),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 404, description = "Entry not found", body = ApiError),
        (status = 422, description = "Invalid update", body = ApiError)
    )
)]
pub async fn update_entry(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(entry_id): Path<Uuid>,
    Json(payload): Json<UpdateScopedBrainEntryPayload>,
) -> Result<Json<ScopedBrainEntry>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    if !can_contribute(context.role) {
        return Err(ApiError::forbidden(
            "Viewer role cannot update Brain entries.",
        ));
    }
    let current = state
        .scoped_brain
        .get(context.organization.id, entry_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("Brain entry not found."))?;
    authorize_entry(&state, &headers, &context, &current).await?;

    if !can_manage(context.role)
        && (current.status != "draft" || current.created_by != context.user.id)
    {
        return Err(ApiError::forbidden(
            "Members can edit only their own draft Brain entries.",
        ));
    }
    if payload.title.is_none()
        && payload.content.is_none()
        && payload.tags.is_none()
        && payload.status.is_none()
    {
        return Err(ApiError::validation(
            "Provide at least one field to update.",
        ));
    }
    if let Some(title) = payload.title.as_deref() {
        if title.trim().is_empty() || title.trim().len() > 200 {
            return Err(ApiError::validation(
                "Brain title must contain 1 to 200 characters.",
            ));
        }
    }
    if let Some(content) = payload.content.as_deref() {
        if content.len() > 100_000 {
            return Err(ApiError::validation(
                "Brain content must be at most 100000 bytes.",
            ));
        }
    }
    if let Some(tags) = payload.tags.as_deref() {
        if tags.len() > 40
            || tags
                .iter()
                .any(|tag| tag.trim().is_empty() || tag.len() > 64)
        {
            return Err(ApiError::validation(
                "Brain entries accept at most 40 non-empty tags of 64 bytes or less.",
            ));
        }
    }
    if let Some(status) = payload.status.as_deref() {
        if !BRAIN_STATUSES.contains(&status) {
            return Err(ApiError::validation("Invalid Brain entry status."));
        }
        if !can_manage(context.role) {
            return Err(ApiError::forbidden(
                "Only an owner or admin can activate or archive Brain entries.",
            ));
        }
    }

    state
        .scoped_brain
        .update(
            context.organization.id,
            entry_id,
            ScopedBrainEntryPatch {
                title: payload.title.map(|value| value.trim().to_string()),
                content: payload.content,
                tags: payload.tags,
                status: payload.status,
                actor_id: context.user.id,
                can_manage: can_manage(context.role),
            },
        )
        .await
        .map_err(map_scoped_brain_edit_error)?
        .map(Json)
        .ok_or_else(|| ApiError::not_found("Brain entry not found."))
}

#[utoipa::path(
    delete,
    path = "/api/v1/brain/entries/{entry_id}",
    tag = "scoped-brain",
    params(("entry_id" = Uuid, Path, description = "Brain entry identifier")),
    responses(
        (status = 200, description = "Brain entry archived", body = ScopedBrainEntry),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 404, description = "Entry not found", body = ApiError)
    )
)]
pub async fn archive_entry(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(entry_id): Path<Uuid>,
) -> Result<Json<ScopedBrainEntry>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let current = state
        .scoped_brain
        .get(context.organization.id, entry_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("Brain entry not found."))?;
    authorize_entry(&state, &headers, &context, &current).await?;
    if !can_contribute(context.role) {
        return Err(ApiError::forbidden(
            "Viewer role cannot archive Brain entries.",
        ));
    }
    if !can_manage(context.role)
        && (current.status != "draft" || current.created_by != context.user.id)
    {
        return Err(ApiError::forbidden(
            "Members can archive only their own draft Brain entries.",
        ));
    }
    state
        .scoped_brain
        .archive(
            context.organization.id,
            entry_id,
            context.user.id,
            can_manage(context.role),
        )
        .await
        .map_err(map_scoped_brain_edit_error)?
        .map(Json)
        .ok_or_else(|| ApiError::not_found("Brain entry not found."))
}

#[utoipa::path(
    get,
    path = "/api/v1/brain/entries/{entry_id}/versions",
    tag = "scoped-brain",
    params(("entry_id" = Uuid, Path, description = "Brain entry identifier")),
    responses(
        (status = 200, description = "Immutable Brain entry history", body = Vec<ScopedBrainEntryVersion>),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 404, description = "Entry not found", body = ApiError)
    )
)]
pub async fn list_entry_versions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(entry_id): Path<Uuid>,
) -> Result<Json<Vec<ScopedBrainEntryVersion>>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let entry = state
        .scoped_brain
        .get(context.organization.id, entry_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("Brain entry not found."))?;
    authorize_entry(&state, &headers, &context, &entry).await?;
    let versions = state
        .scoped_brain
        .list_versions(context.organization.id, entry_id)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(versions))
}

#[utoipa::path(
    post,
    path = "/api/v1/brain/entries/{entry_id}/promote",
    tag = "scoped-brain",
    params(("entry_id" = Uuid, Path, description = "Source Brain entry identifier")),
    request_body = PromoteScopedBrainEntryPayload,
    responses(
        (status = 200, description = "Promoted draft created with source provenance", body = ScopedBrainEntry),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
        (status = 404, description = "Entry not found", body = ApiError),
        (status = 422, description = "Invalid promotion", body = ApiError)
    )
)]
pub async fn promote_entry(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(entry_id): Path<Uuid>,
    Json(payload): Json<PromoteScopedBrainEntryPayload>,
) -> Result<Json<ScopedBrainEntry>, ApiError> {
    let context = guards::require_auth_context(&state, &headers).await?;
    let source = state
        .scoped_brain
        .get(context.organization.id, entry_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("Brain entry not found."))?;
    authorize_entry(&state, &headers, &context, &source).await?;
    if !can_manage(context.role) {
        return Err(ApiError::forbidden(
            "Only an owner or admin can promote Brain entries.",
        ));
    }
    if source.status != "active" {
        return Err(ApiError::validation(
            "Only an active Brain entry can be promoted.",
        ));
    }

    let target = match (source.scope.as_str(), payload.target_scope.as_str()) {
        ("owner", "team") => {
            authorize_target(&state, &headers, &context, "team", payload.target_id).await?
        }
        ("team", "project") => {
            let source_project = team_project(&state, &context, source.scope_id).await?;
            if payload
                .target_id
                .is_some_and(|target_id| target_id != source_project)
            {
                return Err(ApiError::forbidden(
                    "A Team Brain entry can only be promoted to its own project.",
                ));
            }
            authorize_target(&state, &headers, &context, "project", Some(source_project)).await?
        }
        ("project", "agent") => {
            let agent_id = payload.target_id.ok_or_else(|| {
                ApiError::validation("Project-to-agent promotion requires an agent id.")
            })?;
            guards::ensure_agent_access(&state, &headers, agent_id).await?;
            let row = sqlx::query(
                "SELECT organization_id, project_id FROM agent_registrations WHERE id = $1",
            )
            .bind(agent_id)
            .fetch_one(&state.db)
            .await
            .map_err(ApiError::internal)?;
            let organization_id: Uuid =
                row.try_get("organization_id").map_err(ApiError::internal)?;
            let agent_project: Option<Uuid> =
                row.try_get("project_id").map_err(ApiError::internal)?;
            if organization_id != context.organization.id {
                return Err(ApiError::validation("Agent not found."));
            }
            if agent_project != Some(source.scope_id) {
                return Err(ApiError::forbidden(
                    "Project Brain can only be promoted to an agent dedicated to the same project.",
                ));
            }
            authorize_target(&state, &headers, &context, "agent", Some(agent_id)).await?
        }
        _ => {
            return Err(ApiError::validation(
                "Brain promotions must follow Owner -> Team -> Project -> Agent.",
            ))
        }
    };

    let entry = state
        .scoped_brain
        .promote(context.organization.id, &source, &target, context.user.id)
        .await
        .map_err(ApiError::from_brain_error)?;
    Ok(Json(entry))
}

#[cfg(test)]
mod content_tests {
    use super::validate_content;

    #[test]
    fn an_empty_note_is_accepted_and_an_unnamed_one_is_not() {
        assert!(validate_content("context", "Untitled", "", &[]).is_ok());
        assert!(validate_content("context", "  ", "text", &[]).is_err());
        assert!(validate_content("context", "Big", &"x".repeat(100_001), &[]).is_err());
    }
}
