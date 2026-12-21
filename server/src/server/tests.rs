    use super::*;
    use super::transport::serve_listener;
    use serde_json::json;
    use std::io::{Read, Write};
    use std::path::{Path, PathBuf};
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

