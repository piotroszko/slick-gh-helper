use crate::graphql::{fetch_batch, system_runner, GraphqlRunner, MAX_BATCH_SIZE};
use crate::http::{read_http_request, send_response};
use crate::model::PrKey;
use crate::store::{Store, StoredStatus};
use crate::validation::{valid_host, valid_segment};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Read;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const DEFAULT_BIND: &str = "0.0.0.0";
pub const DEFAULT_PORT: u16 = 47822;

const DEFAULT_NEW_PR_DEBOUNCE_MS: u64 = 1_000;
const DEFAULT_LOW_APPROVAL_POLL_MS: u64 = 20_000;
const DEFAULT_HIGH_APPROVAL_POLL_MS: u64 = 5 * 60_000;
const DEFAULT_REQUEST_WAIT_MS: u64 = 15_000;
const DEFAULT_TICK_MS: u64 = 100;
const MAX_REQUEST_PRS: usize = 200;
const MAX_CONNECTIONS: usize = 64;
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const TOKEN_FILE_NAME: &str = "auth-token";

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub bind: String,
    pub port: u16,
    pub data_dir: PathBuf,
    pub new_pr_debounce_ms: u64,
    pub low_approval_poll_ms: u64,
    pub high_approval_poll_ms: u64,
    pub request_wait_ms: u64,
    pub tick_ms: u64,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            bind: DEFAULT_BIND.to_string(),
            port: DEFAULT_PORT,
            data_dir: PathBuf::from("./data"),
            new_pr_debounce_ms: DEFAULT_NEW_PR_DEBOUNCE_MS,
            low_approval_poll_ms: DEFAULT_LOW_APPROVAL_POLL_MS,
            high_approval_poll_ms: DEFAULT_HIGH_APPROVAL_POLL_MS,
            request_wait_ms: DEFAULT_REQUEST_WAIT_MS,
            tick_ms: DEFAULT_TICK_MS,
        }
    }
}

fn env_u64(name: &str, fallback: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(fallback)
}

fn env_u16(name: &str, fallback: u16) -> u16 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(fallback)
}

impl ServerConfig {
    pub fn from_env() -> Self {
        Self {
            bind: std::env::var("GH_HELPER_BIND").unwrap_or_else(|_| DEFAULT_BIND.to_string()),
            port: env_u16("GH_HELPER_PORT", DEFAULT_PORT),
            data_dir: PathBuf::from(
                std::env::var("GH_HELPER_DATA_DIR").unwrap_or_else(|_| "./data".to_string()),
            ),
            new_pr_debounce_ms: env_u64(
                "GH_HELPER_NEW_PR_DEBOUNCE_MS",
                DEFAULT_NEW_PR_DEBOUNCE_MS,
            ),
            low_approval_poll_ms: env_u64(
                "GH_HELPER_LOW_APPROVAL_POLL_MS",
                DEFAULT_LOW_APPROVAL_POLL_MS,
            ),
            high_approval_poll_ms: env_u64(
                "GH_HELPER_HIGH_APPROVAL_POLL_MS",
                DEFAULT_HIGH_APPROVAL_POLL_MS,
            ),
            request_wait_ms: env_u64("GH_HELPER_REQUEST_WAIT_MS", DEFAULT_REQUEST_WAIT_MS),
            tick_ms: env_u64("GH_HELPER_TICK_MS", DEFAULT_TICK_MS),
        }
    }
}

fn generate_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    let random = std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes));
    if random.is_err() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos() as u64)
            .unwrap_or(0);
        let mut state = nanos ^ ((std::process::id() as u64) << 32) | 1;
        for byte in &mut bytes {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            *byte = (state & 0xff) as u8;
        }
    }
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn load_or_create_token(data_dir: &Path) -> Result<String, String> {
    std::fs::create_dir_all(data_dir)
        .map_err(|error| format!("Could not create data directory: {error}"))?;
    let path = data_dir.join(TOKEN_FILE_NAME);
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let token = existing.trim().to_string();
        if token.len() >= 16 {
            return Ok(token);
        }
    }
    let token = generate_token()?;
    std::fs::write(&path, format!("{token}\n"))
        .map_err(|error| format!("Could not persist auth token: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(token)
}

fn current_time_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

struct Inner {
    statuses: HashMap<PrKey, StoredStatus>,
    pending_new: BTreeSet<PrKey>,
    pending_deadline: Option<Instant>,
    in_flight: HashSet<PrKey>,
}

pub struct ServerState {
    config: ServerConfig,
    runner: Box<dyn GraphqlRunner>,
    store: Mutex<Store>,
    token: String,
    inner: Mutex<Inner>,
    notify: Condvar,
}

fn parse_pr_item(value: &Value) -> Option<PrKey> {
    let object = value.as_object()?;
    let host = object
        .get("host")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase())?;
    if !valid_host(&host) {
        return None;
    }
    let owner = object.get("owner").and_then(Value::as_str)?;
    let repo = object.get("repo").and_then(Value::as_str)?;
    if !valid_segment(owner) || !valid_segment(repo) {
        return None;
    }
    let number = object
        .get("number")
        .and_then(Value::as_u64)
        .filter(|number| *number > 0)?;
    Some(PrKey::new(&host, owner, repo, number))
}

