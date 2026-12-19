use crate::graphql::{fetch_batch, system_runner, GraphqlRunner, MAX_BATCH_SIZE};
use crate::model::{PrKey, PrStatus};
use crate::store::{Store, StoredStatus};
use crate::validation::{valid_host, valid_segment};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const DEFAULT_BIND: &str = "0.0.0.0";
pub const DEFAULT_PORT: u16 = 47822;

const DEFAULT_NEW_PR_DEBOUNCE_MS: u64 = 1_000;
const DEFAULT_LOW_APPROVAL_POLL_MS: u64 = 20_000;
const DEFAULT_HIGH_APPROVAL_POLL_MS: u64 = 5 * 60_000;
const DEFAULT_TICK_MS: u64 = 100;
const MAX_REQUEST_PRS: usize = 2000;
const MAX_CONNECTIONS: usize = 64;
const MAX_MESSAGE_BYTES: usize = 1024 * 1024;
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
            tick_ms: env_u64("GH_HELPER_TICK_MS", DEFAULT_TICK_MS),
        }
    }
}

fn generate_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| format!("Could not generate auth token: {error}"))?;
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

struct ClientSubscriptions {
    outbound: tokio::sync::mpsc::UnboundedSender<Value>,
    prs: HashSet<PrKey>,
}

struct Inner {
    statuses: HashMap<PrKey, StoredStatus>,
    pending_new: BTreeSet<PrKey>,
    pending_deadline: Option<Instant>,
    in_flight: HashSet<PrKey>,
    retry_new: HashMap<PrKey, Instant>,
    clients: HashMap<u64, ClientSubscriptions>,
}

pub struct ServerState {
    config: ServerConfig,
    runner: Box<dyn GraphqlRunner>,
    store: Mutex<Store>,
    token: String,
    inner: Mutex<Inner>,
    next_client_id: AtomicU64,
    connections: Arc<tokio::sync::Semaphore>,
}

fn parse_prs(value: &Value) -> Result<Vec<PrKey>, String> {
    let prs = value
        .get("prs")
        .and_then(Value::as_array)
        .ok_or_else(|| "Missing prs array.".to_string())?;
    if prs.len() > MAX_REQUEST_PRS {
        return Err("Too many PRs in request.".to_string());
    }
    let mut requested = Vec::new();
    let mut seen = HashSet::new();
    for item in prs {
        let object = item
            .as_object()
            .ok_or_else(|| "Invalid PR reference.".to_string())?;
        let host = object
            .get("host")
            .and_then(Value::as_str)
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| valid_host(value))
            .ok_or_else(|| "Invalid PR reference.".to_string())?;
        let owner = object
            .get("owner")
            .and_then(Value::as_str)
            .filter(|value| valid_segment(value))
            .ok_or_else(|| "Invalid PR reference.".to_string())?;
        let repo = object
            .get("repo")
            .and_then(Value::as_str)
            .filter(|value| valid_segment(value))
            .ok_or_else(|| "Invalid PR reference.".to_string())?;
        let number = object
            .get("number")
            .and_then(Value::as_u64)
            .filter(|number| *number > 0)
            .ok_or_else(|| "Invalid PR reference.".to_string())?;
        let pr = PrKey::new(&host, owner, repo, number);
        if seen.insert(pr.clone()) {
            requested.push(pr);
        }
    }
    Ok(requested)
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

fn ws_error(reason: &str, message: &str) -> Value {
    json!({"type": "error", "reason": reason, "message": message})
}

