use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub const DEFAULT_PORT: u16 = 47821;
pub const DEFAULT_HOST: &str = "127.0.0.1";
const MAX_BODY_BYTES: usize = 16 * 1024;
const MAX_HEADER_BYTES: usize = 32 * 1024;
const MAX_CONNECTIONS: usize = 32;
const WORKER_STACK_BYTES: usize = 256 * 1024;
const ACCOUNTS_TTL: Duration = Duration::from_secs(30);
const IO_TIMEOUT: Duration = Duration::from_secs(10);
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

fn run_command_with_timeout(
    command: &mut Command,
    timeout: Duration,
) -> Result<CommandOutput, GhError> {
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            GhError::missing("gh CLI not found on PATH.")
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
        run_command_with_timeout(&mut command, GH_TIMEOUT)
    }
}

pub fn system_runner() -> Arc<dyn GhRunner> {
    Arc::new(SystemGh)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Account {
    pub login: String,
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PrStatus {
    pub state: &'static str,
    pub merged: bool,
    pub approvals: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PrRequest {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: u64,
    pub account: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PrOutcome {
    Ok { account: String, status: PrStatus },
    NoAccess,
    Unavailable { message: String },
}

fn valid_host(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 253
        && value.contains('.')
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'.' || byte == b'-'
        })
}

fn valid_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

fn valid_login(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

pub fn validate_pr_request(body: &Value) -> Result<PrRequest, String> {
    let object = body.as_object().ok_or("Expected a JSON object.")?;
    let host = object
        .get("host")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase())
        .ok_or("Invalid host.")?;
    if !valid_host(&host) {
        return Err("Invalid host.".into());
    }
    let owner = object
        .get("owner")
        .and_then(Value::as_str)
        .ok_or("Invalid owner or repo.")?;
    let repo = object
        .get("repo")
        .and_then(Value::as_str)
        .ok_or("Invalid owner or repo.")?;
    if !valid_segment(owner) || !valid_segment(repo) {
        return Err("Invalid owner or repo.".into());
    }
    let number = object
        .get("number")
        .and_then(Value::as_u64)
        .filter(|number| *number > 0)
        .ok_or("Invalid pull request number.")?;
    let account = match object.get("account") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) if value.is_empty() => None,
        Some(Value::String(value)) if valid_login(value) => Some(value.clone()),
        _ => return Err("Invalid account.".into()),
    };
    Ok(PrRequest {
        host,
        owner: owner.to_string(),
        repo: repo.to_string(),
        number,
        account,
    })
}

pub fn parse_accounts(stdout: &str, host: &str) -> Result<Vec<Account>, GhError> {
    let value: Value = serde_json::from_str(stdout)
        .map_err(|_| GhError::detail("gh auth status returned invalid JSON."))?;
    let Some(list) = value
        .get("hosts")
        .and_then(|hosts| hosts.get(host))
        .and_then(Value::as_array)
    else {
        return Ok(Vec::new());
    };
    let mut accounts = Vec::new();
    for entry in list {
        let Some(login) = entry.get("login").and_then(Value::as_str) else {
            continue;
        };
        let Some(state) = entry.get("state").and_then(Value::as_str) else {
            continue;
        };
        if login.is_empty() || state != "success" {
            continue;
        }
        accounts.push(Account {
            login: login.to_string(),
            active: entry
                .get("active")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        });
    }
    accounts.sort_by(|left, right| right.active.cmp(&left.active));
    Ok(accounts)
}

fn command_failure(output: &CommandOutput) -> String {
    let stderr = output.stderr.trim();
    if !stderr.is_empty() {
        return stderr.to_string();
    }
    let stdout = output.stdout.trim();
    if !stdout.is_empty() {
        return stdout.to_string();
    }
    "gh command failed.".into()
}

pub fn get_accounts(host: &str, runner: &dyn GhRunner) -> Result<Vec<Account>, GhError> {
    let args: Vec<String> = ["auth", "status", "--hostname", host, "--json", "hosts"]
        .iter()
        .map(|value| value.to_string())
        .collect();
    let output = runner.run(&args, None)?;
    if output.stdout.trim().is_empty() {
        if output.success {
            return Ok(Vec::new());
        }
        return Err(GhError::detail(format!(
            "gh auth status failed: {}",
            command_failure(&output)
        )));
    }
    parse_accounts(&output.stdout, host)
}