fn needs_refresh(entry: &StoredStatus, now_ms: i64, config: &ServerConfig) -> bool {
    if entry.status.merged {
        return false;
    }
    let interval = if entry.status.approvals >= 2 {
        config.high_approval_poll_ms
    } else {
        config.low_approval_poll_ms
    };
    now_ms.saturating_sub(entry.fetched_at_ms) >= interval as i64
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut difference = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        difference |= a ^ b;
    }
    difference == 0
}

impl ServerState {
    fn open(
        config: ServerConfig,
        token: String,
        runner: Box<dyn GraphqlRunner>,
    ) -> Result<Self, String> {
        let store = Store::open(&config.data_dir.join("status.sqlite3"))?;
        let statuses = store.load_all()?;
        Ok(Self {
            config,
            runner,
            store: Mutex::new(store),
            token,
            inner: Mutex::new(Inner {
                statuses,
                pending_new: BTreeSet::new(),
                pending_deadline: None,
                in_flight: HashSet::new(),
            }),
            notify: Condvar::new(),
        })
    }

    fn authorized(&self, authorization: Option<&str>) -> bool {
        let Some(header) = authorization else {
            return false;
        };
        let mut parts = header.splitn(2, ' ');
        let Some(scheme) = parts.next() else {
            return false;
        };
        if !scheme.eq_ignore_ascii_case("bearer") {
            return false;
        }
        let Some(token) = parts.next() else {
            return false;
        };
        constant_time_eq(token.trim().as_bytes(), self.token.as_bytes())
    }

    fn handle_status(&self, body: &[u8]) -> (u16, Value) {
        let parsed: Value = match serde_json::from_slice(body) {
            Ok(value) => value,
            Err(_) => {
                return (
                    400,
                    json!({"ok": false, "reason": "bad-request", "message": "Invalid JSON body."}),
                );
            }
        };
        let prs = match parsed.get("prs").and_then(Value::as_array) {
            Some(prs) => prs,
            None => {
                return (
                    400,
                    json!({"ok": false, "reason": "bad-request", "message": "Missing prs array."}),
                );
            }
        };
        if prs.len() > MAX_REQUEST_PRS {
            return (
                400,
                json!({"ok": false, "reason": "bad-request", "message": "Too many PRs in request."}),
            );
        }

        let mut requested = Vec::new();
        let mut seen = HashSet::new();
        for item in prs {
            let Some(pr) = parse_pr_item(item) else {
                return (
                    400,
                    json!({"ok": false, "reason": "bad-request", "message": "Invalid PR reference."}),
                );
            };
            if seen.insert(pr.clone()) {
                requested.push(pr);
            }
        }

        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let now = Instant::now();
        let mut wait_prs = Vec::new();
        let mut added_new = false;
        for pr in &requested {
            if inner.statuses.contains_key(pr) {
                continue;
            }
            if inner.in_flight.contains(pr) {
                wait_prs.push(pr.clone());
                continue;
            }
            if inner.pending_new.insert(pr.clone()) {
                added_new = true;
            }
            wait_prs.push(pr.clone());
        }
        if added_new && inner.pending_deadline.is_none() {
            inner.pending_deadline = Some(
                now + Duration::from_millis(self.config.new_pr_debounce_ms),
            );
        }

        if !wait_prs.is_empty() {
            let deadline = Instant::now() + Duration::from_millis(self.config.request_wait_ms);
            loop {
                let done = wait_prs.iter().all(|pr| {
                    inner.statuses.contains_key(pr)
                        || (!inner.pending_new.contains(pr) && !inner.in_flight.contains(pr))
                });
                if done {
                    break;
                }
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                let remaining = deadline.saturating_duration_since(now);
                let (guard, _) = self
                    .notify
                    .wait_timeout(inner, remaining)
                    .unwrap_or_else(|error| error.into_inner());
                inner = guard;
            }
        }

        let mut statuses = Map::new();
        for pr in &requested {
            if let Some(entry) = inner.statuses.get(pr) {
                statuses.insert(pr.key(), entry.status.to_json());
            }
        }
        (
            200,
            json!({
                "ok": true,
                "statuses": statuses,
            }),
        )
    }

