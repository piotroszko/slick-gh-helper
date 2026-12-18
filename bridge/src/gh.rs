use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const GH_TIMEOUT: Duration = Duration::from_secs(20);
const GH_POLL_INTERVAL: Duration = Duration::from_millis(20);
const PIPE_READER_STACK_BYTES: usize = 64 * 1024;
const AUTH_ENV_VARS: [&str; 4] = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
];

#[derive(Debug, Clone, PartialEq)]
pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
    pub success: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GhError {
    pub missing: bool,
    pub detail: String,
}

impl GhError {
    pub fn detail(detail: impl Into<String>) -> Self {
        Self {
            missing: false,
            detail: detail.into(),
        }
    }

    pub fn missing(detail: impl Into<String>) -> Self {
        Self {
            missing: true,
            detail: detail.into(),
        }
    }
}

pub trait GhRunner: Send + Sync {
    fn run(&self, args: &[String], token: Option<&str>) -> Result<CommandOutput, GhError>;
}

fn spawn_pipe_reader<R: Read + Send + 'static>(
    stream: R,
    name: &str,
) -> std::io::Result<JoinHandle<Vec<u8>>> {
    std::thread::Builder::new()
        .name(name.into())
        .stack_size(PIPE_READER_STACK_BYTES)
        .spawn(move || {
            let mut reader = stream;
            let mut buffer = Vec::new();
            let _ = reader.read_to_end(&mut buffer);
            buffer
        })
}

fn timeout_label(timeout: Duration) -> String {
    if timeout.as_secs() > 0 {
        format!("{}s", timeout.as_secs())
    } else {
        format!("{}ms", timeout.as_millis())
    }
}

fn stop_child(
    child: &mut std::process::Child,
    stdout_reader: Option<JoinHandle<Vec<u8>>>,
    stderr_reader: Option<JoinHandle<Vec<u8>>>,
) {
    let _ = child.kill();
    let _ = child.wait();
    if let Some(handle) = stdout_reader {
        let _ = handle.join();
    }
    if let Some(handle) = stderr_reader {
        let _ = handle.join();
    }
}

pub(crate) fn run_command_with_timeout(
    command: &mut Command,
    timeout: Duration,
    missing_detail: &str,
) -> Result<CommandOutput, GhError> {
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            GhError::missing(missing_detail)
        } else {
            GhError::detail(error.to_string())
        }
    })?;
    let Some(stdout) = child.stdout.take() else {
        stop_child(&mut child, None, None);
        return Err(GhError::detail("Could not capture gh stdout."));
    };
    let stdout_reader = match spawn_pipe_reader(stdout, "gh-stdout") {
        Ok(handle) => handle,
        Err(error) => {
            stop_child(&mut child, None, None);
            return Err(GhError::detail(error.to_string()));
        }
    };
    let Some(stderr) = child.stderr.take() else {
        stop_child(&mut child, Some(stdout_reader), None);
        return Err(GhError::detail("Could not capture gh stderr."));
    };
    let stderr_reader = match spawn_pipe_reader(stderr, "gh-stderr") {
        Ok(handle) => handle,
        Err(error) => {
            stop_child(&mut child, Some(stdout_reader), None);
            return Err(GhError::detail(error.to_string()));
        }
    };

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    stop_child(&mut child, Some(stdout_reader), Some(stderr_reader));
                    return Err(GhError::detail(format!(
                        "gh command timed out after {}.",
                        timeout_label(timeout)
                    )));
                }
                std::thread::sleep(GH_POLL_INTERVAL);
            }
            Err(error) => {
                stop_child(&mut child, Some(stdout_reader), Some(stderr_reader));
                return Err(GhError::detail(error.to_string()));
            }
        }
    };

    let stdout_bytes = stdout_reader.join().unwrap_or_default();
    let stderr_bytes = stderr_reader.join().unwrap_or_default();
    Ok(CommandOutput {
        stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
        success: status.success(),
    })
}

fn apply_auth_env(command: &mut Command, token: Option<&str>) {
    for name in AUTH_ENV_VARS {
        command.env_remove(name);
    }
    if let Some(token) = token {
        command.env("GH_TOKEN", token);
        command.env("GH_ENTERPRISE_TOKEN", token);
    }
}

pub struct SystemGh;

impl GhRunner for SystemGh {
    fn run(&self, args: &[String], token: Option<&str>) -> Result<CommandOutput, GhError> {
        let mut command = Command::new("gh");
        command
            .args(args)
            .env("GH_PROMPT_DISABLED", "1")
            .env("GH_NO_UPDATE_NOTIFIER", "1")
            .env("NO_COLOR", "1");
        apply_auth_env(&mut command, token);
        run_command_with_timeout(&mut command, GH_TIMEOUT, "gh CLI not found on PATH.")
    }
}

pub fn system_runner() -> Arc<dyn GhRunner> {
    Arc::new(SystemGh)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn auth_env_is_sanitized_and_sets_enterprise_token() {
        fn explicit_envs(command: &Command) -> HashMap<String, Option<String>> {
            command
                .get_envs()
                .map(|(key, value)| {
                    (
                        key.to_string_lossy().into_owned(),
                        value.map(|value| value.to_string_lossy().into_owned()),
                    )
                })
                .collect()
        }

        let mut without_token = Command::new("gh");
        for name in AUTH_ENV_VARS {
            without_token.env(name, "ambient");
        }
        apply_auth_env(&mut without_token, None);
        let envs = explicit_envs(&without_token);
        for name in AUTH_ENV_VARS {
            assert_eq!(envs.get(name), Some(&None), "{name} should be removed");
        }

        let mut with_token = Command::new("gh");
        for name in AUTH_ENV_VARS {
            with_token.env(name, "ambient");
        }
        apply_auth_env(&mut with_token, Some("account-token"));
        let envs = explicit_envs(&with_token);
        assert_eq!(envs.get("GH_TOKEN"), Some(&Some("account-token".into())));
        assert_eq!(
            envs.get("GH_ENTERPRISE_TOKEN"),
            Some(&Some("account-token".into()))
        );
        assert_eq!(envs.get("GITHUB_TOKEN"), Some(&None));
        assert_eq!(envs.get("GITHUB_ENTERPRISE_TOKEN"), Some(&None));
    }

    #[cfg(unix)]
    #[test]
    fn command_runner_enforces_timeout_and_reports_error() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "sleep 5"]);
        let started = Instant::now();
        let result = run_command_with_timeout(&mut command, Duration::from_millis(120), "missing");
        assert!(started.elapsed() < Duration::from_secs(2));
        let error = result.unwrap_err();
        assert!(error.detail.to_lowercase().contains("timed out"));
        assert!(!error.missing);
    }

    #[cfg(unix)]
    #[test]
    fn command_runner_captures_output_without_timeout() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "printf hello"]);
        let result =
            run_command_with_timeout(&mut command, Duration::from_secs(2), "missing").unwrap();
        assert_eq!(result.stdout, "hello");
        assert!(result.success);
    }
}
