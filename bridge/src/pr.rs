use crate::accounts::{command_failure, get_accounts, get_token, order_accounts, Account};
use crate::gh::{GhError, GhRunner};
use crate::validation::{valid_host, valid_login, valid_segment};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq)]
pub struct PrStatus {
    pub state: &'static str,
    pub merged: bool,
    pub approvals: usize,
    pub branch: Option<String>,
    pub source_branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PrRequest {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: u64,
    pub account: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PrOutcome {
    Ok { account: String, status: PrStatus },
    NoAccess,
    Unavailable { message: String },
}

pub fn validate_pr_request(body: &Value) -> Result<PrRequest, String> {
    let object = body.as_object().ok_or("Expected a JSON object.")?;
    let host = object
        .get("host")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase())
        .ok_or("Invalid host.")?;
    if !valid_host(&host) {
        return Err("Invalid host.".into());
    }
    let owner = object
        .get("owner")
        .and_then(Value::as_str)
        .ok_or("Invalid owner or repo.")?;
    let repo = object
        .get("repo")
        .and_then(Value::as_str)
        .ok_or("Invalid owner or repo.")?;
    if !valid_segment(owner) || !valid_segment(repo) {
        return Err("Invalid owner or repo.".into());
    }
    let number = object
        .get("number")
        .and_then(Value::as_u64)
        .filter(|number| *number > 0)
        .ok_or("Invalid pull request number.")?;
    let account = match object.get("account") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) if value.is_empty() => None,
        Some(Value::String(value)) if valid_login(value) => Some(value.clone()),
        _ => return Err("Invalid account.".into()),
    };
    Ok(PrRequest {
        host,
        owner: owner.to_string(),
        repo: repo.to_string(),
        number,
        account,
    })
}

pub fn count_approvals(reviews: &[Value]) -> usize {
    let mut latest: HashMap<String, bool> = HashMap::new();
    for review in reviews {
        let Some(object) = review.as_object() else {
            continue;
        };
        let login = object
            .get("user")
            .and_then(|user| user.get("login"))
            .and_then(Value::as_str)
            .or_else(|| {
                object
                    .get("author")
                    .and_then(|author| author.get("login"))
                    .and_then(Value::as_str)
            });
        let Some(login) = login.filter(|value| !value.is_empty()) else {
            continue;
        };
        let state = object
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase();
        let key = login.to_ascii_lowercase();
        if state == "APPROVED" {
            latest.insert(key, true);
        } else if state == "CHANGES_REQUESTED" || state == "DISMISSED" {
            latest.insert(key, false);
        }
    }
    latest.values().filter(|approved| **approved).count()
}

