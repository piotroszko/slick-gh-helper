use serde_json::Value;
use std::io::{Read, Write};
use std::net::TcpStream;

const MAX_BODY_BYTES: usize = 128 * 1024;
const MAX_HEADER_BYTES: usize = 32 * 1024;

pub(crate) struct HttpRequest {
    pub method: String,
    pub target: String,
    pub authorization: Option<String>,
    pub body: Vec<u8>,
}

pub(crate) struct HttpError {
    pub status: u16,
    pub message: String,
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

pub(crate) fn read_http_request(stream: &mut TcpStream) -> Result<HttpRequest, HttpError> {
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
    let mut authorization = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse::<usize>().map_err(|_| HttpError {
                    status: 400,
                    message: "Invalid Content-Length.".into(),
                })?;
            } else if name.trim().eq_ignore_ascii_case("authorization") {
                authorization = Some(value.trim().to_string());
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
        authorization,
        body,
    })
}

pub(crate) fn send_response(stream: &mut TcpStream, status: u16, payload: &Value) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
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
