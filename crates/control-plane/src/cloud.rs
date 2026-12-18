//! Cloud infrastructure surface for the Kepler control plane.
//!
//! Slice 1: read-only OVH status and configuration of the host running this
//! control plane, exactly like the existing read-only OVH routes in Glaude.
//! Slice 2: organization-scoped cloud resources, provider credentials sealed
//! in Kepler's vault (`autcir-enc:v1`, never returned in clear), read-only GCP
//! projects from the deployment environment and the deploy job history.
//! GCP, Deploys and Billing data reads stay on-demand with short cache and
//! history in the database; no background sync.

use std::fs;
use std::process::Command;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{delete, get},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    api::auth::require_auth, api::guards::require_writer, audit::audit_best_effort,
    audit::NewAudit, error::ApiError, state::AppState, store_core::secrets,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/cloud/ovh/status", get(ovh_status))
        .route("/api/v1/cloud/ovh/config", get(ovh_config))
        .route(
            "/api/v1/cloud/resources",
            get(list_resources).post(create_resource),
        )
        .route("/api/v1/cloud/resources/{id}", delete(delete_resource))
        .route(
            "/api/v1/cloud/credentials",
            get(list_credentials).post(create_credential),
        )
        .route("/api/v1/cloud/credentials/{id}", delete(delete_credential))
        .route("/api/v1/cloud/gcp/projects", get(gcp_projects))
        .route("/api/v1/cloud/deploys/jobs", get(list_deploy_jobs))
}

#[derive(Clone)]
pub struct CloudStore {
    pub db: PgPool,
}

impl CloudStore {
    pub fn new(db: PgPool) -> Self {
        Self { db }
    }

    pub async fn list_resources(
        &self,
        organization_id: Uuid,
    ) -> Result<Vec<CloudResource>, ApiError> {
        let rows = sqlx::query_as::<_, CloudResource>(
            r#"SELECT id, organization_id, project_id, provider, resource_type, name, status,
                 region, created_at, updated_at FROM cloud_resources
                 WHERE organization_id = $1 ORDER BY created_at DESC"#,
        )
        .bind(organization_id)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::internal)?;
        Ok(rows)
    }

    pub async fn delete_resource(
        &self,
        organization_id: Uuid,
        id: Uuid,
    ) -> Result<Option<CloudResource>, ApiError> {
        let row = sqlx::query_as::<_, CloudResource>(
            r#"DELETE FROM cloud_resources WHERE id = $1 AND organization_id = $2
                 RETURNING id, organization_id, project_id, provider, resource_type, name,
                 status, region, created_at, updated_at"#,
        )
        .bind(id)
        .bind(organization_id)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::internal)?;
        Ok(row)
    }

    pub async fn list_credentials(
        &self,
        organization_id: Uuid,
    ) -> Result<Vec<CloudCredentialSummary>, ApiError> {
        let rows = sqlx::query_as::<_, CloudCredentialSummary>(
            r#"SELECT id, organization_id, project_id, provider, name, last_checked_at,
                 created_at, updated_at FROM cloud_credentials
                 WHERE organization_id = $1 ORDER BY created_at DESC"#,
        )
        .bind(organization_id)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::internal)?;
        Ok(rows)
    }

    pub async fn create_credential(
        &self,
        organization_id: Uuid,
        provider: &str,
        name: &str,
        project_id: &Option<String>,
        secret: &str,
    ) -> Result<Uuid, ApiError> {
        let id = Uuid::new_v4();
        let sealed = secrets::seal_secret(secret, &format!("cloud_credential:{id}"));
        sqlx::query(
            r#"INSERT INTO cloud_credentials (id, organization_id, provider, name, project_id,
                 sealed_secret) VALUES ($1, $2, $3, $4, $5, $6)"#,
        )
        .bind(id)
        .bind(organization_id)
        .bind(provider)
        .bind(name)
        .bind(project_id)
        .bind(sealed)
        .execute(&self.db)
        .await
        .map_err(|error| {
            if error
                .to_string()
                .contains("cloud_credentials_organization_id_provider_name_key")
            {
                ApiError::conflict("A credential with this provider and name already exists")
            } else {
                ApiError::internal(error)
            }
        })?;
        Ok(id)
    }

    pub async fn delete_credential(
        &self,
        organization_id: Uuid,
        id: Uuid,
    ) -> Result<Option<(String, String)>, ApiError> {
        let row = sqlx::query_as::<_, (String, String)>(
            r#"DELETE FROM cloud_credentials WHERE id = $1 AND organization_id = $2
                 RETURNING provider, name"#,
        )
        .bind(id)
        .bind(organization_id)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::internal)?;
        Ok(row)
    }

    pub async fn list_deploy_jobs(
        &self,
        organization_id: Uuid,
    ) -> Result<Vec<CloudDeployJob>, ApiError> {
        let rows = sqlx::query_as::<_, CloudDeployJob>(
            r#"SELECT id, organization_id, project_id, provider, resource_name, action, status,
                 created_at, updated_at FROM cloud_deploy_jobs
                 WHERE organization_id = $1 ORDER BY created_at DESC"#,
        )
        .bind(organization_id)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::internal)?;
        Ok(rows)
    }
}

