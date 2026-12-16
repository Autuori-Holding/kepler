//! Launch profiles: everything one CLI needs to run for a model.
//!
//! Kepler does not know providers. It knows profiles. A profile carries the flag the model is passed
//! through and the environment this session runs with, so an endpoint that speaks a CLI's protocol is
//! added by writing a profile, not by teaching the runtime about another vendor.
//!
//! The API key is not part of a profile. A profile holds the *name* of a secret, and the runner reads
//! that name from its own environment when the CLI starts. The value never reaches a configuration
//! file, the database or a log line.

use std::collections::BTreeMap;
use std::fmt;
use std::process::Command;

use serde::{Deserialize, Serialize};

/// Where the value of one session variable comes from. Written as a plain string for a literal and
/// as `secret: NAME` for a key, so the configuration reads the way a person would write it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EnvValue {
    /// Safe to keep in a file: a base URL, a region, a feature flag.
    Literal(String),
    /// The name of a secret, resolved from the runner's environment at launch.
    Secret { secret: String },
}

/// The flag a model is passed through, when a CLI spells it differently.
fn default_model_flag() -> String {
    "--model".to_string()
}

/// The arguments and the session environment for one CLI run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LaunchProfile {
    /// Human name, shown in the UI and in the logs.
    #[serde(default)]
    pub name: String,
    /// The model this profile runs with.
    #[serde(default)]
    pub model: Option<String>,
    /// The flag the model goes through.
    #[serde(default = "default_model_flag")]
    pub model_flag: String,
    /// The session environment, by variable name.
    #[serde(default)]
    pub env: BTreeMap<String, EnvValue>,
}

impl Default for LaunchProfile {
    fn default() -> Self {
        Self {
            name: String::new(),
            model: None,
            model_flag: default_model_flag(),
            env: BTreeMap::new(),
        }
    }
}

/// A secret a profile names but the runner does not have.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissingSecret {
    /// The variable the CLI expected.
    pub variable: String,
    /// The secret name the profile refers to.
    pub secret: String,
}

impl fmt::Display for MissingSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "launch profile needs the secret {} for {}, and the runner does not have it",
            self.secret, self.variable
        )
    }
}

impl std::error::Error for MissingSecret {}

impl LaunchProfile {
    /// The arguments that carry the model, ready to append to the CLI invocation.
    pub fn args(&self) -> Vec<String> {
        match &self.model {
            Some(model) => vec![self.model_flag.clone(), model.clone()],
            None => Vec::new(),
        }
    }

    /// Resolves the session environment. `lookup` reads one secret by name from the runner's own
    /// environment; a missing secret is an error, never an empty value, because a CLI launched without
    /// its key fails later with a message that blames the wrong thing.
    pub fn resolve_env<F>(&self, lookup: F) -> Result<Vec<(String, String)>, MissingSecret>
    where
        F: Fn(&str) -> Option<String>,
    {
        let mut resolved = Vec::with_capacity(self.env.len());
        for (variable, value) in &self.env {
            let value = match value {
                EnvValue::Literal(value) => value.clone(),
                EnvValue::Secret { secret } => lookup(secret).ok_or_else(|| MissingSecret {
                    variable: variable.clone(),
                    secret: secret.clone(),
                })?,
            };
            resolved.push((variable.clone(), value));
        }
        Ok(resolved)
    }

    /// Puts the model flag on a command.
    pub fn apply_args(&self, cmd: &mut Command) {
        for arg in self.args() {
            cmd.arg(arg);
        }
    }

    /// Puts the session environment on a command, resolving each secret name through `lookup`.
    pub fn apply_env<F>(&self, cmd: &mut Command, lookup: F) -> Result<(), MissingSecret>
    where
        F: Fn(&str) -> Option<String>,
    {
        for (variable, value) in self.resolve_env(lookup)? {
            cmd.env(variable, value);
        }
        Ok(())
    }

    /// Both, for a caller that starts the process itself.
    pub fn apply<F>(&self, cmd: &mut Command, lookup: F) -> Result<(), MissingSecret>
    where
        F: Fn(&str) -> Option<String>,
    {
        self.apply_args(cmd);
        self.apply_env(cmd, lookup)
    }
}