pub fn get_token(host: &str, login: &str, runner: &dyn GhRunner) -> Result<String, GhError> {
    let args: Vec<String> = ["auth", "token", "--hostname", host, "--user", login]
        .iter()
        .map(|value| value.to_string())
        .collect();
    let output = runner.run(&args, None)?;
    if !output.success {
        return Err(GhError::detail(command_failure(&output)));
    }
    Ok(output.stdout.trim().to_string())
}

pub fn order_accounts(accounts: &[Account], hint: Option<&str>) -> Vec<Account> {
    let Some(hint) = hint.filter(|value| !value.is_empty()) else {
        return accounts.to_vec();
    };
    let Some(position) = accounts
        .iter()
        .position(|account| account.login.eq_ignore_ascii_case(hint))
    else {
        return accounts.to_vec();
    };
    let mut ordered = Vec::with_capacity(accounts.len());
    ordered.push(accounts[position].clone());
    for (index, account) in accounts.iter().enumerate() {
        if index != position {
            ordered.push(account.clone());
        }
    }
    ordered
}

pub fn count_approvals(reviews: &[Value]) -> usize {
    let mut latest: HashMap<String, bool> = HashMap::new();
    for review in reviews {
        let Some(object) = review.as_object() else {
            continue;
        };
        let login = object
            .get("user")
            .and_then(|user| user.get("login"))
            .and_then(Value::as_str)
            .or_else(|| {
                object
                    .get("author")
                    .and_then(|author| author.get("login"))
                    .and_then(Value::as_str)
            });
        let Some(login) = login.filter(|value| !value.is_empty()) else {
            continue;
        };
        let state = object
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase();
        let key = login.to_ascii_lowercase();
        if state == "APPROVED" {
            latest.insert(key, true);
        } else if state == "CHANGES_REQUESTED" || state == "DISMISSED" {
            latest.insert(key, false);
        }
    }
    latest.values().filter(|approved| **approved).count()
}

pub fn summarize_pull(pull: &Value, reviews: &[Value]) -> Option<PrStatus> {
    let object = pull.as_object()?;
    let raw_state = object
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    let merged = object.get("merged").and_then(Value::as_bool) == Some(true)
        || object
            .get("merged_at")
            .and_then(Value::as_str)
            .map(|value| !value.is_empty())
            .unwrap_or(false)
        || raw_state == "MERGED";
    let state = if merged {
        "merged"
    } else if raw_state == "CLOSED" {
        "closed"
    } else {
        "open"
    };
    Some(PrStatus {
        state,
        merged,
        approvals: count_approvals(reviews),
    })
}

fn api_args(host: &str, path: String) -> Vec<String> {
    vec![
        "api".to_string(),
        "--hostname".to_string(),
        host.to_string(),
        path,
    ]
}

fn fetch_pr_for_account(
    request: &PrRequest,
    token: &str,
    runner: &dyn GhRunner,
) -> Result<PrStatus, GhError> {
    let base = format!(
        "repos/{}/{}/pulls/{}",
        request.owner, request.repo, request.number
    );
    let output = runner.run(&api_args(&request.host, base.clone()), Some(token))?;
    if !output.success {
        return Err(GhError::detail(command_failure(&output)));
    }
    let pull: Value = serde_json::from_str(&output.stdout)
        .map_err(|_| GhError::detail("gh api returned invalid pull request JSON."))?;
    let preview = summarize_pull(&pull, &[])
        .ok_or_else(|| GhError::detail("Unexpected pull request response."))?;
    if preview.merged {
        return Ok(preview);
    }

    let mut reviews = Vec::new();
    for page in 1..=10 {
        let query = if page == 1 {
            "?per_page=100".to_string()
        } else {
            format!("?per_page=100&page={page}")
        };
        let output = runner.run(
            &api_args(&request.host, format!("{base}/reviews{query}")),
            Some(token),
        )?;
        if !output.success {
            return Err(GhError::detail(command_failure(&output)));
        }
        let batch: Value = serde_json::from_str(&output.stdout)
            .map_err(|_| GhError::detail("gh api returned invalid reviews JSON."))?;
        let Some(items) = batch.as_array() else {
            return Err(GhError::detail("Unexpected pull request reviews response."));
        };
        reviews.extend(items.iter().cloned());
        if items.len() < 100 {
            break;
        }
    }
    summarize_pull(&pull, &reviews)
        .ok_or_else(|| GhError::detail("Unexpected pull request response."))
}