    fn route(
        &self,
        method: &str,
        target: &str,
        authorization: Option<&str>,
        body: &[u8],
    ) -> (u16, Value) {
        let path = target.split('?').next().unwrap_or(target);
        if path == "/health" {
            if method != "GET" {
                return (405, json!({"ok": false, "reason": "method-not-allowed"}));
            }
            return (
                200,
                json!({"ok": true, "service": "slick-gh-helper-server", "version": 1}),
            );
        }
        if path == "/status" {
            if method != "POST" {
                return (405, json!({"ok": false, "reason": "method-not-allowed"}));
            }
            if !self.authorized(authorization) {
                return (
                    401,
                    json!({"ok": false, "reason": "unauthorized", "message": "Invalid or missing server token."}),
                );
            }
            return self.handle_status(body);
        }
        (404, json!({"ok": false, "reason": "not-found"}))
    }

    fn run_fetch_batch(&self, batch: Vec<PrKey>, is_new: bool) {
        let result = fetch_batch(self.runner.as_ref(), &batch);
        let now_ms = current_time_ms();
        let mut updates: Vec<(PrKey, Option<crate::model::PrStatus>)> = Vec::new();
        match result {
            Ok(results) => {
                for pr in &batch {
                    let status = results.get(pr).cloned().flatten();
                    updates.push((pr.clone(), status));
                }
            }
            Err(message) => {
                eprintln!("[gh-helper-server] GraphQL batch failed: {message}");
                for pr in &batch {
                    updates.push((pr.clone(), None));
                }
            }
        }

        {
            let store = self.store.lock().unwrap_or_else(|error| error.into_inner());
            for (pr, status) in &updates {
                match status {
                    Some(status) => {
                        if let Err(error) = store.upsert(pr, status, now_ms) {
                            eprintln!("[gh-helper-server] Could not persist status: {error}");
                        }
                    }
                    None if !is_new => {
                        if let Err(error) = store.touch(pr, now_ms) {
                            eprintln!("[gh-helper-server] Could not update fetch time: {error}");
                        }
                    }
                    None => {}
                }
            }
        }

        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        for (pr, status) in updates {
            match status {
                Some(status) => {
                    inner.statuses.insert(
                        pr.clone(),
                        StoredStatus {
                            status,
                            fetched_at_ms: now_ms,
                        },
                    );
                }
                None if !is_new => {
                    if let Some(entry) = inner.statuses.get_mut(&pr) {
                        entry.fetched_at_ms = now_ms;
                    }
                }
                None => {}
            }
            if is_new {
                inner.in_flight.remove(&pr);
            }
        }
        if is_new {
            for pr in &batch {
                inner.in_flight.remove(pr);
            }
        }
        self.notify.notify_all();
    }

    fn scheduler_tick(&self) {
        let now_instant = Instant::now();
        let pending_batch = {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let due = inner
                .pending_deadline
                .map(|deadline| deadline <= now_instant)
                .unwrap_or(false)
                && !inner.pending_new.is_empty();
            if due {
                let mut batch = Vec::new();
                while batch.len() < MAX_BATCH_SIZE {
                    let Some(pr) = inner.pending_new.iter().next().cloned() else {
                        break;
                    };
                    inner.pending_new.remove(&pr);
                    if inner.in_flight.insert(pr.clone()) {
                        batch.push(pr);
                    }
                }
                if inner.pending_new.is_empty() {
                    inner.pending_deadline = None;
                } else {
                    inner.pending_deadline = Some(now_instant);
                }
                batch
            } else {
                Vec::new()
            }
        };
        if !pending_batch.is_empty() {
            self.run_fetch_batch(pending_batch, true);
            return;
        }

        let now_ms = current_time_ms();
        let known_batch = {
            let inner = self
                .inner
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            inner
                .statuses
                .iter()
                .filter(|(_, entry)| needs_refresh(entry, now_ms, &self.config))
                .map(|(pr, _)| pr.clone())
                .take(MAX_BATCH_SIZE)
                .collect::<Vec<_>>()
        };
        if !known_batch.is_empty() {
            self.run_fetch_batch(known_batch, false);
        }
    }
}