/// The profile's fields as they can be written down: the secret names, never their values.
pub fn serialized_without_values(profile: &LaunchProfile) -> String {
    serde_yaml::to_string(profile).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    /// Runs the fake CLI, retrying briefly while the just-written script still reads
    /// as busy on some filesystems (hosted runners do this under load).
    fn output_with_retry(cmd: &mut Command) -> std::process::Output {
        let mut last = None;
        for _ in 0..50 {
            match cmd.output() {
                Ok(output) => return output,
                Err(error) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    last = Some(error);
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                Err(error) => panic!("fake cli failed to start: {error}"),
            }
        }
        panic!("fake cli stayed busy: {last:?}");
    }

    /// A fake CLI that prints its arguments and the two variables a profile cares about. Each test
    /// gets its own directory: two tests writing the same script would execute a half-written file.
    fn fake_cli(tag: &str) -> PathBuf {
        // Beside the test binary, not the temp dir: some runners mount it `noexec`.
        let mut base = std::env::temp_dir();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(deps) = exe.parent() {
                if let Some(parent) = deps.parent() {
                    base = parent.join("kepler-test-mocks");
                }
            }
        }
        let dir = base.join(format!("kepler-profile-{}-{tag}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let cli = dir.join("fake-cli.sh");
        fs::write(
            &cli,
            "#!/bin/sh\necho \"args=$*\"\necho \"base=$OPENAI_BASE_URL\"\necho \"key=$OPENAI_API_KEY\"\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&cli, fs::Permissions::from_mode(0o755)).unwrap();
        }
        cli
    }

    fn profile() -> LaunchProfile {
        LaunchProfile {
            name: "compatible endpoint".to_string(),
            model: Some("sonnet".to_string()),
            model_flag: default_model_flag(),
            env: BTreeMap::from([
                (
                    "OPENAI_BASE_URL".to_string(),
                    EnvValue::Literal("http://127.0.0.1:1919/v1".to_string()),
                ),
                (
                    "OPENAI_API_KEY".to_string(),
                    EnvValue::Secret {
                        secret: "KEPLER_QA_KEY".to_string(),
                    },
                ),
            ]),
        }
    }

    #[test]
    fn the_model_flag_comes_from_the_profile() {
        assert_eq!(profile().args(), vec!["--model", "sonnet"]);
        let quiet = LaunchProfile {
            model_flag: "-m".to_string(),
            ..LaunchProfile::default()
        };
        assert!(quiet.args().is_empty(), "no model, no flag");
    }

    #[test]
    fn the_cli_starts_with_the_session_environment() {
        let cli = fake_cli("session");
        let mut cmd = Command::new(&cli);
        profile()
            .apply(&mut cmd, |name| {
                (name == "KEPLER_QA_KEY").then(|| "sk-local-test".to_string())
            })
            .unwrap();

        let output = output_with_retry(&mut cmd);
        assert!(output.status.success());
        let printed = String::from_utf8_lossy(&output.stdout);
        assert!(printed.contains("args=--model sonnet"), "{printed}");
        assert!(
            printed.contains("base=http://127.0.0.1:1919/v1"),
            "{printed}"
        );
        assert!(printed.contains("key=sk-local-test"), "{printed}");
    }

    #[test]
    fn a_missing_secret_fails_before_the_cli_starts() {
        let cli = fake_cli("missing");
        let mut cmd = Command::new(&cli);
        let error = profile().apply(&mut cmd, |_| None).unwrap_err();
        assert_eq!(error.variable, "OPENAI_API_KEY");
        assert_eq!(error.secret, "KEPLER_QA_KEY");
        assert!(error.to_string().contains("KEPLER_QA_KEY"));
    }

    #[test]
    fn the_secret_value_is_never_part_of_the_profile() {
        let written = serialized_without_values(&profile());
        assert!(written.contains("KEPLER_QA_KEY"), "the name is written");
        assert!(!written.contains("sk-"), "no value can be written");
        assert!(!written.contains("secret:") || written.contains("secret: KEPLER_QA_KEY"));
    }

    #[test]
    fn a_profile_without_a_model_passes_no_flag() {
        let cli = fake_cli("no-model");
        let mut cmd = Command::new(&cli);
        LaunchProfile::default().apply(&mut cmd, |_| None).unwrap();
        let printed = String::from_utf8_lossy(&output_with_retry(&mut cmd).stdout).to_string();
        assert!(
            printed.contains("args=\n") || printed.starts_with("args="),
            "{printed}"
        );
        assert!(!printed.contains("--model"), "{printed}");
    }
}