fn is_no_access(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    if lower.contains("rate limit") || lower.contains("abuse detection") {
        return false;
    }
    lower.contains("http 404")
        || lower.contains("http 403")
        || lower.contains("not found")
        || lower.contains("could not resolve to a repository")
        || lower.contains("resource not accessible")
}

fn truncate_detail(detail: &str) -> String {
    let normalized = detail.split_whitespace().collect::<Vec<_>>().join(" ");
    normalized.chars().take(200).collect()
}

pub fn query_pr_with_accounts(
    request: &PrRequest,
    accounts: &[Account],
    runner: &dyn GhRunner,
) -> PrOutcome {
    if accounts.is_empty() {
        return PrOutcome::NoAccess;
    }
    let mut only_no_access = true;
    let mut last_detail = String::new();
    for account in order_accounts(accounts, request.account.as_deref()) {
        let token = match get_token(&request.host, &account.login, runner) {
            Ok(token) => token,
            Err(error) => {
                if error.missing {
                    return PrOutcome::Unavailable {
                        message: error.detail,
                    };
                }
                only_no_access = false;
                last_detail = error.detail;
                continue;
            }
        };
        if token.is_empty() {
            only_no_access = false;
            last_detail = format!("gh auth token was empty for {}.", account.login);
            continue;
        }
        match fetch_pr_for_account(request, &token, runner) {
            Ok(status) => {
                return PrOutcome::Ok {
                    account: account.login,
                    status,
                }
            }
            Err(error) => {
                if error.missing {
                    return PrOutcome::Unavailable {
                        message: error.detail,
                    };
                }
                if !is_no_access(&error.detail) {
                    only_no_access = false;
                }
                last_detail = error.detail;
            }
        }
    }
    if only_no_access {
        PrOutcome::NoAccess
    } else {
        PrOutcome::Unavailable {
            message: truncate_detail(&last_detail),
        }
    }
}

pub fn query_pr(request: &PrRequest, runner: &dyn GhRunner) -> PrOutcome {
    match get_accounts(&request.host, runner) {
        Ok(accounts) => query_pr_with_accounts(request, &accounts, runner),
        Err(error) => PrOutcome::Unavailable {
            message: error.detail,
        },
    }
}

struct CachedAccounts {
    accounts: Vec<Account>,
    expires: Instant,
}

pub struct BridgeState {
    runner: Arc<dyn GhRunner>,
    accounts_cache: Mutex<HashMap<String, CachedAccounts>>,
    active: AtomicUsize,
}

impl BridgeState {
    pub fn new(runner: Arc<dyn GhRunner>) -> Self {
        Self {
            runner,
            accounts_cache: Mutex::new(HashMap::new()),
            active: AtomicUsize::new(0),
        }
    }

    fn accounts_for(&self, host: &str) -> Result<Vec<Account>, GhError> {
        {
            let cache = self
                .accounts_cache
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if let Some(entry) = cache.get(host) {
                if entry.expires > Instant::now() {
                    return Ok(entry.accounts.clone());
                }
            }
        }
        let accounts = get_accounts(host, self.runner.as_ref())?;
        let mut cache = self
            .accounts_cache
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        cache.insert(
            host.to_string(),
            CachedAccounts {
                accounts: accounts.clone(),
                expires: Instant::now() + ACCOUNTS_TTL,
            },
        );
        Ok(accounts)
    }
}

struct HttpRequest {
    method: String,
    target: String,
    body: Vec<u8>,
}