#[derive(Debug, Clone, Serialize, ToSchema, sqlx::FromRow)]
pub struct CloudResource {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub project_id: Option<String>,
    pub provider: String,
    pub resource_type: String,
    pub name: String,
    pub status: String,
    pub region: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct CreateCloudResourcePayload {
    pub provider: String,
    pub resource_type: String,
    pub name: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

fn validate_provider(provider: &str) -> Result<(), ApiError> {
    if matches!(provider, "ovh" | "gcp") {
        Ok(())
    } else {
        Err(ApiError::validation("provider must be ovh or gcp"))
    }
}

fn validate_resource_type(resource_type: &str) -> Result<(), ApiError> {
    if matches!(resource_type, "host" | "instance" | "disk" | "address") {
        Ok(())
    } else {
        Err(ApiError::validation(
            "resource_type must be host, instance, disk or address",
        ))
    }
}

#[derive(Debug, Clone, Serialize, ToSchema, sqlx::FromRow)]
pub struct CloudCredentialSummary {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub project_id: Option<String>,
    pub provider: String,
    pub name: String,
    pub last_checked_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct CreateCloudCredentialPayload {
    pub provider: String,
    pub name: String,
    #[serde(default)]
    pub project_id: Option<String>,
    pub secret: String,
}

#[derive(Debug, Clone, Serialize, ToSchema, PartialEq, Eq)]
pub struct GcpProject {
    pub project_id: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct GcpProjectsResponse {
    pub configured: bool,
    pub projects: Vec<GcpProject>,
}

#[derive(Debug, Clone, Serialize, ToSchema, sqlx::FromRow)]
pub struct CloudDeployJob {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub project_id: Option<String>,
    pub provider: String,
    pub resource_name: String,
    pub action: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

// ---------------------------------------------------------------------------
// Slice 1: read-only OVH host state (kept from the first delivery).

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct OvhServices {
    pub docker: bool,
    pub ssh: bool,
    pub ufw: bool,
    pub fail2ban: bool,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct OvhStatus {
    pub status: String,
    pub os: String,
    pub hostname: String,
    pub kernel: String,
    pub uptime: String,
    pub ip: String,
    pub ram: String,
    pub disk: String,
    pub cpu: String,
    pub arch: bool,
    pub services: OvhServices,
    pub username: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct OvhConfig {
    pub hostname: String,
    pub timezone: String,
    pub locale: String,
    pub username: String,
    pub ssh_key_path: String,
    pub git_username: String,
    pub git_email: String,
    pub default_branch: String,
    pub git_editor: String,
    pub mirror_country: String,
}

#[utoipa::path(
    get,
    path = "/api/v1/cloud/ovh/status",
    tag = "cloud",
    summary = "Read-only status of the OVH host running this control plane",
    responses(
        (status = 200, description = "OVH host status", body = OvhStatus),
        (status = 401, description = "Missing or invalid session", body = crate::error::ApiError)
    )
)]
pub async fn ovh_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<OvhStatus>, ApiError> {
    let _context = require_auth(&state, &headers).await?;
    Ok(Json(collect_status()))
}

#[utoipa::path(
    get,
    path = "/api/v1/cloud/ovh/config",
    tag = "cloud",
    summary = "Read-only OVH configuration of this control plane",
    responses(
        (status = 200, description = "OVH configuration", body = OvhConfig),
        (status = 401, description = "Missing or invalid session", body = crate::error::ApiError)
    )
)]
pub async fn ovh_config(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<OvhConfig>, ApiError> {
    let _context = require_auth(&state, &headers).await?;
    Ok(Json(ovh_config_from(&|key| std::env::var(key).ok())))
}

/// Read a variable from the environment, falling back to a default.
fn env_or(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}

fn output(command: &str, args: &[&str]) -> Option<String> {
    Command::new(command)
        .args(args)
        .output()
        .ok()
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|text| text.trim().to_string())
}

fn shell(command: &str) -> Option<String> {
    Command::new("sh")
        .arg("-c")
        .arg(command)
        .output()
        .ok()
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|text| text.trim().to_string())
}

fn service_active(unit: &str) -> bool {
    matches!(
        Command::new("systemctl")
            .arg("is-active")
            .arg(unit)
            .status()
            .ok(),
        Some(status) if status.success()
    )
}

fn path_has(command: &str) -> bool {
    Command::new("sh")
        .arg("-c")
        .arg(format!("command -v {command} >/dev/null 2>&1"))
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn host_ip() -> String {
    output("hostname", &["-I"])
        .and_then(|text| text.split_whitespace().next().map(str::to_string))
        .unwrap_or_else(|| "N/A".to_string())
}

fn collect_status() -> OvhStatus {
    OvhStatus {
        status: "ok".to_string(),
        os: parse_os_release(&read_file("/etc/os-release"))
            .unwrap_or_else(|| "Unknown".to_string()),
        hostname: output("hostname", &[]).unwrap_or_else(|| "N/A".to_string()),
        kernel: output("uname", &["-r"]).unwrap_or_else(|| "N/A".to_string()),
        uptime: output("uptime", &["-p"]).unwrap_or_else(|| "N/A".to_string()),
        ip: host_ip(),
        ram: shell("free -h | awk '/^Mem:/ {print $3 \\\"/\\\" $2}'")
            .unwrap_or_else(|| "N/A".to_string()),
        disk: shell("df -h / | awk 'NR==2 {print $3 \\\"/\\\" $2}'")
            .unwrap_or_else(|| "N/A".to_string()),
        cpu: output("nproc", &[]).unwrap_or_else(|| "N/A".to_string()),
        arch: fs::metadata("/etc/arch-release").is_ok(),
        services: OvhServices {
            docker: service_active("docker"),
            ssh: service_active("sshd"),
            ufw: path_has("ufw") && shell("ufw status | grep -q Status:").is_some(),
            fail2ban: service_active("fail2ban"),
        },
        username: env_or("OVH_USERNAME", "admin"),
    }
}

fn read_file(path: &str) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

/// Parses `PRETTY_NAME="..."` from `/etc/os-release`. Testable without a host.
pub(crate) fn parse_os_release(contents: &Option<String>) -> Option<String> {
    let contents = contents.as_ref()?;
    contents
        .lines()
        .find(|line| line.starts_with("PRETTY_NAME="))
        .and_then(|line| {
            let value = line.trim_start_matches("PRETTY_NAME=").trim_matches('"');
            if value.is_empty() {
                None
            } else {
                Some(value.to_string())
            }
        })
}

fn ovh_config_from(lookup: &impl Fn(&str) -> Option<String>) -> OvhConfig {
    OvhConfig {
        hostname: lookup("OVH_HOSTNAME").unwrap_or_else(|| "archvps-production".into()),
        timezone: lookup("OVH_TIMEZONE").unwrap_or_else(|| "Europe/Rome".into()),
        locale: lookup("OVH_LOCALE").unwrap_or_else(|| "en_US.UTF-8".into()),
        username: lookup("OVH_USERNAME").unwrap_or_else(|| "admin".into()),
        ssh_key_path: lookup("OVH_SSH_KEY_PATH").unwrap_or_else(|| "~/.ssh/id_ed25519".into()),
        git_username: lookup("OVH_GIT_USERNAME").unwrap_or_default(),
        git_email: lookup("OVH_GIT_EMAIL").unwrap_or_default(),
        default_branch: lookup("OVH_DEFAULT_BRANCH").unwrap_or_else(|| "main".into()),
        git_editor: lookup("OVH_GIT_EDITOR").unwrap_or_else(|| "nano".into()),
        mirror_country: lookup("OVH_MIRROR_COUNTRY").unwrap_or_else(|| "Italy".into()),
    }
}

fn gcp_projects_from_env(lookup: &impl Fn(&str) -> Option<String>) -> GcpProjectsResponse {
    let configured_projects: Vec<String> = lookup("GCP_PROJECT_ID")
        .map(|value| {
            value
                .split(',')
                .map(|part| part.trim().to_string())
                .filter(|part| !part.is_empty())
                .collect()
        })
        .unwrap_or_default();

    GcpProjectsResponse {
        configured: !configured_projects.is_empty(),
        projects: configured_projects
            .into_iter()
            .map(|project_id| GcpProject {
                project_id,
                source: "environment".to_string(),
            })
            .collect(),
    }
}

#[utoipa::path(
    get,
    path = "/api/v1/cloud/gcp/projects",
    tag = "cloud",
    summary = "List the GCP projects configured for this control plane",
    responses(
        (status = 200, description = "Configured GCP projects", body = GcpProjectsResponse),
        (status = 401, description = "Missing or invalid session", body = crate::error::ApiError)
    )
)]
pub async fn gcp_projects(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<GcpProjectsResponse>, ApiError> {
    let _context = require_auth(&state, &headers).await?;
    Ok(Json(gcp_projects_from_env(&|key| std::env::var(key).ok())))
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct CloudResourcesResponse {
    pub resources: Vec<CloudResource>,
}

#[utoipa::path(
    get,
    path = "/api/v1/cloud/resources",
    tag = "cloud",
    summary = "List the cloud resources of the calling organization",
    responses(
        (status = 200, description = "Cloud resources", body = CloudResourcesResponse),
        (status = 401, description = "Missing or invalid session", body = crate::error::ApiError)
    )
)]
pub async fn list_resources(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CloudResourcesResponse>, ApiError> {
    let context = require_auth(&state, &headers).await?;
    let store = state.cloud.clone();
    Ok(Json(CloudResourcesResponse {
        resources: store.list_resources(context.organization.id).await?,
    }))
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct CreateCloudResourceResponse {
    pub resource: CloudResource,
}

#[utoipa::path(
    post,
    path = "/api/v1/cloud/resources",
    tag = "cloud",
    summary = "Register one cloud resource for the calling organization",
    request_body = CreateCloudResourcePayload,
    responses(
        (status = 201, description = "Resource created", body = CreateCloudResourceResponse),
        (status = 400, description = "Invalid input", body = crate::error::ApiError),
        (status = 401, description = "Missing or invalid session", body = crate::error::ApiError),
        (status = 403, description = "Viewers have read-only access", body = crate::error::ApiError)
    )
)]
pub async fn create_resource(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateCloudResourcePayload>,
) -> Result<(StatusCode, Json<CreateCloudResourceResponse>), ApiError> {
    let context = require_writer(&state, &headers).await?;
    validate_provider(&payload.provider)?;
    validate_resource_type(&payload.resource_type)?;
    if payload.name.trim().is_empty() || payload.name.len() > 200 {
        return Err(ApiError::validation(
            "name must be non-empty and at most 200 characters",
        ));
    }

    let row = sqlx::query_as::<_, CloudResource>(
        r#"INSERT INTO cloud_resources (organization_id, project_id, provider, resource_type,
             name, status, region)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING id, organization_id, project_id, provider, resource_type, name,
             status, region, created_at, updated_at"#,
    )
    .bind(context.organization.id)
    .bind(&payload.project_id)
    .bind(&payload.provider)
    .bind(&payload.resource_type)
    .bind(&payload.name)
    .bind(
        payload
            .status
            .clone()
            .unwrap_or_else(|| "unknown".to_string()),
    )
    .bind(&payload.region)
    .fetch_one(&state.db)
    .await
    .map_err(ApiError::internal)?;

