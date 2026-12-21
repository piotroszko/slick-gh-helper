use super::*;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use axum::routing::get;
use axum::{Json, Router};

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

pub(super) async fn serve_listener(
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