fn handle_connection(state: Arc<ServerState>, mut stream: TcpStream) {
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
    let (status, payload) = state.route(
        &request.method,
        &request.target,
        request.authorization.as_deref(),
        &request.body,
    );
    send_response(&mut stream, status, &payload);
}

pub fn run_server_with_runner(
    config: ServerConfig,
    token: String,
    runner: Box<dyn GraphqlRunner>,
) -> Result<(), String> {
    let state = Arc::new(ServerState::open(config.clone(), token, runner)?);
    let listener = TcpListener::bind(format!("{}:{}", config.bind, config.port))
        .map_err(|error| format!("Could not bind server: {error}"))?;
    println!(
        "[gh-helper-server] listening on http://{}:{}",
        config.bind, config.port
    );

    let scheduler_state = Arc::clone(&state);
    let tick_ms = config.tick_ms.max(1);
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(tick_ms));
        scheduler_state.scheduler_tick();
    });

    let active = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming() {
        let Ok(stream) = stream else {
            continue;
        };
        if active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            active.fetch_sub(1, Ordering::SeqCst);
            continue;
        }
        let state = Arc::clone(&state);
        let active = Arc::clone(&active);
        thread::spawn(move || {
            handle_connection(state, stream);
            active.fetch_sub(1, Ordering::SeqCst);
        });
    }
    Ok(())
}

pub fn run_server(config: ServerConfig, token: String) -> Result<(), String> {
    run_server_with_runner(config, token, system_runner())
}