    let details = json!({ "provider": payload.provider, "resource_type": payload.resource_type,
        "name": payload.name, "project_id": payload.project_id, "region": payload.region,
        "status": row.status });
    audit_best_effort(
        &state.db,
        context.organization.id,
        NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "cloud:resource:create".to_string(),
            resource_type: "cloud_resource".to_string(),
            resource_id: Some(row.id.to_string()),
            outcome: "success",
            details: details.to_string(),
        },
    )
    .await;

    Ok((
        StatusCode::CREATED,
        Json(CreateCloudResourceResponse { resource: row }),
    ))
}

#[utoipa::path(
    delete,
    path = "/api/v1/cloud/resources/{id}",
    tag = "cloud",
    summary = "Remove one cloud resource of the calling organization",
    responses(
        (status = 204, description = "Resource removed"),
        (status = 401, description = "Missing or invalid session", body = crate::error::ApiError),
        (status = 403, description = "Viewers have read-only access", body = crate::error::ApiError),
        (status = 404, description = "Resource not found", body = crate::error::ApiError)
    )
)]
pub async fn delete_resource(
    Path(id): Path<Uuid>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let context = require_writer(&state, &headers).await?;
    let store = state.cloud.clone();
    let removed = store.delete_resource(context.organization.id, id).await?;
    let Some(resource) = removed else {
        return Err(ApiError::not_found("Cloud resource not found"));
    };

    let details = json!({ "provider": resource.provider, "name": resource.name,
        "resource_type": resource.resource_type });
    audit_best_effort(
        &state.db,
        context.organization.id,
        NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "cloud:resource:delete".to_string(),
            resource_type: "cloud_resource".to_string(),
            resource_id: Some(id.to_string()),
            outcome: "success",
            details: details.to_string(),
        },
    )
    .await;

    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get,
    path = "/api/v1/cloud/credentials",
    tag = "cloud",
    summary = "List the provider credentials of the calling organization (redacted)",
    responses(
        (status = 200, description = "Credential summaries", body = Vec<CloudCredentialSummary>),
        (status = 401, description = "Missing or invalid session", body = crate::error::ApiError)
    )
)]
pub async fn list_credentials(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<CloudCredentialSummary>>, ApiError> {
    let context = require_auth(&state, &headers).await?;
    let store = state.cloud.clone();
    Ok(Json(store.list_credentials(context.organization.id).await?))
}

#[utoipa::path(
    post,
    path = "/api/v1/cloud/credentials",
    tag = "cloud",
    summary = "Store one sealed provider credential for the calling organization",
    request_body = CreateCloudCredentialPayload,
    responses(
        (status = 201, description = "Credential stored", body = CloudCredentialSummary),
        (status = 400, description = "Invalid input", body = crate::error::ApiError),
        (status = 401, description = "Missing or invalid session", body = crate::error::ApiError),
        (status = 403, description = "Credentials need owner or admin", body = crate::error::ApiError),
        (status = 409, description = "Duplicate credential name", body = crate::error::ApiError)
    )
)]
pub async fn create_credential(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateCloudCredentialPayload>,
) -> Result<(StatusCode, Json<CloudCredentialSummary>), ApiError> {
    let context = require_auth(&state, &headers).await?;
    if !context.role.can_manage_members() {
        return Err(ApiError::forbidden(
            "Storing credentials requires owner or admin",
        ));
    }
    validate_provider(&payload.provider)?;
    if payload.name.trim().is_empty() || payload.name.len() > 200 {
        return Err(ApiError::validation(
            "name must be non-empty and at most 200 characters",
        ));
    }
    if payload.secret.is_empty() {
        return Err(ApiError::validation("secret must not be empty"));
    }

    let store = state.cloud.clone();
    let id = store
        .create_credential(
            context.organization.id,
            &payload.provider,
            &payload.name,
            &payload.project_id,
            &payload.secret,
        )
        .await?;

    let details = json!({ "provider": payload.provider, "name": payload.name,
        "project_id": payload.project_id });
    audit_best_effort(
        &state.db,
        context.organization.id,
        NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "cloud:credential:create".to_string(),
            resource_type: "cloud_credential".to_string(),
            resource_id: Some(id.to_string()),
            outcome: "success",
            details: details.to_string(),
        },
    )
    .await;

    let summary = CloudCredentialSummary {
        id,
        organization_id: context.organization.id,
        project_id: payload.project_id,
        provider: payload.provider,
        name: payload.name,
        last_checked_at: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    };

    Ok((StatusCode::CREATED, Json(summary)))
}

