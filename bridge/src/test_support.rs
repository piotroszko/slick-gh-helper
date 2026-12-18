use crate::gh::{CommandOutput, GhError, GhRunner};
use crate::pr::PrRequest;
use serde_json::json;

pub struct TestRunner<F>(pub F);

impl<F> GhRunner for TestRunner<F>
where
    F: Fn(&[String], Option<&str>) -> Result<CommandOutput, GhError> + Send + Sync,
{
    fn run(&self, args: &[String], token: Option<&str>) -> Result<CommandOutput, GhError> {
        (self.0)(args, token)
    }
}

pub fn out(stdout: impl Into<String>) -> Result<CommandOutput, GhError> {
    Ok(CommandOutput {
        stdout: stdout.into(),
        stderr: String::new(),
        success: true,
    })
}

pub fn failed(detail: &str) -> Result<CommandOutput, GhError> {
    Ok(CommandOutput {
        stdout: String::new(),
        stderr: detail.to_string(),
        success: false,
    })
}

pub fn accounts_json() -> String {
    json!({
        "hosts": {
            "github.com": [
                {"login": "alice", "state": "success", "active": false},
                {"login": "broken", "state": "failed", "active": false},
                {"login": "bob", "state": "success", "active": true}
            ]
        }
    })
    .to_string()
}

pub fn request(account: Option<&str>) -> PrRequest {
    PrRequest {
        host: "github.com".into(),
        owner: "acme".into(),
        repo: "app".into(),
        number: 12,
        account: account.map(str::to_string),
    }
}

pub fn arg_value(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|arg| arg == flag)
        .and_then(|index| args.get(index + 1))
        .cloned()
}