fn parse_auth_token(text: &str) -> Result<String, String> {
    let parsed: Value = serde_json::from_str(text).map_err(|_| "Invalid JSON message.")?;
    if parsed.get("type").and_then(Value::as_str) != Some("auth") {
        return Err("First WebSocket message must be auth.".into());
    }
    parsed
        .get("token")
        .and_then(Value::as_str)
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "Missing server token.".into())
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
                retry_new: HashMap::new(),
                clients: HashMap::new(),
            }),
            next_client_id: AtomicU64::new(1),
            connections: Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS)),
        })
    }

    fn authorized_token(&self, token: &str) -> bool {
        constant_time_eq(token.as_bytes(), self.token.as_bytes())
    }

    fn handle_watch(&self, client_id: u64, prs: Vec<PrKey>) -> Value {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(client) = inner.clients.get_mut(&client_id) {
            client.prs = prs.iter().cloned().collect();
        }
        let now = Instant::now();
        let mut added_new = false;
        for pr in &prs {
            if inner.statuses.contains_key(pr)
                || inner.in_flight.contains(pr)
                || inner.pending_new.contains(pr)
                || inner.retry_new.contains_key(pr)
            {
                continue;
            }
            if inner.pending_new.insert(pr.clone()) {
                added_new = true;
            }
        }
        if added_new && inner.pending_deadline.is_none() {
            inner.pending_deadline = Some(now + Duration::from_millis(self.config.new_pr_debounce_ms));
        }
        let mut statuses = Map::new();
        for pr in &prs {
            if let Some(entry) = inner.statuses.get(pr) {
                statuses.insert(pr.key(), entry.status.to_json());
            }
        }
        json!({"type": "statuses", "statuses": statuses})
    }

    fn handle_client_text(&self, client_id: u64, text: &str) -> Value {
        let parsed: Value = match serde_json::from_str(text) {
            Ok(value) => value,
            Err(_) => return ws_error("bad-request", "Invalid JSON message."),
        };
        if parsed.get("type").and_then(Value::as_str) != Some("watch") {
            return ws_error("bad-request", "Expected a watch message.");
        }
        match parse_prs(&parsed) {
            Ok(prs) => self.handle_watch(client_id, prs),
            Err(message) => ws_error("bad-request", &message),
        }
    }


    fn broadcast_statuses(&self, statuses: &[(PrKey, PrStatus)]) {
        if statuses.is_empty() {
            return;
        }
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        for client in inner.clients.values() {
            let mut payload = Map::new();
            for (pr, status) in statuses {
                if client.prs.contains(pr) {
                    payload.insert(pr.key(), status.to_json());
                }
            }
            if !payload.is_empty() {
                let _ = client
                    .outbound
                    .send(json!({"type": "statuses", "statuses": payload}));
            }
        }
    }

    fn run_fetch_batch(&self, batch: Vec<PrKey>, is_new: bool) {
        let result = fetch_batch(self.runner.as_ref(), &batch);
        let now_ms = current_time_ms();
        let mut updates: Vec<(PrKey, Option<PrStatus>)> = Vec::new();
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

        let mut changed = Vec::new();
        {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            for (pr, status) in &updates {
                match status {
                    Some(status) => {
                        inner.statuses.insert(
                            pr.clone(),
                            StoredStatus {
                                status: status.clone(),
                                fetched_at_ms: now_ms,
                            },
                        );
                        changed.push((pr.clone(), status.clone()));
                    }
                    None if !is_new => {
                        if let Some(entry) = inner.statuses.get_mut(pr) {
                            entry.fetched_at_ms = now_ms;
                        }
                    }
                    None => {}
                }
                if is_new {
                    inner.in_flight.remove(pr);
                }
            }
            if is_new {
                let retry_deadline =
                    Instant::now() + Duration::from_millis(self.config.low_approval_poll_ms);
                for (pr, status) in &updates {
                    if status.is_none()
                        && inner.clients.values().any(|client| client.prs.contains(pr))
                    {
                        inner.retry_new.insert(pr.clone(), retry_deadline);
                    }
                }
            }
        }
        self.broadcast_statuses(&changed);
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

        let retry_batch = {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let subscribed: HashSet<PrKey> = inner
                .clients
                .values()
                .flat_map(|client| client.prs.iter().cloned())
                .collect();
            let stale: Vec<PrKey> = inner
                .retry_new
                .keys()
                .filter(|pr| !subscribed.contains(*pr))
                .cloned()
                .collect();
            for pr in stale {
                inner.retry_new.remove(&pr);
            }
            let due: Vec<PrKey> = inner
                .retry_new
                .iter()
                .filter(|(pr, deadline)| **deadline <= now_instant && subscribed.contains(*pr))
                .map(|(pr, _)| pr.clone())
                .collect();
            let mut batch = Vec::new();
            for pr in due {
                inner.retry_new.remove(&pr);
                if !inner.statuses.contains_key(&pr)
                    && !inner.in_flight.contains(&pr)
                    && !inner.pending_new.contains(&pr)
                    && inner.in_flight.insert(pr.clone())
                {
                    batch.push(pr);
                    if batch.len() >= MAX_BATCH_SIZE {
                        break;
                    }
                }
            }
            batch
        };
        if !retry_batch.is_empty() {
            self.run_fetch_batch(retry_batch, true);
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

async fn send_ws_json(
    socket: &mut WebSocket,
    payload: &Value,
) -> Result<(), axum::Error> {
    socket
        .send(Message::Text(payload.to_string().into()))
        .await
}

async fn reject_websocket(socket: &mut WebSocket, message: &str) {
    let payload = ws_error("unauthorized", message);
    let _ = send_ws_json(socket, &payload).await;
    let _ = socket.send(Message::Close(None)).await;
}

async fn read_auth_token(socket: &mut WebSocket) -> Result<String, String> {
    loop {
        match socket.recv().await {
            Some(Ok(Message::Text(text))) => return parse_auth_token(text.as_str()),
            Some(Ok(Message::Close(_))) | None => return Err(String::new()),
            Some(Ok(_)) => continue,
            Some(Err(_)) => return Err(String::new()),
        }
    }
}

async fn handle_socket(state: Arc<ServerState>, mut socket: WebSocket) {
    let Ok(_connection_permit) = Arc::clone(&state.connections).try_acquire_owned() else {
        let payload = ws_error("too-many-connections", "Too many connections.");
        let _ = send_ws_json(&mut socket, &payload).await;
        let _ = socket.send(Message::Close(None)).await;
        return;
    };
    let token = match tokio::time::timeout(IO_TIMEOUT, read_auth_token(&mut socket)).await {
        Ok(Ok(token)) => token,
        Ok(Err(message)) if message.is_empty() => return,
        Ok(Err(message)) => {
            reject_websocket(&mut socket, &message).await;
            return;
        }
        Err(_) => return,
    };
    if !state.authorized_token(&token) {
        reject_websocket(&mut socket, "Invalid or missing server token.").await;
        return;
    }

    let (outbound, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    let client_id = state.next_client_id.fetch_add(1, Ordering::Relaxed);
    {
        let mut inner = state
            .inner
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        inner.clients.insert(
            client_id,
            ClientSubscriptions {
                outbound,
                prs: HashSet::new(),
            },
        );
    }

    if send_ws_json(&mut socket, &json!({"type": "auth", "ok": true}))
        .await
        .is_err()
    {
        state
            .inner
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clients
            .remove(&client_id);
        return;
    }

    loop {
        tokio::select! {
            payload = receiver.recv() => match payload {
                Some(payload) => {
                    if send_ws_json(&mut socket, &payload).await.is_err() {
                        break;
                    }
                }
                None => break,
            },
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    let response = state.handle_client_text(client_id, text.as_str());
                    if send_ws_json(&mut socket, &response).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Close(_))) | None => break,
                Some(Ok(_)) => {}
                Some(Err(_)) => break,
            },
        }
    }
    state
        .inner
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clients
        .remove(&client_id);
}

