use crate::graphql::{fetch_batch, system_runner, GraphqlRunner, MAX_BATCH_SIZE};
use crate::model::{PrKey, PrStatus};
use crate::store::{Store, StoredStatus};
use crate::validation::{valid_host, valid_segment};
use crate::config::load_or_create_token;
pub use crate::config::{ServerConfig, DEFAULT_BIND, DEFAULT_PORT};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

mod transport;
#[cfg(test)]
mod tests;

const MAX_REQUEST_PRS: usize = 2000;
const MAX_CONNECTIONS: usize = 64;
const MAX_MESSAGE_BYTES: usize = 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(10);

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
        transport::serve_listener(state, listener, config.tick_ms).await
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