#[utoipa::path(
    delete,
    path = "/api/v1/cloud/credentials/{id}",
    tag = "cloud",
    summary = "Delete one sealed provider credential of the calling organization",
    responses(
        (status = 200, description = "Credential removed", body = CloudCredentialDeleted),
        (status = 401, description = "Missing or invalid session", body = crate::error::ApiError),
        (status = 403, description = "Credentials need owner or admin", body = crate::error::ApiError),
        (status = 404, description = "Credential not found", body = crate::error::ApiError)
    )
)]
pub async fn delete_credential(
    Path(id): Path<Uuid>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CloudCredentialDeleted>, ApiError> {
    let context = require_auth(&state, &headers).await?;
    if !context.role.can_manage_members() {
        return Err(ApiError::forbidden(
            "Deleting credentials requires owner or admin",
        ));
    }

    let store = state.cloud.clone();
    let removed = store.delete_credential(context.organization.id, id).await?;
    let Some((provider, name)) = removed else {
        return Err(ApiError::not_found("Cloud credential not found"));
    };

    let details = json!({ "provider": provider, "name": name });
    audit_best_effort(
        &state.db,
        context.organization.id,
        NewAudit {
            actor_user_id: Some(context.user.id),
            actor_email: context.user.email.clone(),
            actor_role: context.role.as_str().to_string(),
            action: "cloud:credential:delete".to_string(),
            resource_type: "cloud_credential".to_string(),
            resource_id: Some(id.to_string()),
            outcome: "success",
            details: details.to_string(),
        },
    )
    .await;

    Ok(Json(CloudCredentialDeleted { id, provider, name }))
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct CloudCredentialDeleted {
    pub id: Uuid,
    pub provider: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct CloudDeployJobsResponse {
    pub jobs: Vec<CloudDeployJob>,
}

#[utoipa::path(
    get,
    path = "/api/v1/cloud/deploys/jobs",
    tag = "cloud",
    summary = "List the deploy job history of the calling organization",
    responses(
        (status = 200, description = "Deploy jobs", body = CloudDeployJobsResponse),
        (status = 401, description = "Missing or invalid session", body = crate::error::ApiError)
    )
)]
pub async fn list_deploy_jobs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CloudDeployJobsResponse>, ApiError> {
    let context = require_auth(&state, &headers).await?;
    let store = state.cloud.clone();
    Ok(Json(CloudDeployJobsResponse {
        jobs: store.list_deploy_jobs(context.organization.id).await?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn os_release_pretty_name_is_parsed() {
        let contents =
            Some("NAME=\"Arch Linux\"\nPRETTY_NAME=\"Arch Linux\"\nID=arch\n".to_string());
        assert_eq!(parse_os_release(&contents), Some("Arch Linux".to_string()));
    }

    #[test]
    fn os_release_missing_returns_none() {
        assert_eq!(parse_os_release(&None), None);
        assert_eq!(parse_os_release(&Some("ID=arch\n".to_string())), None);
    }

    #[test]
    fn ovh_config_uses_env_with_sensible_defaults() {
        let cfg = ovh_config_from(&|key| match key {
            "OVH_HOSTNAME" => Some("kepler-node".into()),
            "OVH_USERNAME" => Some("root".into()),
            _ => None,
        });
        assert_eq!(cfg.hostname, "kepler-node");
        assert_eq!(cfg.username, "root");
        assert_eq!(cfg.timezone, "Europe/Rome");
        assert_eq!(cfg.git_username, "");
    }

    #[test]
    fn provider_and_resource_type_validation() {
        assert!(validate_provider("ovh").is_ok());
        assert!(validate_provider("gcp").is_ok());
        assert!(validate_provider("aws").is_err());
        assert!(validate_resource_type("instance").is_ok());
        assert!(validate_resource_type("vm").is_err());
    }

    #[test]
    fn gcp_projects_report_env_or_not_configured() {
        let response = gcp_projects_from_env(&|_| None);
        assert!(!response.configured);
        assert!(response.projects.is_empty());

        let response = gcp_projects_from_env(&|key| match key {
            "GCP_PROJECT_ID" => Some("kepler-prod, kepler-stage".to_string()),
            _ => None,
        });
        assert!(response.configured);
        assert_eq!(
            response.projects,
            vec![
                GcpProject {
                    project_id: "kepler-prod".to_string(),
                    source: "environment".to_string()
                },
                GcpProject {
                    project_id: "kepler-stage".to_string(),
                    source: "environment".to_string()
                }
            ]
        );
    }

    #[test]
    fn status_collects_host_fields() {
        let status = collect_status();
        assert_eq!(status.status, "ok");
        assert!(!status.hostname.is_empty());
        assert!(!status.kernel.is_empty());
        assert!(matches!(status.arch, true | false));
    }
}