async fn health() -> Json<Value> {
    Json(json!({
        "ok": true,
        "service": "slick-gh-helper-server",
        "version": 1
    }))
}

async fn ws_handler(
    upgrade: WebSocketUpgrade,
    State(state): State<Arc<ServerState>>,
) -> Response {
    upgrade
        .max_message_size(MAX_MESSAGE_BYTES)
        .max_frame_size(MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| handle_socket(state, socket))
}

async fn serve_listener(
    state: Arc<ServerState>,
    listener: tokio::net::TcpListener,
    tick_ms: u64,
) -> Result<(), String> {
    let scheduler_state = Arc::clone(&state);
    let tick_ms = tick_ms.max(1);
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(tick_ms));
        scheduler_state.scheduler_tick();
    });

    let app = Router::new()
        .route("/health", get(health))
        .route("/ws", get(ws_handler))
        .with_state(state);
    axum::serve(listener, app)
        .await
        .map_err(|error| format!("Server error: {error}"))
}

pub fn run_server_with_runner(
    config: ServerConfig,
    token: String,
    runner: Box<dyn GraphqlRunner>,
) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("Could not start runtime: {error}"))?;
    let state = Arc::new(ServerState::open(config.clone(), token, runner)?);
    let std_listener = std::net::TcpListener::bind(format!("{}:{}", config.bind, config.port))
        .map_err(|error| format!("Could not bind server: {error}"))?;
    std_listener
        .set_nonblocking(true)
        .map_err(|error| format!("Could not configure listener: {error}"))?;
    println!(
        "[gh-helper-server] listening on http://{}:{} (WebSocket /ws)",
        config.bind, config.port
    );
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::from_std(std_listener)
            .map_err(|error| format!("Could not configure listener: {error}"))?;
        serve_listener(state, listener, config.tick_ms).await
    })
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
    use std::io::{Read, Write};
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
            new_pr_debounce_ms: 60,
            low_approval_poll_ms: 20_000,
            high_approval_poll_ms: 300_000,
            tick_ms: 5,
        }
    }

    type TestWebSocket =
        tungstenite::protocol::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>;

    fn start_test_server(
        dir: &Path,
        runner: Box<dyn GraphqlRunner>,
    ) -> String {
        let state = Arc::new(
            ServerState::open(test_config(dir), "secret-token".into(), runner).unwrap(),
        );
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async move {
                let listener = tokio::net::TcpListener::from_std(listener).unwrap();
                let _ = serve_listener(state, listener, 5).await;
            });
        });
        format!("ws://{addr}/ws")
    }

    fn http_request(addr: &str, request: &str) -> String {
        let mut stream = std::net::TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        response
    }

    fn ws_connect(url: &str) -> TestWebSocket {
        let (websocket, _) = tungstenite::connect(url).unwrap();
        websocket
    }

    fn ws_send_json(websocket: &mut TestWebSocket, payload: &Value) {
        websocket
            .send(tungstenite::Message::text(payload.to_string()))
            .unwrap();
    }

    fn ws_read_json(websocket: &mut TestWebSocket) -> Value {
        loop {
            match websocket.read().unwrap() {
                tungstenite::Message::Text(text) => {
                    return serde_json::from_str(text.as_str()).unwrap();
                }
                tungstenite::Message::Close(_) => panic!("WebSocket closed before message"),
                _ => {}
            }
        }
    }

    fn ws_read_statuses_until(websocket: &mut TestWebSocket, keys: &[&str]) -> Value {
        loop {
            let message = ws_read_json(websocket);
            if message.get("type").and_then(Value::as_str) != Some("statuses") {
                continue;
            }
            let statuses = message.get("statuses").and_then(Value::as_object).unwrap();
            if keys.iter().all(|key| statuses.contains_key(*key)) {
                return message;
            }
        }
    }

    fn pr_json(number: u64) -> Value {
        json!({"host": "github.com", "owner": "acme", "repo": "app", "number": number})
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
    fn health_route_works_without_auth_and_status_http_route_is_gone() {
        let dir = temp_dir("health");
        let runner = Box::new(FakeRunner {
            requests: Arc::new(Mutex::new(Vec::new())),
            open_counter: Mutex::new(0),
        });
        let url = start_test_server(&dir, runner);
        let addr = url
            .trim_start_matches("ws://")
            .trim_end_matches("/ws")
            .to_string();
        let health = http_request(
            &addr,
            "GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert!(health.contains("200 OK"), "unexpected response: {health}");
        assert!(health.contains("\"service\":\"slick-gh-helper-server\""));
        let status = http_request(
            &addr,
            "POST /status HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        assert!(status.contains("404"), "unexpected response: {status}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn websocket_rejects_wrong_token_and_accepts_valid_auth() {
        let dir = temp_dir("auth");
        let runner = Box::new(FakeRunner {
            requests: Arc::new(Mutex::new(Vec::new())),
            open_counter: Mutex::new(0),
        });
        let url = start_test_server(&dir, runner);

        let mut rejected = ws_connect(&url);
        ws_send_json(&mut rejected, &json!({"type": "auth", "token": "wrong"}));
        let reply = ws_read_json(&mut rejected);
        assert_eq!(reply["type"], "error");
        assert_eq!(reply["reason"], "unauthorized");

        let mut accepted = ws_connect(&url);
        ws_send_json(
            &mut accepted,
            &json!({"type": "auth", "token": "secret-token"}),
        );
        let reply = ws_read_json(&mut accepted);
        assert_eq!(reply["type"], "auth");
        assert_eq!(reply["ok"], true);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn coalesces_nearby_watches_and_pushes_batched_graphql_statuses() {
        let dir = temp_dir("batch");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let runner = Box::new(FakeRunner {
            requests: Arc::clone(&requests),
            open_counter: Mutex::new(0),
        });
        let url = start_test_server(&dir, runner);
        let mut client = ws_connect(&url);
        ws_send_json(
            &mut client,
            &json!({"type": "auth", "token": "secret-token"}),
        );
        assert_eq!(ws_read_json(&mut client)["ok"], true);

        ws_send_json(&mut client, &json!({"type": "watch", "prs": [pr_json(1)]}));
        let first = ws_read_json(&mut client);
        assert_eq!(first["type"], "statuses");
        assert_eq!(first["statuses"].as_object().unwrap().len(), 0);
        ws_send_json(
            &mut client,
            &json!({"type": "watch", "prs": [pr_json(1), pr_json(2)]}),
        );
        let second = ws_read_json(&mut client);
        assert_eq!(second["type"], "statuses");
        assert_eq!(second["statuses"].as_object().unwrap().len(), 0);

        let pushed = ws_read_statuses_until(
            &mut client,
            &["github.com/acme/app#1", "github.com/acme/app#2"],
        );
        assert_eq!(pushed["statuses"]["github.com/acme/app#1"]["state"], "open");
        assert_eq!(pushed["statuses"]["github.com/acme/app#2"]["approvals"], 2);

        let recorded = requests
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        assert_eq!(recorded.len(), 1);
        let variables = recorded[0].variables.as_object().unwrap();
        assert!(variables.contains_key("owner0"));
        assert!(variables.contains_key("owner1"));

        let mut cached_client = ws_connect(&url);
        ws_send_json(
            &mut cached_client,
            &json!({"type": "auth", "token": "secret-token"}),
        );
        assert_eq!(ws_read_json(&mut cached_client)["ok"], true);
        ws_send_json(
            &mut cached_client,
            &json!({"type": "watch", "prs": [pr_json(1), pr_json(2)]}),
        );
        let cached = ws_read_json(&mut cached_client);
        assert_eq!(cached["type"], "statuses");
        assert_eq!(
            cached["statuses"]["github.com/acme/app#1"]["state"],
            "open"
        );
        assert_eq!(
            cached["statuses"]["github.com/acme/app#2"]["approvals"],
            2
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn websocket_rejects_messages_over_one_mebibyte() {
        let dir = temp_dir("ws-limit");
        let runner = Box::new(FakeRunner {
            requests: Arc::new(Mutex::new(Vec::new())),
            open_counter: Mutex::new(0),
        });
        let url = start_test_server(&dir, runner);
        let mut client = ws_connect(&url);
        ws_send_json(
            &mut client,
            &json!({"type": "auth", "token": "secret-token"}),
        );
        assert_eq!(ws_read_json(&mut client)["ok"], true);

        let oversized = format!(
            "{{\"type\":\"watch\",\"prs\":[],\"padding\":\"{}\"}}",
            "x".repeat(MAX_MESSAGE_BYTES)
        );
        let _ = client.send(tungstenite::Message::text(oversized));
        match client.read() {
            Ok(tungstenite::Message::Close(_)) | Err(_) => {}
            Ok(message) => panic!("expected oversized message to close connection, got {message:?}"),
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn websocket_limits_active_connections_to_64() {
        let dir = temp_dir("ws-connections");
        let runner = Box::new(FakeRunner {
            requests: Arc::new(Mutex::new(Vec::new())),
            open_counter: Mutex::new(0),
        });
        let url = start_test_server(&dir, runner);
        let mut clients = Vec::new();
        for _ in 0..MAX_CONNECTIONS {
            let mut client = ws_connect(&url);
            ws_send_json(
                &mut client,
                &json!({"type": "auth", "token": "secret-token"}),
            );
            assert_eq!(ws_read_json(&mut client)["ok"], true);
            clients.push(client);
        }

        let mut rejected = ws_connect(&url);
        let reply = ws_read_json(&mut rejected);
        assert_eq!(reply["type"], "error");
        assert_eq!(reply["reason"], "too-many-connections");
        drop(clients);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn watch_accepts_the_union_of_many_messages_and_bounds_it() {
        let accepted: Vec<Value> = (1..=MAX_REQUEST_PRS as u64).map(pr_json).collect();
        assert_eq!(
            parse_prs(&json!({"prs": accepted})).unwrap().len(),
            MAX_REQUEST_PRS
        );
        let too_many: Vec<Value> = (1..=(MAX_REQUEST_PRS as u64 + 1))
            .map(pr_json)
            .collect();
        assert!(parse_prs(&json!({"prs": too_many})).is_err());
    }

    #[test]
    fn skips_refreshing_merged_and_high_approval_prs_until_due() {
        let open = StoredStatus {
            status: PrStatus {
                state: "open".into(),
                merged: false,
                approvals: 0,
                branch: None,
                source_branch: None,
            },
            fetched_at_ms: 1_000,
        };
        let high = StoredStatus {
            status: PrStatus {
                state: "open".into(),
                merged: false,
                approvals: 2,
                branch: None,
                source_branch: None,
            },
            fetched_at_ms: 1_000,
        };
        let merged = StoredStatus {
            status: PrStatus {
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