pub fn summarize_pull(pull: &Value, reviews: &[Value]) -> Option<PrStatus> {
    let object = pull.as_object()?;
    let raw_state = object
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    let merged = object.get("merged").and_then(Value::as_bool) == Some(true)
        || object
            .get("merged_at")
            .and_then(Value::as_str)
            .map(|value| !value.is_empty())
            .unwrap_or(false)
        || raw_state == "MERGED";
    let state = if merged {
        "merged"
    } else if raw_state == "CLOSED" {
        "closed"
    } else {
        "open"
    };
    let branch = object
        .get("base")
        .and_then(|base| base.get("ref"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
        .map(str::to_string);
    let source_branch = object
        .get("head")
        .and_then(|head| head.get("ref"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
        .map(str::to_string);
    Some(PrStatus {
        state,
        merged,
        approvals: count_approvals(reviews),
        branch,
        source_branch,
    })
}

fn api_args(host: &str, path: String) -> Vec<String> {
    vec![
        "api".to_string(),
        "--hostname".to_string(),
        host.to_string(),
        path,
    ]
}

fn fetch_pr_for_account(
    request: &PrRequest,
    token: &str,
    runner: &dyn GhRunner,
) -> Result<PrStatus, GhError> {
    let base = format!(
        "repos/{}/{}/pulls/{}",
        request.owner, request.repo, request.number
    );
    let output = runner.run(&api_args(&request.host, base.clone()), Some(token))?;
    if !output.success {
        return Err(GhError::detail(command_failure(&output)));
    }
    let pull: Value = serde_json::from_str(&output.stdout)
        .map_err(|_| GhError::detail("gh api returned invalid pull request JSON."))?;
    let preview = summarize_pull(&pull, &[])
        .ok_or_else(|| GhError::detail("Unexpected pull request response."))?;
    if preview.merged {
        return Ok(preview);
    }

    let mut reviews = Vec::new();
    for page in 1..=10 {
        let query = if page == 1 {
            "?per_page=100".to_string()
        } else {
            format!("?per_page=100&page={page}")
        };
        let output = runner.run(
            &api_args(&request.host, format!("{base}/reviews{query}")),
            Some(token),
        )?;
        if !output.success {
            return Err(GhError::detail(command_failure(&output)));
        }
        let batch: Value = serde_json::from_str(&output.stdout)
            .map_err(|_| GhError::detail("gh api returned invalid reviews JSON."))?;
        let Some(items) = batch.as_array() else {
            return Err(GhError::detail("Unexpected pull request reviews response."));
        };
        reviews.extend(items.iter().cloned());
        if items.len() < 100 {
            break;
        }
    }
    summarize_pull(&pull, &reviews)
        .ok_or_else(|| GhError::detail("Unexpected pull request response."))
}

fn is_no_access(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    if lower.contains("rate limit") || lower.contains("abuse detection") {
        return false;
    }
    lower.contains("http 404")
        || lower.contains("http 403")
        || lower.contains("not found")
        || lower.contains("could not resolve to a repository")
        || lower.contains("resource not accessible")
}

fn truncate_detail(detail: &str) -> String {
    let normalized = detail.split_whitespace().collect::<Vec<_>>().join(" ");
    normalized.chars().take(200).collect()
}

pub fn query_pr_with_accounts(
    request: &PrRequest,
    accounts: &[Account],
    runner: &dyn GhRunner,
) -> PrOutcome {
    if accounts.is_empty() {
        return PrOutcome::NoAccess;
    }
    let mut only_no_access = true;
    let mut last_detail = String::new();
    for account in order_accounts(accounts, request.account.as_deref()) {
        let token = match get_token(&request.host, &account.login, runner) {
            Ok(token) => token,
            Err(error) => {
                if error.missing {
                    return PrOutcome::Unavailable {
                        message: error.detail,
                    };
                }
                only_no_access = false;
                last_detail = error.detail;
                continue;
            }
        };
        if token.is_empty() {
            only_no_access = false;
            last_detail = format!("gh auth token was empty for {}.", account.login);
            continue;
        }
        match fetch_pr_for_account(request, &token, runner) {
            Ok(status) => {
                return PrOutcome::Ok {
                    account: account.login,
                    status,
                }
            }
            Err(error) => {
                if error.missing {
                    return PrOutcome::Unavailable {
                        message: error.detail,
                    };
                }
                if !is_no_access(&error.detail) {
                    only_no_access = false;
                }
                last_detail = error.detail;
            }
        }
    }
    if only_no_access {
        PrOutcome::NoAccess
    } else {
        PrOutcome::Unavailable {
            message: truncate_detail(&last_detail),
        }
    }
}

pub fn query_pr(request: &PrRequest, runner: &dyn GhRunner) -> PrOutcome {
    match get_accounts(&request.host, runner) {
        Ok(accounts) => query_pr_with_accounts(request, &accounts, runner),
        Err(error) => PrOutcome::Unavailable {
            message: error.detail,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{accounts_json, arg_value, failed, out, request, TestRunner};
    use serde_json::json;
    use std::sync::Mutex;

    #[test]
    fn validates_requests() {
        let valid = json!({
            "host": "GitHub.com",
            "owner": "acme",
            "repo": "app",
            "number": 12,
            "account": "alice"
        });
        assert_eq!(
            validate_pr_request(&valid),
            Ok(PrRequest {
                host: "github.com".into(),
                owner: "acme".into(),
                repo: "app".into(),
                number: 12,
                account: Some("alice".into())
            })
        );
        for invalid in [
            json!(null),
            json!([]),
            json!({"host": "http://github.com/x", "owner": "acme", "repo": "app", "number": 1}),
            json!({"host": "github.com", "owner": "../acme", "repo": "app", "number": 1}),
            json!({"host": "github.com", "owner": "..", "repo": "app", "number": 1}),
            json!({"host": "github.com", "owner": "acme", "repo": "app", "number": 0}),
            json!({"host": "github.com", "owner": "acme", "repo": "app", "number": 1.5}),
            json!({"host": "github.com", "owner": "acme", "repo": "app", "number": 1, "account": "../x"}),
        ] {
            assert!(validate_pr_request(&invalid).is_err());
        }
    }

    #[test]
    fn counts_approvals_and_summarizes_pull() {
        let reviews = vec![
            json!({"user": {"login": "alice"}, "state": "APPROVED"}),
            json!({"user": {"login": "Alice"}, "state": "APPROVED"}),
            json!({"user": {"login": "bob"}, "state": "CHANGES_REQUESTED"}),
            json!({"user": {"login": "bob"}, "state": "APPROVED"}),
            json!({"user": {"login": "carol"}, "state": "APPROVED"}),
            json!({"user": {"login": "carol"}, "state": "DISMISSED"}),
            json!({"user": {"login": "dave"}, "state": "APPROVED"}),
            json!({"user": {"login": "dave"}, "state": "COMMENTED"}),
        ];
        assert_eq!(count_approvals(&reviews), 3);
        assert_eq!(
            summarize_pull(
                &json!({
                    "state": "open",
                    "merged": false,
                    "base": {"ref": "qa"},
                    "head": {"ref": "feature/foo"}
                }),
                &reviews
            ),
            Some(PrStatus {
                state: "open",
                merged: false,
                approvals: 3,
                branch: Some("qa".to_string()),
                source_branch: Some("feature/foo".to_string())
            })
        );
        assert_eq!(
            summarize_pull(
                &json!({"state": "closed", "merged_at": "2026-01-01T00:00:00Z"}),
                &[]
            ),
            Some(PrStatus {
                state: "merged",
                merged: true,
                approvals: 0,
                branch: None,
                source_branch: None
            })
        );
        assert_eq!(
            summarize_pull(&json!({"state": "closed", "merged": false}), &[]),
            Some(PrStatus {
                state: "closed",
                merged: false,
                approvals: 0,
                branch: None,
                source_branch: None
            })
        );
    }

    #[test]
    fn query_uses_hint_and_falls_back_to_other_accounts() {
        let accounts = crate::accounts::parse_accounts(&accounts_json(), "github.com").unwrap();
        let token_calls: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let runner = TestRunner(|args: &[String], token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                let login = arg_value(args, "--user").unwrap();
                token_calls.lock().unwrap().push(login.clone());
                return out(format!("token-{login}\n"));
            }
            if token == Some("token-alice") {
                return failed("gh: Not Found (HTTP 404)");
            }
            if token == Some("token-bob") {
                if args.iter().any(|arg| arg.contains("/reviews")) {
                    return out(json!([
                        {"user": {"login": "alice"}, "state": "APPROVED"},
                        {"user": {"login": "bob"}, "state": "APPROVED"}
                    ])
                    .to_string());
                }
                return out(json!({"state": "open", "merged": false}).to_string());
            }
            failed("unexpected token")
        });

        let outcome = query_pr_with_accounts(&request(Some("alice")), &accounts, &runner);
        assert_eq!(
            outcome,
            PrOutcome::Ok {
                account: "bob".into(),
                status: PrStatus {
                    state: "open",
                    merged: false,
                    approvals: 2,
                    branch: None,
                    source_branch: None
                }
            }
        );
        assert_eq!(
            token_calls.lock().unwrap().as_slice(),
            ["alice".to_string(), "bob".to_string()]
        );
    }

    #[test]
    fn query_skips_when_no_account_works_and_reports_failures() {
        let accounts = crate::accounts::parse_accounts(&accounts_json(), "github.com").unwrap();
        let runner = TestRunner(|args: &[String], _token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                let login = arg_value(args, "--user").unwrap();
                return out(format!("token-{login}"));
            }
            failed("gh: Not Found (HTTP 404)")
        });
        assert_eq!(
            query_pr_with_accounts(&request(None), &accounts, &runner),
            PrOutcome::NoAccess
        );
        assert_eq!(
            query_pr_with_accounts(&request(None), &[], &runner),
            PrOutcome::NoAccess
        );

        let rate_limited = TestRunner(|args: &[String], _token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                let login = arg_value(args, "--user").unwrap();
                return out(format!("token-{login}"));
            }
            failed("gh: API rate limit exceeded (HTTP 403)")
        });
        let outcome = query_pr_with_accounts(&request(None), &accounts, &rate_limited);
        assert!(matches!(outcome, PrOutcome::Unavailable { .. }));
        if let PrOutcome::Unavailable { message } = outcome {
            assert!(message.to_lowercase().contains("rate limit"));
        }

        let missing = TestRunner(|_args: &[String], _token: Option<&str>| {
            Err(GhError::missing("gh CLI not found on PATH."))
        });
        assert_eq!(
            query_pr(&request(None), &missing),
            PrOutcome::Unavailable {
                message: "gh CLI not found on PATH.".into()
            }
        );
    }

    #[test]
    fn query_skips_reviews_for_merged_prs_and_paginates_otherwise() {
        let accounts = crate::accounts::parse_accounts(&accounts_json(), "github.com").unwrap();
        let calls = Mutex::new(Vec::<String>::new());
        let runner = TestRunner(|args: &[String], token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                let login = arg_value(args, "--user").unwrap();
                return out(format!("token-{login}"));
            }
            if let Some(path) = args.get(3) {
                calls.lock().unwrap().push(path.clone());
                if token == Some("token-bob") {
                    if path.contains("/reviews") {
                        return failed("gh: Not Found (HTTP 404)");
                    }
                    return out(
                        json!({"state": "closed", "merged": true, "merged_at": "2026-01-01T00:00:00Z"})
                            .to_string(),
                    );
                }
            }
            failed("gh: Not Found (HTTP 404)")
        });
        let outcome = query_pr_with_accounts(&request(Some("alice")), &accounts, &runner);
        assert_eq!(
            outcome,
            PrOutcome::Ok {
                account: "bob".into(),
                status: PrStatus {
                    state: "merged",
                    merged: true,
                    approvals: 0,
                    branch: None,
                    source_branch: None
                }
            }
        );
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            &[
                "repos/acme/app/pulls/12".to_string(),
                "repos/acme/app/pulls/12".to_string()
            ]
        );

        let many = (0..100)
            .map(|index| json!({"user": {"login": format!("user{index}")}, "state": "APPROVED"}))
            .collect::<Vec<_>>();
        let second_page = json!([{"user": {"login": "last"}, "state": "APPROVED"}]).to_string();
        let first_page = Value::Array(many).to_string();
        let paged_runner = TestRunner(|args: &[String], _token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth")
                && args.get(1).map(String::as_str) == Some("token")
            {
                return out("token-bob");
            }
            if let Some(path) = args.get(3) {
                if path.contains("page=2") {
                    return out(second_page.clone());
                }
                if path.contains("/reviews") {
                    return out(first_page.clone());
                }
                return out(json!({"state": "open", "merged": false}).to_string());
            }
            failed("unexpected")
        });
        let outcome = query_pr_with_accounts(&request(None), &accounts, &paged_runner);
        assert_eq!(
            outcome,
            PrOutcome::Ok {
                account: "bob".into(),
                status: PrStatus {
                    state: "open",
                    merged: false,
                    approvals: 101,
                    branch: None,
                    source_branch: None
                }
            }
        );
    }

    #[test]
    fn query_with_no_accounts_is_no_access() {
        let runner = TestRunner(|args: &[String], _token: Option<&str>| {
            if args.get(0).map(String::as_str) == Some("auth") {
                return out(json!({"hosts": {"github.com": []}}).to_string());
            }
            failed("unexpected")
        });
        assert_eq!(query_pr(&request(None), &runner), PrOutcome::NoAccess);
    }
}
