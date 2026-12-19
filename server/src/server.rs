use crate::graphql::{fetch_batch, system_runner, GraphqlRunner, MAX_BATCH_SIZE};
use crate::http::{read_http_request, send_response, HttpRequest};
use crate::model::{PrKey, PrStatus};
use crate::store::{Store, StoredStatus};
use crate::validation::{valid_host, valid_segment};
use crate::ws::{create_websocket, is_closed, is_would_block, send_json, write_handshake};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Read;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tungstenite::protocol::WebSocket;
use tungstenite::Message;

pub const DEFAULT_BIND: &str = "0.0.0.0";
pub const DEFAULT_PORT: u16 = 47822;

const DEFAULT_NEW_PR_DEBOUNCE_MS: u64 = 1_000;
const DEFAULT_LOW_APPROVAL_POLL_MS: u64 = 20_000;
const DEFAULT_HIGH_APPROVAL_POLL_MS: u64 = 5 * 60_000;
const DEFAULT_TICK_MS: u64 = 100;
const MAX_REQUEST_PRS: usize = 2000;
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

struct ClientSubscriptions {
    outbound: mpsc::Sender<Value>,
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

    fn handle_websocket(&self, mut websocket: WebSocket<TcpStream>) {
        let deadline = Instant::now() + IO_TIMEOUT;
        loop {
            if Instant::now() >= deadline {
                return;
            }
            match websocket.read() {
                Ok(Message::Text(text)) => match parse_auth_token(text.as_str()) {
                    Ok(token) => {
                        if !self.authorized_token(&token) {
                            let _ = send_json(
                                &mut websocket,
                                &ws_error("unauthorized", "Invalid or missing server token."),
                            );
                            let _ = websocket.close(None);
                            let _ = websocket.flush();
                            return;
                        }
                        break;
                    }
                    Err(message) => {
                        let _ = send_json(
                            &mut websocket,
                            &ws_error("unauthorized", &message),
                        );
                        let _ = websocket.close(None);
                        let _ = websocket.flush();
                        return;
                    }
                },
                Ok(Message::Close(_)) => {
                    let _ = websocket.flush();
                    return;
                }
                Ok(_) => {
                    let _ = websocket.flush();
                }
                Err(error) if is_would_block(&error) => {
                    let _ = websocket.flush();
                }
                Err(error) if is_closed(&error) => return,
                Err(_) => return,
            }
        }

        let (outbound, receiver) = mpsc::channel();
        let client_id = self.next_client_id.fetch_add(1, Ordering::Relaxed);
        {
            let mut inner = self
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

        if send_json(&mut websocket, &json!({"type": "auth", "ok": true})).is_err() {
            self.inner
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clients
                .remove(&client_id);
            return;
        }
        if websocket.get_mut().set_nonblocking(true).is_err() {
            self.inner
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clients
                .remove(&client_id);
            return;
        }

        'connection: loop {
            while let Ok(payload) = receiver.try_recv() {
                if send_json(&mut websocket, &payload).is_err() {
                    break 'connection;
                }
            }
            match websocket.read() {
                Ok(Message::Text(text)) => {
                    let response = self.handle_client_text(client_id, text.as_str());
                    if send_json(&mut websocket, &response).is_err() {
                        break;
                    }
                }
                Ok(Message::Close(_)) => {
                    let _ = websocket.flush();
                    break;
                }
                Ok(_) => {}
                Err(error) if is_would_block(&error) => {}
                Err(error) if is_closed(&error) => break,
                Err(_) => break,
            }
            match websocket.flush() {
                Ok(()) => {}
                Err(error) if is_would_block(&error) => {}
                Err(_) => break,
            }
            thread::sleep(Duration::from_millis(10));
        }
        self.inner
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clients
            .remove(&client_id);
    }