struct HttpError {
    status: u16,
    message: String,
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

fn read_http_request(stream: &mut TcpStream) -> Result<HttpRequest, HttpError> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(position) = find_header_end(&buffer) {
            break position;
        }
        if buffer.len() > MAX_HEADER_BYTES {
            return Err(HttpError {
                status: 431,
                message: "Request headers are too large.".into(),
            });
        }
        let read = stream.read(&mut chunk).map_err(|_| HttpError {
            status: 400,
            message: "Could not read request.".into(),
        })?;
        if read == 0 {
            return Err(HttpError {
                status: 400,
                message: "Empty request.".into(),
            });
        }
        buffer.extend_from_slice(&chunk[..read]);
    };

    let header_text = String::from_utf8_lossy(&buffer[..header_end]);
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    if method.is_empty() || target.is_empty() {
        return Err(HttpError {
            status: 400,
            message: "Malformed request line.".into(),
        });
    }

    let mut content_length = 0usize;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse::<usize>().map_err(|_| HttpError {
                    status: 400,
                    message: "Invalid Content-Length.".into(),
                })?;
            }
        }
    }
    if content_length > MAX_BODY_BYTES {
        return Err(HttpError {
            status: 413,
            message: "Request body is too large.".into(),
        });
    }

    let mut body = buffer[header_end + 4..].to_vec();
    while body.len() < content_length {
        let read = stream.read(&mut chunk).map_err(|_| HttpError {
            status: 400,
            message: "Could not read request body.".into(),
        })?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
        if body.len() > MAX_BODY_BYTES {
            return Err(HttpError {
                status: 413,
                message: "Request body is too large.".into(),
            });
        }
    }
    body.truncate(content_length);
    Ok(HttpRequest {
        method,
        target,
        body,
    })
}

fn query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let Some((name, value)) = pair.split_once('=') else {
            continue;
        };
        if name == key {
            return Some(value.to_string());
        }
    }
    None
}

fn route(state: &BridgeState, method: &str, path: &str, query: &str, body: &[u8]) -> (u16, Value) {
    if path == "/health" {
        if method != "GET" {
            return (405, json!({"ok": false, "reason": "method-not-allowed"}));
        }
        return (
            200,
            json!({"ok": true, "service": "slick-gh-helper-bridge", "version": 1}),
        );
    }

    if path == "/accounts" {
        if method != "GET" {
            return (405, json!({"ok": false, "reason": "method-not-allowed"}));
        }
        let host = query_param(query, "host")
            .unwrap_or_else(|| "github.com".to_string())
            .trim()
            .to_ascii_lowercase();
        if !valid_host(&host) {
            return (
                400,
                json!({"ok": false, "reason": "bad-request", "message": "Invalid host."}),
            );
        }
        return match state.accounts_for(&host) {
            Ok(accounts) => {
                let items: Vec<Value> = accounts
                    .iter()
                    .map(|account| json!({"login": account.login, "active": account.active}))
                    .collect();
                (200, json!({"ok": true, "host": host, "accounts": items}))
            }
            Err(error) => {
                let (status, reason) = if error.missing {
                    (503, "gh-unavailable")
                } else {
                    (502, "unavailable")
                };
                (
                    status,
                    json!({"ok": false, "reason": reason, "message": error.detail}),
                )
            }
        };
    }

    if path == "/pr" {
        if method != "POST" {
            return (405, json!({"ok": false, "reason": "method-not-allowed"}));
        }
        let body_text = match std::str::from_utf8(body) {
            Ok(text) if !text.trim().is_empty() => text,
            _ => {
                return (
                    400,
                    json!({"ok": false, "reason": "bad-request", "message": "Expected a JSON body."}),
                )
            }
        };
        let value: Value = match serde_json::from_str(body_text) {
            Ok(value) => value,
            Err(_) => {
                return (
                    400,
                    json!({"ok": false, "reason": "bad-request", "message": "Invalid JSON body."}),
                )
            }
        };
        let request = match validate_pr_request(&value) {
            Ok(request) => request,
            Err(message) => {
                return (
                    400,
                    json!({"ok": false, "reason": "bad-request", "message": message}),
                )
            }
        };
        let accounts = match state.accounts_for(&request.host) {
            Ok(accounts) => accounts,
            Err(error) => {
                let (status, reason) = if error.missing {
                    (503, "gh-unavailable")
                } else {
                    (502, "unavailable")
                };
                return (
                    status,
                    json!({"ok": false, "reason": reason, "message": error.detail}),
                );
            }
        };
        match query_pr_with_accounts(&request, &accounts, state.runner.as_ref()) {
            PrOutcome::Ok { account, status } => (
                200,
                json!({
                    "ok": true,
                    "account": account,
                    "status": {
                        "state": status.state,
                        "merged": status.merged,
                        "approvals": status.approvals
                    }
                }),
            ),
            PrOutcome::NoAccess => (200, json!({"ok": false, "reason": "no-access"})),
            PrOutcome::Unavailable { message } => (
                502,
                json!({"ok": false, "reason": "unavailable", "message": message}),
            ),
        }
    } else {
        (404, json!({"ok": false, "reason": "not-found"}))
    }
}

