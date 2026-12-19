use crate::model::{status_from_pull, PrKey, PrStatus};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) const MAX_BATCH_SIZE: usize = 40;
const GH_TIMEOUT: Duration = Duration::from_secs(30);
const GH_POLL_INTERVAL: Duration = Duration::from_millis(20);

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct GraphqlRequest {
    pub host: String,
    pub query: String,
    pub variables: Value,
}

pub(crate) trait GraphqlRunner: Send + Sync {
    fn run(&self, request: &GraphqlRequest) -> Result<Value, String>;
}

pub(crate) struct SystemGraphqlRunner;

impl GraphqlRunner for SystemGraphqlRunner {
    fn run(&self, request: &GraphqlRequest) -> Result<Value, String> {
        let body = json!({
            "query": request.query,
            "variables": request.variables,
        })
        .to_string();
        let mut command = Command::new("gh");
        command
            .arg("api")
            .arg("graphql")
            .arg("--hostname")
            .arg(&request.host)
            .arg("--input")
            .arg("-");
        let (status, stdout, stderr) =
            run_command_with_input(&mut command, body.as_bytes(), GH_TIMEOUT)?;
        if !status.success() {
            let detail = String::from_utf8_lossy(&stderr).trim().to_string();
            return Err(if detail.is_empty() {
                "gh api graphql failed.".to_string()
            } else {
                detail
            });
        }
        serde_json::from_slice::<Value>(&stdout)
            .map_err(|_| "gh api graphql returned invalid JSON.".to_string())
    }
}

pub(crate) fn system_runner() -> Box<dyn GraphqlRunner> {
    Box::new(SystemGraphqlRunner)
}

pub(crate) fn build_request(host: &str, prs: &[PrKey]) -> GraphqlRequest {
    let mut definitions = Vec::with_capacity(prs.len() * 3);
    let mut fields = Vec::with_capacity(prs.len());
    let mut variables = Map::new();
    for (index, pr) in prs.iter().enumerate() {
        definitions.push(format!("$owner{index}: String!"));
        definitions.push(format!("$repo{index}: String!"));
        definitions.push(format!("$number{index}: Int!"));
        fields.push(format!(
            "pr{index}: repository(owner: $owner{index}, name: $repo{index}) {{ pullRequest(number: $number{index}) {{ state merged mergedAt baseRefName headRefName reviews(last: 100) {{ nodes {{ author {{ login }} state }} }} }} }}"
        ));
        variables.insert(format!("owner{index}"), json!(pr.owner));
        variables.insert(format!("repo{index}"), json!(pr.repo));
        variables.insert(format!("number{index}"), json!(pr.number));
    }
    let query = format!("query({}) {{ {} }}", definitions.join(", "), fields.join(" "));
    GraphqlRequest {
        host: host.to_string(),
        query,
        variables: Value::Object(variables),
    }
}

pub(crate) fn fetch_batch(
    runner: &dyn GraphqlRunner,
    prs: &[PrKey],
) -> Result<HashMap<PrKey, Option<PrStatus>>, String> {
    let mut by_host: BTreeMap<String, Vec<PrKey>> = BTreeMap::new();
    for pr in prs {
        by_host.entry(pr.host.clone()).or_default().push(pr.clone());
    }

    let mut results = HashMap::new();
    for (host, host_prs) in by_host {
        for chunk in host_prs.chunks(MAX_BATCH_SIZE) {
            let request = build_request(&host, chunk);
            let response = runner.run(&request)?;
            let data = response
                .get("data")
                .and_then(Value::as_object)
                .ok_or_else(|| "GraphQL response did not include data.".to_string())?;
            for (index, pr) in chunk.iter().enumerate() {
                let alias = format!("pr{index}");
                let pull = data
                    .get(&alias)
                    .and_then(|item| item.get("pullRequest"));
                results.insert(pr.clone(), pull.and_then(status_from_pull));
            }
        }
    }
    Ok(results)
}

