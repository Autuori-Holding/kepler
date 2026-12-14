//! The whiteboard of a project. A save names the version it started from, so a drawing made
//! somewhere else in the meantime is never overwritten.

use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::HeaderMap,
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{PgPool, Row};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{api::guards, error::ApiError, state::AppState};

const MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct Board {
    /// The drawing. Null when the caller already holds this version.
    #[schema(value_type = Object)]
    pub content: Value,
    /// 0 while nothing has been saved.
    pub version: i32,
}

#[derive(Debug, Deserialize)]
pub struct Since {
    since: Option<i32>,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/projects/{project_id}/board",
            get(read_board).put(save_board),
        )
        .layer(DefaultBodyLimit::max(MAX_BYTES))
}

async fn read(pool: &PgPool, project_id: Uuid) -> Result<Board, sqlx::Error> {
    let row = sqlx::query("SELECT content, version FROM project_boards WHERE project_id = $1")
        .bind(project_id)
        .fetch_optional(pool)
        .await?;
    Ok(match row {
        Some(row) => Board {
            content: row.try_get("content")?,
            version: row.try_get("version")?,
        },
        None => Board {
            content: Value::Object(Default::default()),
            version: 0,
        },
    })
}

/// The new version, or `None` when the drawing changed since `from`.
async fn write(
    pool: &PgPool,
    project_id: Uuid,
    content: &Value,
    from: i32,
) -> Result<Option<i32>, sqlx::Error> {
    let query = if from == 0 {
        "INSERT INTO project_boards (project_id, content) SELECT $1, $2 WHERE $3 = 0 \
         ON CONFLICT DO NOTHING RETURNING version"
    } else {
        "UPDATE project_boards SET content = $2, version = version + 1, updated_at = now() \
         WHERE project_id = $1 AND version = $3 RETURNING version"
    };
    sqlx::query_scalar(query)
        .bind(project_id)
        .bind(content)
        .bind(from)
        .fetch_optional(pool)
        .await
}

#[utoipa::path(
    get,
    path = "/api/v1/projects/{project_id}/board",
    tag = "boards",
    params(("project_id" = Uuid, Path, description = "Project"), ("since" = Option<i32>, Query, description = "Version already held")),
    responses(
        (status = 200, description = "The drawing, empty at version 0", body = Board),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError)
    )
)]
pub async fn read_board(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
    Query(query): Query<Since>,
) -> Result<Json<Board>, ApiError> {
    guards::ensure_project_access(&state, &headers, project_id).await?;
    let mut board = read(&state.db, project_id)
        .await
        .map_err(ApiError::internal)?;
    if query.since == Some(board.version) {
        board.content = Value::Null;
    }
    Ok(Json(board))
}

#[utoipa::path(
    put,
    path = "/api/v1/projects/{project_id}/board",
    tag = "boards",
    params(("project_id" = Uuid, Path, description = "Project")),
    request_body = Board,
    responses(
        (status = 200, description = "Saved, at its new version", body = Board),
        (status = 401, description = "Unauthorized", body = ApiError),
        (status = 409, description = "Changed since that version", body = ApiError),
        (status = 422, description = "Not a drawing", body = ApiError)
    )
)]
pub async fn save_board(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
    Json(board): Json<Board>,
) -> Result<Json<Board>, ApiError> {
    guards::ensure_project_access(&state, &headers, project_id).await?;
    if !board.content.is_object() {
        return Err(ApiError::validation("A drawing is an object"));
    }
    match write(&state.db, project_id, &board.content, board.version)
        .await
        .map_err(ApiError::internal)?
    {
        Some(version) => Ok(Json(Board {
            content: Value::Null,
            version,
        })),
        None => Err(ApiError::conflict("The drawing changed in the meantime")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Runs only with `KEPLER_TEST_DATABASE_URL`, like the other PostgreSQL cases.
    #[tokio::test]
    async fn a_save_from_an_old_version_is_refused() {
        let Ok(url) = std::env::var("KEPLER_TEST_DATABASE_URL") else {
            eprintln!("KEPLER_TEST_DATABASE_URL is unset: skipping the board case");
            return;
        };
        let pool = PgPool::connect(&url).await.expect("test database");
        sqlx::migrate!("../../migrations")
            .run(&pool)
            .await
            .expect("migrations");
        let (organization, project) = (Uuid::new_v4(), Uuid::new_v4());
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(organization)
            .bind("board-test")
            .execute(&pool)
            .await
            .expect("organization");
        sqlx::query("INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3)")
            .bind(project)
            .bind(organization)
            .bind("board project")
            .execute(&pool)
            .await
            .expect("project");
        let save = |from: i32, n: i32| {
            let pool = pool.clone();
            async move {
                write(&pool, project, &json!({ "n": n }), from)
                    .await
                    .expect("write")
            }
        };

        assert_eq!(read(&pool, project).await.expect("read").version, 0);
        assert_eq!(save(3, 0).await, None, "a version that never existed");
        assert_eq!(save(0, 1).await, Some(1));
        assert_eq!(save(0, 2).await, None, "someone else started it first");
        assert_eq!(save(1, 3).await, Some(2));
        assert_eq!(save(1, 4).await, None, "stale");
        let kept = read(&pool, project).await.expect("read").content;
        assert_eq!(kept, json!({ "n": 3 }));
    }
}