fn send_response(stream: &mut TcpStream, status: u16, payload: &Value) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let body = payload.to_string();
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

struct ActiveGuard {
    state: Arc<BridgeState>,
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        self.state.active.fetch_sub(1, Ordering::Relaxed);
    }
}

fn handle_connection(mut stream: TcpStream, state: &Arc<BridgeState>) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let request = match read_http_request(&mut stream) {
        Ok(request) => request,
        Err(error) => {
            send_response(
                &mut stream,
                error.status,
                &json!({"ok": false, "reason": "bad-request", "message": error.message}),
            );
            return;
        }
    };
    let (path, query) = match request.target.split_once('?') {
        Some((path, query)) => (path, query),
        None => (request.target.as_str(), ""),
    };
    let (status, payload) = route(state, &request.method, path, query, &request.body);
    send_response(&mut stream, status, &payload);
}

pub fn run_server(host: &str, port: u16, runner: Arc<dyn GhRunner>) -> std::io::Result<()> {
    let listener = TcpListener::bind((host, port))?;
    let state = Arc::new(BridgeState::new(runner));
    println!("[gh-helper-bridge] listening on http://{host}:{port}");
    for incoming in listener.incoming() {
        let stream = match incoming {
            Ok(stream) => stream,
            Err(_) => continue,
        };
        if state.active.fetch_add(1, Ordering::Relaxed) >= MAX_CONNECTIONS {
            state.active.fetch_sub(1, Ordering::Relaxed);
            let mut stream = stream;
            send_response(
                &mut stream,
                503,
                &json!({"ok": false, "reason": "busy", "message": "Too many connections."}),
            );
            continue;
        }
        let state_for_worker = Arc::clone(&state);
        let spawn_result = std::thread::Builder::new()
            .name("gh-bridge-conn".into())
            .stack_size(WORKER_STACK_BYTES)
            .spawn(move || {
                let _guard = ActiveGuard {
                    state: Arc::clone(&state_for_worker),
                };
                handle_connection(stream, &state_for_worker);
            });
        if spawn_result.is_err() {
            state.active.fetch_sub(1, Ordering::Relaxed);
        }
    }
    Ok(())
}