    fn route_http(&self, method: &str, target: &str) -> (u16, Value) {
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
        (404, json!({"ok": false, "reason": "not-found"}))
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

fn websocket_key(request: &HttpRequest) -> Result<String, String> {
    if request.method != "GET" {
        return Err("WebSocket upgrade requires GET.".into());
    }
    let upgrade = request.header("upgrade").unwrap_or("");
    if !upgrade.eq_ignore_ascii_case("websocket") {
        return Err("Missing WebSocket Upgrade header.".into());
    }
    let connection = request.header("connection").unwrap_or("");
    if !connection
        .split(',')
        .any(|part| part.trim().eq_ignore_ascii_case("upgrade"))
    {
        return Err("Missing Connection: Upgrade header.".into());
    }
    if request.header("sec-websocket-version") != Some("13") {
        return Err("Unsupported WebSocket version.".into());
    }
    request
        .header("sec-websocket-key")
        .map(|key| key.trim().to_string())
        .filter(|key| !key.is_empty())
        .ok_or_else(|| "Missing Sec-WebSocket-Key header.".into())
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
    let path = request.target.split('?').next().unwrap_or(&request.target);
    if path == "/ws" {
        let key = match websocket_key(&request) {
            Ok(key) => key,
            Err(message) => {
                send_response(
                    &mut stream,
                    400,
                    &json!({"ok": false, "reason": "bad-request", "message": message}),
                );
                return;
            }
        };
        if let Err(error) = write_handshake(&mut stream, &key) {
            eprintln!("[gh-helper-server] {error}");
            return;
        }
        let websocket = create_websocket(stream);
        state.handle_websocket(websocket);
        return;
    }
    let (status, payload) = state.route_http(&request.method, &request.target);
    send_response(&mut stream, status, &payload);
}

fn serve_listener(
    state: Arc<ServerState>,
    listener: TcpListener,
    tick_ms: u64,
) -> Result<(), String> {
    let scheduler_state = Arc::clone(&state);
    let tick_ms = tick_ms.max(1);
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

pub fn run_server_with_runner(
    config: ServerConfig,
    token: String,
    runner: Box<dyn GraphqlRunner>,
) -> Result<(), String> {
    let state = Arc::new(ServerState::open(config.clone(), token, runner)?);
    let listener = TcpListener::bind(format!("{}:{}", config.bind, config.port))
        .map_err(|error| format!("Could not bind server: {error}"))?;
    println!(
        "[gh-helper-server] listening on http://{}:{} (WebSocket /ws)",
        config.bind, config.port
    );
    serve_listener(state, listener, config.tick_ms)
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

    fn start_test_server(
        dir: &Path,
        runner: Box<dyn GraphqlRunner>,
    ) -> String {
        let state = Arc::new(
            ServerState::open(test_config(dir), "secret-token".into(), runner).unwrap(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            let _ = serve_listener(state, listener, 5);
        });
        format!("ws://{addr}/ws")
    }

    fn ws_connect(url: &str) -> WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>> {
        let (websocket, _) = tungstenite::connect(url).unwrap();
        websocket
    }

    fn ws_send_json(
        websocket: &mut WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>,
        payload: &Value,
    ) {
        websocket
            .send(Message::text(payload.to_string()))
            .unwrap();
    }

    fn ws_read_json(
        websocket: &mut WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>,
    ) -> Value {
        loop {
            match websocket.read().unwrap() {
                Message::Text(text) => {
                    return serde_json::from_str(text.as_str()).unwrap();
                }
                Message::Close(_) => panic!("WebSocket closed before message"),
                _ => {}
            }
        }
    }

    fn ws_read_statuses_until(
        websocket: &mut WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>,
        keys: &[&str],
    ) -> Value {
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
        let state = ServerState::open(test_config(&dir), "secret-token".into(), runner).unwrap();
        assert_eq!(state.route_http("GET", "/health").0, 200);
        assert_eq!(state.route_http("GET", "/status").0, 404);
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