fn run_command_with_input(
    command: &mut Command,
    input: &[u8],
    timeout: Duration,
) -> Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>), String> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                "gh CLI not found on PATH.".to_string()
            } else {
                format!("Could not start gh CLI: {error}")
            }
        })?;

    let mut stdin = child.stdin.take();
    let input = input.to_vec();
    let stdin_writer = thread::spawn(move || {
        if let Some(mut stdin) = stdin.take() {
            let _ = stdin.write_all(&input);
            let _ = stdin.flush();
        }
    });

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdout_reader = thread::spawn(move || {
        let mut output = Vec::new();
        if let Some(mut stdout) = stdout {
            let _ = stdout.read_to_end(&mut output);
        }
        output
    });
    let stderr_reader = thread::spawn(move || {
        let mut output = Vec::new();
        if let Some(mut stderr) = stderr {
            let _ = stderr.read_to_end(&mut output);
        }
        output
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdin_writer.join();
                    let _ = stdout_reader.join();
                    let _ = stderr_reader.join();
                    return Err("gh CLI timed out.".to_string());
                }
                thread::sleep(GH_POLL_INTERVAL);
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Waiting for gh CLI failed: {error}"));
            }
        }
    };
    let _ = stdin_writer.join();
    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();
    Ok((status, stdout, stderr))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::PrStatus;

    struct FakeRunner {
        requests: std::sync::Mutex<Vec<GraphqlRequest>>,
    }

    impl GraphqlRunner for FakeRunner {
        fn run(&self, request: &GraphqlRequest) -> Result<Value, String> {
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
                data.insert(
                    format!("pr{index}"),
                    json!({
                        "pullRequest": {
                            "state": if number == 2 { "MERGED" } else { "OPEN" },
                            "merged": number == 2,
                            "mergedAt": if number == 2 { json!("2026-01-01T00:00:00Z") } else { Value::Null },
                            "baseRefName": "main",
                            "headRefName": format!("feature/{number}"),
                            "reviews": {
                                "nodes": [
                                    {"author": {"login": "alice"}, "state": "APPROVED"},
                                    {"author": {"login": "bob"}, "state": "APPROVED"}
                                ]
                            }
                        }
                    }),
                );
                index += 1;
            }
            Ok(json!({"data": data}))
        }
    }

    #[test]
    fn builds_batched_graphql_query_across_repositories() {
        let prs = vec![
            PrKey::new("github.com", "Acme", "App", 1),
            PrKey::new("github.com", "Other", "Repo", 2),
        ];
        let request = build_request("github.com", &prs);
        assert_eq!(request.host, "github.com");
        assert!(request.query.contains("pr0: repository"));
        assert!(request.query.contains("pr1: repository"));
        assert!(request.query.contains("reviews(last: 100)"));
        assert_eq!(request.variables["owner0"], "acme");
        assert_eq!(request.variables["repo1"], "repo");
        assert_eq!(request.variables["number1"], 2);
    }

    #[test]
    fn fetches_multiple_statuses_and_approvals_in_one_batch() {
        let runner = FakeRunner {
            requests: std::sync::Mutex::new(Vec::new()),
        };
        let prs = vec![
            PrKey::new("github.com", "acme", "app", 1),
            PrKey::new("github.com", "other", "repo", 2),
        ];
        let statuses = fetch_batch(&runner, &prs).unwrap();
        assert_eq!(runner.requests.lock().unwrap().len(), 1);
        assert_eq!(
            statuses.get(&prs[0]),
            Some(&Some(PrStatus {
                state: "open".to_string(),
                merged: false,
                approvals: 2,
                branch: Some("main".to_string()),
                source_branch: Some("feature/1".to_string()),
            }))
        );
        assert_eq!(
            statuses.get(&prs[1]),
            Some(&Some(PrStatus {
                state: "merged".to_string(),
                merged: true,
                approvals: 2,
                branch: Some("main".to_string()),
                source_branch: Some("feature/2".to_string()),
            }))
        );
    }
}
