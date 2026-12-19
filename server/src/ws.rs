use serde_json::Value;
use std::io::{ErrorKind, Write};
use std::net::TcpStream;
use tungstenite::handshake::derive_accept_key;
use tungstenite::protocol::{Message, Role, WebSocket, WebSocketConfig};
use tungstenite::Error as WsError;

pub(crate) const MAX_MESSAGE_BYTES: usize = 1024 * 1024;

pub(crate) fn write_handshake(stream: &mut TcpStream, key: &str) -> Result<(), String> {
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
        derive_accept_key(key.trim().as_bytes())
    );
    stream
        .write_all(response.as_bytes())
        .and_then(|_| stream.flush())
        .map_err(|error| format!("Could not send WebSocket handshake: {error}"))
}

pub(crate) fn create_websocket(stream: TcpStream) -> WebSocket<TcpStream> {
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES));
    WebSocket::from_raw_socket(stream, Role::Server, Some(config))
}

pub(crate) fn is_would_block(error: &WsError) -> bool {
    matches!(
        error,
        WsError::Io(io_error)
            if io_error.kind() == ErrorKind::WouldBlock || io_error.kind() == ErrorKind::TimedOut
    )
}

pub(crate) fn is_closed(error: &WsError) -> bool {
    matches!(error, WsError::ConnectionClosed | WsError::AlreadyClosed)
}

pub(crate) fn send_json(websocket: &mut WebSocket<TcpStream>, value: &Value) -> Result<(), WsError> {
    let message = Message::text(value.to_string());
    match websocket.write(message) {
        Ok(()) => {}
        Err(error) if is_would_block(&error) => {}
        Err(error) => return Err(error),
    }
    match websocket.flush() {
        Ok(()) => Ok(()),
        Err(error) if is_would_block(&error) => Ok(()),
        Err(error) => Err(error),
    }
}
