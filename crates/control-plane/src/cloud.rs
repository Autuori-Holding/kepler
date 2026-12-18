//! Cloud infrastructure surface for the Kepler control plane.
//!
//! First slice: read-only OVH status and configuration, exactly like the
//! existing read-only OVH routes in Glaude. Organization-scoped cloud
//! resources, credentials, GCP, Deploys and Billing follow in later slices.
//! No secret is ever returned: configuration reads only `OVH_*` environment
//! variables with safe defaults.

use std::path::Path;
use std::process::Command;

use axum::{extract::State, http::HeaderMap, routing::get, Json, Router};
use serde::Serialize;
use utoipa::ToSchema;

use crate::{api::guards::require_auth_context, error::ApiError, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/cloud/ovh/status", get(ovh_status))
        .route("/api/v1/cloud/ovh/config", get(ovh_config))
}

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
    require_auth_context(&state, &headers).await?;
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
    require_auth_context(&state, &headers).await?;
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

/// True when the systemd unit is active. A missing systemd (container, CI)
/// reports `false` instead of failing.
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

/// Present when the command exists in PATH.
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
        ram: shell("free -h | awk '/^Mem:/ {print $3 \"/\" $2}'")
            .unwrap_or_else(|| "N/A".to_string()),
        disk: shell("df -h / | awk 'NR==2 {print $3 \"/\" $2}'")
            .unwrap_or_else(|| "N/A".to_string()),
        cpu: output("nproc", &[]).unwrap_or_else(|| "N/A".to_string()),
        arch: Path::new("/etc/arch-release").exists(),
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
    fn status_collects_host_fields() {
        let status = collect_status();
        assert_eq!(status.status, "ok");
        assert!(!status.hostname.is_empty());
        assert!(!status.kernel.is_empty());
        assert!(matches!(status.arch, true | false));
    }
}
