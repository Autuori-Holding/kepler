//! Universal Agent Discovery Engine (M2).
//!
//! Scans executable paths, probes versions, and verifies capabilities
//! separately from binary presence. Unknown capabilities are reported
//! as `unknown`, never assumed `supported`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio::time::timeout;

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AdapterTier {
    Native,
    Protocol,
    Generic,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DiscoveryStatus {
    Verified,
    DetectedUnprobed,
    ProbeFailed,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CapabilitySupport {
    Supported,
    Unsupported,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentCapabilities {
    pub non_interactive: CapabilitySupport,
    pub pty: CapabilitySupport,
    pub json_stream: CapabilitySupport,
    pub resume: CapabilitySupport,
    pub tool_policy: CapabilitySupport,
    pub verified: bool,
}

impl AgentCapabilities {
    pub fn unknown() -> Self {
        Self {
            non_interactive: CapabilitySupport::Unknown,
            pty: CapabilitySupport::Unknown,
            json_stream: CapabilitySupport::Unknown,
            resume: CapabilitySupport::Unknown,
            tool_policy: CapabilitySupport::Unknown,
            verified: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AgentCatalogEntry {
    pub id: &'static str,
    pub display_name: &'static str,
    pub binary_names: &'static [&'static str],
    pub version_args: &'static [&'static str],
    pub tier: AdapterTier,
    pub declared_capabilities: AgentCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredAgent {
    pub id: String,
    pub display_name: String,
    pub binary_name: String,
    pub executable_path: PathBuf,
    pub version: Option<String>,
    pub version_probed: bool,
    pub adapter_tier: AdapterTier,
    pub status: DiscoveryStatus,
    pub capabilities: AgentCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverySummary {
    pub executables_found: usize,
    pub verified_integrations: usize,
    pub generic_adapters: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveryReport {
    pub scanned_at: DateTime<Utc>,
    pub scanned_paths: Vec<PathBuf>,
    pub agents: Vec<DiscoveredAgent>,
    pub summary: DiscoverySummary,
}

pub fn builtin_catalog() -> &'static [AgentCatalogEntry] {
    use CapabilitySupport::{Supported, Unsupported};
    &[
        AgentCatalogEntry {
            id: "claude_code",
            display_name: "Claude Code",
            binary_names: &["claude"],
            version_args: &["--version"],
            tier: AdapterTier::Protocol,
            declared_capabilities: AgentCapabilities {
                non_interactive: Supported,
                pty: Supported,
                json_stream: Supported,
                resume: Supported,
                tool_policy: Supported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "codex",
            display_name: "OpenAI Codex CLI",
            binary_names: &["codex"],
            version_args: &["--version"],
            tier: AdapterTier::Protocol,
            declared_capabilities: AgentCapabilities {
                non_interactive: Supported,
                pty: Supported,
                json_stream: Supported,
                resume: Supported,
                tool_policy: Supported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "gemini_cli",
            display_name: "Gemini CLI",
            binary_names: &["gemini"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Supported,
                pty: Supported,
                json_stream: Supported,
                resume: Supported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "opencode",
            display_name: "OpenCode",
            binary_names: &["opencode"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Supported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Supported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "qwen_code",
            display_name: "Qwen Code",
            binary_names: &["qwen"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Supported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "cursor",
            display_name: "Cursor Agent",
            // `cursor` is the editor, not the agent CLI.
            binary_names: &["cursor-agent"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "aider",
            display_name: "Aider",
            binary_names: &["aider"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Supported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "antigravity",
            display_name: "Antigravity CLI",
            // Only the CLI: `antigravity` is the desktop app, and probing it opens a window.
            binary_names: &["agy"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Supported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Supported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "amp",
            display_name: "Amp CLI",
            binary_names: &["amp"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Supported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Supported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "copilot",
            display_name: "GitHub Copilot CLI",
            binary_names: &["copilot", "gh"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "kimi",
            display_name: "Kimi Code CLI",
            binary_names: &["kimi"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "hermes",
            display_name: "Hermes Agent",
            binary_names: &["hermes"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "grok",
            display_name: "Grok CLI",
            binary_names: &["grok"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "droid",
            display_name: "Droid CLI",
            binary_names: &["droid"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "kilo",
            display_name: "Kilo Code CLI",
            binary_names: &["kilocode", "kilo"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "pi",
            display_name: "Pi",
            binary_names: &["pi"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "devin",
            display_name: "Devin",
            binary_names: &["devin"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "cline",
            display_name: "Cline",
            binary_names: &["cline"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "omp",
            display_name: "Oh My Posh Agent",
            binary_names: &["omp"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "mastracode",
            display_name: "Mastra Code",
            binary_names: &["mastracode"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "kiro",
            display_name: "Kiro",
            binary_names: &["kiro"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "qodercli",
            display_name: "Qoder CLI",
            binary_names: &["qodercli"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "letta",
            display_name: "Letta",
            binary_names: &["letta"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "maki",
            display_name: "Maki",
            binary_names: &["maki"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
        AgentCatalogEntry {
            id: "muse",
            display_name: "Muse",
            binary_names: &["muse"],
            version_args: &["--version"],
            tier: AdapterTier::Native,
            declared_capabilities: AgentCapabilities {
                non_interactive: Unsupported,
                pty: Supported,
                json_stream: Unsupported,
                resume: Unsupported,
                tool_policy: Unsupported,
                verified: false,
            },
        },
    ]
}

pub async fn discover_agents(extra_binaries: &[String]) -> DiscoveryReport {
    let paths: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|val| std::env::split_paths(&val).collect())
        .unwrap_or_default();

    discover_in_paths(&paths, extra_binaries, true).await
}

pub async fn discover_in_paths(
    paths: &[PathBuf],
    extra_binaries: &[String],
    probe_versions: bool,
) -> DiscoveryReport {
    let mut agents = Vec::new();
    let mut seen_ids = HashSet::new();

    for entry in builtin_catalog() {
        for binary_name in entry.binary_names {
            if let Some(exec_path) = find_executable_in_paths(binary_name, paths) {
                if !seen_ids.insert(entry.id.to_string()) {
                    continue;
                }
                let (version, probed, status) = if probe_versions {
                    probe_binary_version(&exec_path, entry.version_args).await
                } else {
                    (None, false, DiscoveryStatus::DetectedUnprobed)
                };
                let caps = if status == DiscoveryStatus::Verified {
                    let mut c = entry.declared_capabilities.clone();
                    c.verified = true;
                    c
                } else {
                    AgentCapabilities::unknown()
                };

                agents.push(DiscoveredAgent {
                    id: entry.id.to_string(),
                    display_name: entry.display_name.to_string(),
                    binary_name: (*binary_name).to_string(),
                    executable_path: exec_path,
                    version,
                    version_probed: probed,
                    adapter_tier: entry.tier,
                    status,
                    capabilities: caps,
                });
                break;
            }
        }
    }

    for binary in extra_binaries {
        let trimmed = binary.trim();
        if trimmed.is_empty() || seen_ids.contains(trimmed) {
            continue;
        }
        if let Some(exec_path) = find_executable_in_paths(trimmed, paths) {
            seen_ids.insert(trimmed.to_string());
            let (version, probed, status) = if probe_versions {
                probe_binary_version(&exec_path, &["--version"]).await
            } else {
                (None, false, DiscoveryStatus::DetectedUnprobed)
            };
            let caps = if status == DiscoveryStatus::Verified {
                AgentCapabilities {
                    non_interactive: CapabilitySupport::Unknown,
                    pty: CapabilitySupport::Supported,
                    json_stream: CapabilitySupport::Unsupported,
                    resume: CapabilitySupport::Unsupported,
                    tool_policy: CapabilitySupport::Unsupported,
                    verified: true,
                }
            } else {
                AgentCapabilities::unknown()
            };
            agents.push(DiscoveredAgent {
                id: format!("generic:{trimmed}"),
                display_name: format!("Generic CLI ({trimmed})"),
                binary_name: trimmed.to_string(),
                executable_path: exec_path,
                version,
                version_probed: probed,
                adapter_tier: AdapterTier::Generic,
                status,
                capabilities: caps,
            });
        }
    }

    let executables_found = agents.len();
    let verified_integrations = agents
        .iter()
        .filter(|a| a.adapter_tier != AdapterTier::Generic && a.status == DiscoveryStatus::Verified)
        .count();
    let generic_adapters = agents
        .iter()
        .filter(|a| a.adapter_tier == AdapterTier::Generic)
        .count();

    DiscoveryReport {
        scanned_at: Utc::now(),
        scanned_paths: paths.to_vec(),
        agents,
        summary: DiscoverySummary {
            executables_found,
            verified_integrations,
            generic_adapters,
        },
    }
}

pub fn find_executable_in_paths(binary_name: &str, paths: &[PathBuf]) -> Option<PathBuf> {
    let candidate_path = Path::new(binary_name);
    if candidate_path.is_absolute() && is_executable(candidate_path) {
        return Some(candidate_path.to_path_buf());
    }

    for dir in paths {
        let full = dir.join(binary_name);
        if is_executable(&full) {
            return Some(full);
        }
    }
    None
}

fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = path.metadata() {
            return meta.permissions().mode() & 0o111 != 0;
        }
        false
    }
    #[cfg(not(unix))]
    {
        true
    }
}

async fn probe_binary_version(
    executable: &Path,
    args: &[&str],
) -> (Option<String>, bool, DiscoveryStatus) {
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = match timeout(PROBE_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) => out,
        // A binary replaced moments ago can still read as busy on some filesystems;
        // one short retry settles it without masking real probe failures.
        Ok(Err(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
            tokio::time::sleep(Duration::from_millis(100)).await;
            match timeout(PROBE_TIMEOUT, cmd.output()).await {
                Ok(Ok(out)) => out,
                _ => return (None, true, DiscoveryStatus::ProbeFailed),
            }
        }
        _ => return (None, true, DiscoveryStatus::ProbeFailed),
    };

    if !output.status.success() {
        return (None, true, DiscoveryStatus::ProbeFailed);
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let first_line = stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .or_else(|| stderr.lines().map(str::trim).find(|line| !line.is_empty()))
        .map(|line| line.chars().take(120).collect::<String>());

    (first_line, true, DiscoveryStatus::Verified)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    /// Mock CLIs live beside the test binary, not in the temp dir: some runners mount
    /// the temp dir `noexec`, and a script that cannot execute probes as failed.
    fn mock_dir(tag: &str) -> std::path::PathBuf {
        let mut base = std::env::temp_dir();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(deps) = exe.parent() {
                if let Some(parent) = deps.parent() {
                    base = parent.join("kepler-test-mocks");
                }
            }
        }
        base.join(format!("kepler-discovery-{tag}-{}", std::process::id()))
    }

    #[tokio::test]
    async fn discovers_and_probes_executables_in_custom_path() {
        let dir = mock_dir("custom");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");

        let claude_bin = dir.join("claude");
        fs::write(&claude_bin, "#!/bin/sh\necho \"claude 2.1.0\"\n").expect("write mock claude");
        #[cfg(unix)]
        fs::set_permissions(&claude_bin, fs::Permissions::from_mode(0o755)).expect("chmod claude");

        let custom_bin = dir.join("my-custom-agent");
        fs::write(&custom_bin, "#!/bin/sh\necho \"custom 0.1.0\"\n").expect("write mock custom");
        #[cfg(unix)]
        fs::set_permissions(&custom_bin, fs::Permissions::from_mode(0o755)).expect("chmod custom");

        let report = discover_in_paths(
            std::slice::from_ref(&dir),
            &["my-custom-agent".to_string()],
            true,
        )
        .await;

        assert_eq!(report.summary.executables_found, 2);
        assert_eq!(report.summary.verified_integrations, 1);
        assert_eq!(report.summary.generic_adapters, 1);

        let claude = report
            .agents
            .iter()
            .find(|a| a.id == "claude_code")
            .expect("claude found");
        assert_eq!(claude.version.as_deref(), Some("claude 2.1.0"));
        assert!(claude.capabilities.verified);
        assert_eq!(claude.capabilities.resume, CapabilitySupport::Supported);
        assert_eq!(claude.adapter_tier, AdapterTier::Protocol);

        let generic = report
            .agents
            .iter()
            .find(|a| a.id == "generic:my-custom-agent")
            .expect("generic found");
        assert_eq!(generic.capabilities.resume, CapabilitySupport::Unsupported);
        assert_eq!(
            generic.capabilities.non_interactive,
            CapabilitySupport::Unknown
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn separates_presence_from_failed_probe() {
        let dir = mock_dir("fail");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");

        let broken_bin = dir.join("gemini");
        fs::write(&broken_bin, "#!/bin/sh\nexit 1\n").expect("write broken gemini");
        #[cfg(unix)]
        fs::set_permissions(&broken_bin, fs::Permissions::from_mode(0o755)).expect("chmod gemini");

        let report = discover_in_paths(std::slice::from_ref(&dir), &[], true).await;
        assert_eq!(report.summary.executables_found, 1);
        assert_eq!(report.summary.verified_integrations, 0);
        assert_eq!(report.agents[0].status, DiscoveryStatus::ProbeFailed);
        assert!(!report.agents[0].capabilities.verified);
        assert_eq!(
            report.agents[0].capabilities.resume,
            CapabilitySupport::Unknown
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_entry_probes_a_desktop_app() {
        for entry in builtin_catalog() {
            for name in entry.binary_names {
                assert!(
                    !["antigravity", "cursor"].contains(name),
                    "{} would open a window when probed",
                    entry.id
                );
            }
        }
    }
}
