//! One-off account import for the R2 user-store move: reads the Node interface server's
//! state file and inserts its users into the control plane, password hashes verbatim
//! (scrypt hashes verify natively and upgrade to argon2 on first login). Idempotent by
//! email: existing accounts are skipped. Prints counts only, never credentials.

use chrono::{DateTime, Utc};
use sqlx::PgPool;
use std::path::PathBuf;
use uuid::Uuid;

struct Imported {
    imported: usize,
    skipped: usize,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let database_url = std::env::var("DATABASE_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("DATABASE_URL is not set"))?;
    let state_path = std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("usage: import-node-users <node-state.json>"))?;

    let pool = PgPool::connect(&database_url).await?;
    sqlx::migrate!("../../migrations").run(&pool).await?;

    let raw = tokio::fs::read_to_string(&state_path).await?;
    let state: serde_json::Value = serde_json::from_str(&raw)?;
    let organization_name = state
        .pointer("/organization/name")
        .and_then(|value| value.as_str())
        .unwrap_or("Imported workspace")
        .to_string();
    let organization_id = find_or_create_organization(&pool, &organization_name).await?;
    {
        let mut tx = pool.begin().await?;
        kepler_control_plane::governance::seed_policies_tx(&mut tx, organization_id).await?;
        tx.commit().await?;
    }

    let mut counts = Imported {
        imported: 0,
        skipped: 0,
    };
    let Some(users) = state.get("users").and_then(|value| value.as_array()) else {
        anyhow::bail!("state file has no users array");
    };
    for user in users {
        let Some(email) = user.get("email").and_then(|value| value.as_str()) else {
            continue;
        };
        let email = email.trim().to_lowercase();
        let existing: Option<Uuid> = sqlx::query_scalar("SELECT id FROM users WHERE email = $1")
            .bind(&email)
            .fetch_optional(&pool)
            .await?;
        if existing.is_some() {
            counts.skipped += 1;
            continue;
        }
        let password_hash = user
            .get("passwordHash")
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        let name = user
            .get("name")
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        let status = user
            .get("status")
            .and_then(|value| value.as_str())
            .filter(|&status| matches!(status, "active" | "invited" | "suspended"))
            .unwrap_or("active");
        let role = user
            .get("role")
            .and_then(|value| value.as_str())
            .filter(|&role| matches!(role, "owner" | "admin" | "member" | "viewer"))
            .unwrap_or("member");
        let last_login_at = user
            .get("lastLoginAt")
            .and_then(|value| value.as_str())
            .and_then(|text| DateTime::parse_from_rfc3339(text).ok())
            .map(|parsed| parsed.with_timezone(&Utc));

        let mut transaction = pool.begin().await?;
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, name, status, last_login_at) \
             VALUES ($1, $2, $3, $4, $5) RETURNING id",
        )
        .bind(&email)
        .bind(password_hash)
        .bind(name)
        .bind(status)
        .bind(last_login_at)
        .fetch_one(&mut *transaction)
        .await?;
        sqlx::query(
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3) \
             ON CONFLICT (organization_id, user_id) DO NOTHING",
        )
        .bind(organization_id)
        .bind(user_id)
        .bind(role)
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        counts.imported += 1;
    }

    println!(
        "imported {} users, skipped {} already present",
        counts.imported, counts.skipped
    );
    Ok(())
}

async fn find_or_create_organization(pool: &PgPool, name: &str) -> anyhow::Result<Uuid> {
    if let Some(id) = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM organizations WHERE name = $1 ORDER BY created_at LIMIT 1",
    )
    .bind(name)
    .fetch_optional(pool)
    .await?
    {
        return Ok(id);
    }
    Ok(
        sqlx::query_scalar::<_, Uuid>("INSERT INTO organizations (name) VALUES ($1) RETURNING id")
            .bind(name)
            .fetch_one(pool)
            .await?,
    )
}