pub fn main_from_env() -> Result<(), String> {
    let config = ServerConfig::from_env();
    let token = load_or_create_token(&config.data_dir)?;
    println!("[gh-helper-server] auth token: {token}");
    run_server(config, token)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::AtomicBool;
    use std::sync::Mutex;

    struct FakeRunner {
        requests: Arc<Mutex<Vec<crate::graphql::GraphqlRequest>>>,
        open_counter: Mutex<usize>,
    }

    impl GraphqlRunner for FakeRunner {
        fn run(&self, request: &crate::graphql::GraphqlRequest) -> Result<Value, String> {
            self.requests
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(request.clone());
            let variables = request
                .variables
                .as_object()
                .ok_or_else(|| "missing variables".to_string())?;
            let mut data = Map::new();
            let mut index = 0;
            while variables.contains_key(&format!("owner{index}")) {
                let number = variables
                    .get(&format!("number{index}"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let status = if number == 3 {
                    json!({
                        "pullRequest": {
                            "state": "MERGED",
                            "merged": true,
                            "mergedAt": "2026-01-01T00:00:00Z",
                            "baseRefName": "main",
                            "headRefName": "feature/merged",
                            "reviews": {"nodes": []}
                        }
                    })
                } else if number == 2 {
                    json!({
                        "pullRequest": {
                            "state": "OPEN",
                            "merged": false,
                            "mergedAt": null,
                            "baseRefName": "main",
                            "headRefName": "feature/high",
                            "reviews": {"nodes": [
                                {"author": {"login": "alice"}, "state": "APPROVED"},
                                {"author": {"login": "bob"}, "state": "APPROVED"}
                            ]}
                        }
                    })
                } else {
                    let count = {
                        let mut counter = self
                            .open_counter
                            .lock()
                            .unwrap_or_else(|error| error.into_inner());
                        *counter += 1;
                        *counter
                    };
                    json!({
                        "pullRequest": {
                            "state": "OPEN",
                            "merged": false,
                            "mergedAt": null,
                            "baseRefName": "main",
                            "headRefName": format!("feature/{count}"),
                            "reviews": {"nodes": []}
                        }
                    })
                };
                data.insert(format!("pr{index}"), status);
                index += 1;
            }
            Ok(json!({"data": data}))
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "slick-gh-helper-server-{name}-{}-{nanos}",
            std::process::id()
        ))
    }

    fn test_config(dir: &Path) -> ServerConfig {
        ServerConfig {
            bind: "127.0.0.1".to_string(),
            port: 0,
            data_dir: dir.to_path_buf(),
            new_pr_debounce_ms: 40,
            low_approval_poll_ms: 20_000,
            high_approval_poll_ms: 300_000,
            request_wait_ms: 2_000,
            tick_ms: 5,
        }
    }

    fn request_body(numbers: &[u64]) -> Vec<u8> {
        let prs: Vec<Value> = numbers
            .iter()
            .map(|number| {
                json!({"host": "github.com", "owner": "acme", "repo": "app", "number": number})
            })
            .collect();
        serde_json::to_vec(&json!({"prs": prs})).unwrap()
    }

    #[test]
    fn token_is_generated_once_and_reused() {
        let dir = temp_dir("token");
        let first = load_or_create_token(&dir).unwrap();
        let second = load_or_create_token(&dir).unwrap();
        assert!(first.len() >= 32);
        assert_eq!(first, second);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn requires_bearer_token_for_status_requests() {
        let dir = temp_dir("auth");
        let runner = Box::new(FakeRunner {
            requests: Arc::new(Mutex::new(Vec::new())),
            open_counter: Mutex::new(0),
        });
        let state = ServerState::open(test_config(&dir), "secret-token".into(), runner).unwrap();
        let body = request_body(&[1]);
        assert_eq!(state.route("POST", "/status", None, &body).0, 401);
        assert_eq!(
            state.route("POST", "/status", Some("Bearer wrong"), &body).0,
            401
        );
        assert_eq!(state.route("GET", "/health", None, b"").0, 200);
        let (status, payload) = state.route(
            "POST",
            "/status",
            Some("Bearer secret-token"),
            &request_body(&[]),
        );
        assert_eq!(status, 200);
        assert_eq!(payload["statuses"].as_object().unwrap().len(), 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn coalesces_nearby_new_pr_requests_into_one_graphql_batch() {
        let dir = temp_dir("batch");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let runner = Box::new(FakeRunner {
            requests: Arc::clone(&requests),
            open_counter: Mutex::new(0),
        });
        let state = Arc::new(
            ServerState::open(test_config(&dir), "secret-token".into(), runner).unwrap(),
        );
        let stop = Arc::new(AtomicBool::new(false));
        let scheduler_state = Arc::clone(&state);
        let scheduler_stop = Arc::clone(&stop);
        let scheduler = thread::spawn(move || {
            while !scheduler_stop.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(5));
                scheduler_state.scheduler_tick();
            }
        });

        let first_state = Arc::clone(&state);
        let first = thread::spawn(move || {
            first_state.route(
                "POST",
                "/status",
                Some("Bearer secret-token"),
                &request_body(&[1]),
            )
        });
        while state
            .inner
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .pending_new
            .is_empty()
        {
            thread::sleep(Duration::from_millis(2));
        }
        let second = state.route(
            "POST",
            "/status",
            Some("Bearer secret-token"),
            &request_body(&[2]),
        );
        let first = first.join().unwrap();
        assert_eq!(first.0, 200);
        assert_eq!(second.0, 200);
        assert_eq!(first.1["statuses"]["github.com/acme/app#1"]["state"], "open");
        assert_eq!(
            second.1["statuses"]["github.com/acme/app#2"]["approvals"],
            2
        );
        stop.store(true, Ordering::SeqCst);
        scheduler.join().unwrap();

        {
            let inner = state
                .inner
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            assert_eq!(inner.statuses.len(), 2);
        }
        let recorded = requests
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        assert_eq!(recorded.len(), 1);
        let variables = recorded[0].variables.as_object().unwrap();
        assert!(variables.contains_key("owner0"));
        assert!(variables.contains_key("owner1"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn skips_refreshing_merged_and_high_approval_prs_until_due() {
        let open = StoredStatus {
            status: crate::model::PrStatus {
                state: "open".into(),
                merged: false,
                approvals: 0,
                branch: None,
                source_branch: None,
            },
            fetched_at_ms: 1_000,
        };
        let high = StoredStatus {
            status: crate::model::PrStatus {
                state: "open".into(),
                merged: false,
                approvals: 2,
                branch: None,
                source_branch: None,
            },
            fetched_at_ms: 1_000,
        };
        let merged = StoredStatus {
            status: crate::model::PrStatus {
                state: "merged".into(),
                merged: true,
                approvals: 0,
                branch: None,
                source_branch: None,
            },
            fetched_at_ms: 1_000,
        };
        let config = ServerConfig::default();
        assert!(needs_refresh(&open, 21_000, &config));
        assert!(!needs_refresh(&high, 21_000, &config));
        assert!(needs_refresh(&high, 301_000, &config));
        assert!(!needs_refresh(&merged, 10_000_000_000, &config));
    }
}