pub fn main_from_env() -> Result<(), String> {
    let port = match std::env::var("GH_BRIDGE_PORT") {
        Ok(value) => value
            .parse::<u16>()
            .ok()
            .filter(|port| *port > 0)
            .ok_or("Invalid GH_BRIDGE_PORT.")?,
        Err(_) => DEFAULT_PORT,
    };
    let host = std::env::var("GH_BRIDGE_HOST").unwrap_or_else(|_| DEFAULT_HOST.to_string());
    if !valid_host(&host) && host != "localhost" {
        return Err("Invalid GH_BRIDGE_HOST.".into());
    }
    run_server(&host, port, system_runner()).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestRunner<F>(F);

    impl<F> GhRunner for TestRunner<F>
    where
        F: Fn(&[String], Option<&str>) -> Result<CommandOutput, GhError> + Send + Sync,
    {
        fn run(&self, args: &[String], token: Option<&str>) -> Result<CommandOutput, GhError> {
            (self.0)(args, token)
        }
    }

    fn out(stdout: impl Into<String>) -> Result<CommandOutput, GhError> {
        Ok(CommandOutput {
            stdout: stdout.into(),
            stderr: String::new(),
            success: true,
        })
    }

    fn failed(detail: &str) -> Result<CommandOutput, GhError> {
        Ok(CommandOutput {
            stdout: String::new(),
            stderr: detail.to_string(),
            success: false,
        })
    }

    fn accounts_json() -> String {
        json!({
            "hosts": {
                "github.com": [
                    {"login": "alice", "state": "success", "active": false},
                    {"login": "broken", "state": "failed", "active": false},
                    {"login": "bob", "state": "success", "active": true}
                ]
            }
        })
        .to_string()
    }

    fn request(account: Option<&str>) -> PrRequest {
        PrRequest {
            host: "github.com".into(),
            owner: "acme".into(),
            repo: "app".into(),
            number: 12,
            account: account.map(str::to_string),
        }
    }

    fn arg_value(args: &[String], flag: &str) -> Option<String> {
        args.iter()
            .position(|arg| arg == flag)
            .and_then(|index| args.get(index + 1))
            .cloned()
    }

    #[test]
    fn validates_requests() {
        let valid = json!({
            "host": "GitHub.com",
            "owner": "acme",
            "repo": "app",
            "number": 12,
            "account": "alice"
        });
        assert_eq!(
            validate_pr_request(&valid),
            Ok(PrRequest {
                host: "github.com".into(),
                owner: "acme".into(),
                repo: "app".into(),
                number: 12,
                account: Some("alice".into())
            })
        );
        for invalid in [
            json!(null),
            json!([]),
            json!({"host": "http://github.com/x", "owner": "acme", "repo": "app", "number": 1}),
            json!({"host": "github.com", "owner": "../acme", "repo": "app", "number": 1}),
            json!({"host": "github.com", "owner": "..", "repo": "app", "number": 1}),
            json!({"host": "github.com", "owner": "acme", "repo": "app", "number": 0}),
            json!({"host": "github.com", "owner": "acme", "repo": "app", "number": 1.5}),
            json!({"host": "github.com", "owner": "acme", "repo": "app", "number": 1, "account": "../x"}),
        ] {
            assert!(validate_pr_request(&invalid).is_err());
        }
    }

    #[test]
    fn parses_and_orders_accounts() {
        let accounts = parse_accounts(&accounts_json(), "github.com").unwrap();
        assert_eq!(
            accounts,
            vec![
                Account {
                    login: "bob".into(),
                    active: true
                },
                Account {
                    login: "alice".into(),
                    active: false
                }
            ]
        );
        assert_eq!(
            order_accounts(&accounts, Some("ALICE"))
                .iter()
                .map(|account| account.login.as_str())
                .collect::<Vec<_>>(),
            vec!["alice", "bob"]
        );
        assert_eq!(
            order_accounts(&accounts, Some("unknown"))
                .iter()
                .map(|account| account.login.as_str())
                .collect::<Vec<_>>(),
            vec!["bob", "alice"]
        );
        assert!(parse_accounts("not json", "github.com").is_err());
    }

    #[test]
    fn counts_approvals_and_summarizes_pull() {
        let reviews = vec![
            json!({"user": {"login": "alice"}, "state": "APPROVED"}),
            json!({"user": {"login": "Alice"}, "state": "APPROVED"}),
            json!({"user": {"login": "bob"}, "state": "CHANGES_REQUESTED"}),
            json!({"user": {"login": "bob"}, "state": "APPROVED"}),
            json!({"user": {"login": "carol"}, "state": "APPROVED"}),
            json!({"user": {"login": "carol"}, "state": "DISMISSED"}),
            json!({"user": {"login": "dave"}, "state": "APPROVED"}),
            json!({"user": {"login": "dave"}, "state": "COMMENTED"}),
        ];
        assert_eq!(count_approvals(&reviews), 3);
        assert_eq!(
            summarize_pull(&json!({"state": "open", "merged": false}), &reviews),
            Some(PrStatus {
                state: "open",
                merged: false,
                approvals: 3
            })
        );
        assert_eq!(
            summarize_pull(
                &json!({"state": "closed", "merged_at": "2026-01-01T00:00:00Z"}),
                &[]
            ),
            Some(PrStatus {
                state: "merged",
                merged: true,
                approvals: 0
            })
        );
        assert_eq!(
            summarize_pull(&json!({"state": "closed", "merged": false}), &[]),
            Some(PrStatus {
                state: "closed",
                merged: false,
                approvals: 0
            })
        );
    }

    #[test]
    fn query_uses_hint_and_falls_back_to_other_accounts() {
        let accounts = parse_accounts(&accounts_json(), "github.com").unwrap();
        let token_calls: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let runner = TestRunner(|args: &[String], token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                let login = arg_value(args, "--user").unwrap();
                token_calls.lock().unwrap().push(login.clone());
                return out(format!("token-{login}\n"));
            }
            if token == Some("token-alice") {
                return failed("gh: Not Found (HTTP 404)");
            }
            if token == Some("token-bob") {
                if args.iter().any(|arg| arg.contains("/reviews")) {
                    return out(json!([
                        {"user": {"login": "alice"}, "state": "APPROVED"},
                        {"user": {"login": "bob"}, "state": "APPROVED"}
                    ])
                    .to_string());
                }
                return out(json!({"state": "open", "merged": false}).to_string());
            }
            failed("unexpected token")
        });

        let outcome = query_pr_with_accounts(&request(Some("alice")), &accounts, &runner);
        assert_eq!(
            outcome,
            PrOutcome::Ok {
                account: "bob".into(),
                status: PrStatus {
                    state: "open",
                    merged: false,
                    approvals: 2
                }
            }
        );
        assert_eq!(
            token_calls.lock().unwrap().as_slice(),
            ["alice".to_string(), "bob".to_string()]
        );
    }

    #[test]
    fn query_skips_when_no_account_works_and_reports_failures() {
        let accounts = parse_accounts(&accounts_json(), "github.com").unwrap();
        let runner = TestRunner(|args: &[String], _token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                let login = arg_value(args, "--user").unwrap();
                return out(format!("token-{login}"));
            }
            failed("gh: Not Found (HTTP 404)")
        });
        assert_eq!(
            query_pr_with_accounts(&request(None), &accounts, &runner),
            PrOutcome::NoAccess
        );
        assert_eq!(
            query_pr_with_accounts(&request(None), &[], &runner),
            PrOutcome::NoAccess
        );

        let rate_limited = TestRunner(|args: &[String], _token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                let login = arg_value(args, "--user").unwrap();
                return out(format!("token-{login}"));
            }
            failed("gh: API rate limit exceeded (HTTP 403)")
        });
        let outcome = query_pr_with_accounts(&request(None), &accounts, &rate_limited);
        assert!(matches!(outcome, PrOutcome::Unavailable { .. }));
        if let PrOutcome::Unavailable { message } = outcome {
            assert!(message.to_lowercase().contains("rate limit"));
        }

        let missing = TestRunner(|_args: &[String], _token: Option<&str>| {
            Err(GhError::missing("gh CLI not found on PATH."))
        });
        assert_eq!(
            query_pr(&request(None), &missing),
            PrOutcome::Unavailable {
                message: "gh CLI not found on PATH.".into()
            }
        );
    }

    #[test]
    fn query_skips_reviews_for_merged_prs_and_paginates_otherwise() {
        let accounts = parse_accounts(&accounts_json(), "github.com").unwrap();
        let calls = Mutex::new(Vec::<String>::new());
        let runner = TestRunner(|args: &[String], token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                let login = arg_value(args, "--user").unwrap();
                return out(format!("token-{login}"));
            }
            if let Some(path) = args.get(3) {
                calls.lock().unwrap().push(path.clone());
                if token == Some("token-bob") {
                    if path.contains("/reviews") {
                        return failed("gh: Not Found (HTTP 404)");
                    }
                    return out(
                        json!({"state": "closed", "merged": true, "merged_at": "2026-01-01T00:00:00Z"})
                            .to_string(),
                    );
                }
            }
            failed("gh: Not Found (HTTP 404)")
        });
        let outcome = query_pr_with_accounts(&request(Some("alice")), &accounts, &runner);
        assert_eq!(
            outcome,
            PrOutcome::Ok {
                account: "bob".into(),
                status: PrStatus {
                    state: "merged",
                    merged: true,
                    approvals: 0
                }
            }
        );
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            &[
                "repos/acme/app/pulls/12".to_string(),
                "repos/acme/app/pulls/12".to_string()
            ]
        );

        let many = (0..100)
            .map(|index| json!({"user": {"login": format!("user{index}")}, "state": "APPROVED"}))
            .collect::<Vec<_>>();
        let second_page = json!([{"user": {"login": "last"}, "state": "APPROVED"}]).to_string();
        let first_page = Value::Array(many).to_string();
        let paged_runner = TestRunner(|args: &[String], _token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                return out("token-bob");
            }
            if let Some(path) = args.get(3) {
                if path.contains("page=2") {
                    return out(second_page.clone());
                }
                if path.contains("/reviews") {
                    return out(first_page.clone());
                }
                return out(json!({"state": "open", "merged": false}).to_string());
            }
            failed("unexpected")
        });
        let outcome = query_pr_with_accounts(&request(None), &accounts, &paged_runner);
        assert_eq!(
            outcome,
            PrOutcome::Ok {
                account: "bob".into(),
                status: PrStatus {
                    state: "open",
                    merged: false,
                    approvals: 101
                }
            }
        );
    }

    #[test]
    fn routes_health_accounts_and_pr_requests() {
        let runner = Arc::new(TestRunner(|args: &[String], token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("status")
            {
                return out(accounts_json());
            }
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                let login = arg_value(args, "--user").unwrap();
                return out(format!("token-{login}"));
            }
            if token == Some("token-bob") {
                if args.iter().any(|arg| arg.contains("/reviews")) {
                    return out(
                        json!([{"user": {"login": "alice"}, "state": "APPROVED"}]).to_string()
                    );
                }
                return out(json!({"state": "open", "merged": false}).to_string());
            }
            failed("gh: Not Found (HTTP 404)")
        }));
        let state = BridgeState::new(runner);
        assert_eq!(
            route(&state, "GET", "/health", "", b""),
            (
                200,
                json!({"ok": true, "service": "slick-gh-helper-bridge", "version": 1})
            )
        );
        let (status, accounts_payload) = route(&state, "GET", "/accounts", "host=github.com", b"");
        assert_eq!(status, 200);
        assert_eq!(
            accounts_payload["accounts"],
            json!([
                {"login": "bob", "active": true},
                {"login": "alice", "active": false}
            ])
        );
        let body =
            json!({"host": "github.com", "owner": "acme", "repo": "app", "number": 12}).to_string();
        let (status, pr_payload) = route(&state, "POST", "/pr", "", body.as_bytes());
        assert_eq!(status, 200);
        assert_eq!(pr_payload["account"], "bob");
        assert_eq!(pr_payload["status"]["approvals"], 1);
        let (status, bad_payload) = route(
            &state,
            "POST",
            "/pr",
            "",
            br#"{"host":"github.com","owner":"..","repo":"app","number":1}"#,
        );
        assert_eq!(status, 400);
        assert_eq!(bad_payload["reason"], "bad-request");
    }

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
        let result = run_command_with_timeout(&mut command, Duration::from_millis(120));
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
        let result = run_command_with_timeout(&mut command, Duration::from_secs(2)).unwrap();
        assert_eq!(result.stdout, "hello");
        assert!(result.success);
    }

    #[test]
    fn query_with_no_accounts_is_no_access() {
        let runner = TestRunner(|args: &[String], _token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth") {
                return out(json!({"hosts": {"github.com": []}}).to_string());
            }
            failed("unexpected")
        });
        assert_eq!(query_pr(&request(None), &runner), PrOutcome::NoAccess);
    }
}
