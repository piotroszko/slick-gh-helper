use crate::accounts::{get_accounts, Account};
use crate::gh::{system_runner, GhError, GhRunner};
use crate::http::{read_http_request, send_response};
use crate::pr::{query_pr_with_accounts, validate_pr_request, PrOutcome};
use crate::validation::valid_host;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const DEFAULT_PORT: u16 = 47821;
pub const DEFAULT_HOST: &str = "127.0.0.1";
const MAX_CONNECTIONS: usize = 32;
const WORKER_STACK_BYTES: usize = 256 * 1024;
const ACCOUNTS_TTL: Duration = Duration::from_secs(30);
const IO_TIMEOUT: Duration = Duration::from_secs(10);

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
            PrOutcome::Ok { account, status } => {
                let mut status_json = json!({
                    "state": status.state,
                    "merged": status.merged,
                    "approvals": status.approvals
                });
                if let Some(branch) = status.branch.as_deref() {
                    status_json["branch"] = json!(branch);
                }
                if let Some(source_branch) = status.source_branch.as_deref() {
                    status_json["sourceBranch"] = json!(source_branch);
                }
                (
                    200,
                    json!({
                        "ok": true,
                        "account": account,
                        "status": status_json
                    }),
                )
            }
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
    crate::update::spawn_updater();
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
    use crate::test_support::{accounts_json, arg_value, failed, out, TestRunner};
    use serde_json::json;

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
                return out(
                    json!({
                        "state": "open",
                        "merged": false,
                        "base": {"ref": "staging"},
                        "head": {"ref": "feature/foo"}
                    })
                        .to_string(),
                );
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
        assert_eq!(pr_payload["status"]["branch"], "staging");
        assert_eq!(pr_payload["status"]["sourceBranch"], "feature/foo");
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
}
