use crate::gh::{CommandOutput, GhError, GhRunner};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub struct Account {
    pub login: String,
    pub active: bool,
}

pub fn parse_accounts(stdout: &str, host: &str) -> Result<Vec<Account>, GhError> {
    let value: Value = serde_json::from_str(stdout)
        .map_err(|_| GhError::detail("gh auth status returned invalid JSON."))?;
    let Some(list) = value
        .get("hosts")
        .and_then(|hosts| hosts.get(host))
        .and_then(Value::as_array)
    else {
        return Ok(Vec::new());
    };
    let mut accounts = Vec::new();
    for entry in list {
        let Some(login) = entry.get("login").and_then(Value::as_str) else {
            continue;
        };
        let Some(state) = entry.get("state").and_then(Value::as_str) else {
            continue;
        };
        if login.is_empty() || state != "success" {
            continue;
        }
        accounts.push(Account {
            login: login.to_string(),
            active: entry
                .get("active")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        });
    }
    accounts.sort_by(|left, right| right.active.cmp(&left.active));
    Ok(accounts)
}

pub(crate) fn command_failure(output: &CommandOutput) -> String {
    let stderr = output.stderr.trim();
    if !stderr.is_empty() {
        return stderr.to_string();
    }
    let stdout = output.stdout.trim();
    if !stdout.is_empty() {
        return stdout.to_string();
    }
    "gh command failed.".into()
}

pub fn get_accounts(host: &str, runner: &dyn GhRunner) -> Result<Vec<Account>, GhError> {
    let args: Vec<String> = ["auth", "status", "--hostname", host, "--json", "hosts"]
        .iter()
        .map(|value| value.to_string())
        .collect();
    let output = runner.run(&args, None)?;
    if output.stdout.trim().is_empty() {
        if output.success {
            return Ok(Vec::new());
        }
        return Err(GhError::detail(format!(
            "gh auth status failed: {}",
            command_failure(&output)
        )));
    }
    parse_accounts(&output.stdout, host)
}

pub fn get_token(host: &str, login: &str, runner: &dyn GhRunner) -> Result<String, GhError> {
    let args: Vec<String> = ["auth", "token", "--hostname", host, "--user", login]
        .iter()
        .map(|value| value.to_string())
        .collect();
    let output = runner.run(&args, None)?;
    if !output.success {
        return Err(GhError::detail(command_failure(&output)));
    }
    Ok(output.stdout.trim().to_string())
}

pub fn order_accounts(accounts: &[Account], hint: Option<&str>) -> Vec<Account> {
    let Some(hint) = hint.filter(|value| !value.is_empty()) else {
        return accounts.to_vec();
    };
    let Some(position) = accounts
        .iter()
        .position(|account| account.login.eq_ignore_ascii_case(hint))
    else {
        return accounts.to_vec();
    };
    let mut ordered = Vec::with_capacity(accounts.len());
    ordered.push(accounts[position].clone());
    for (index, account) in accounts.iter().enumerate() {
        if index != position {
            ordered.push(account.clone());
        }
    }
    ordered
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::accounts_json;

    #[test]
    fn parses_and_orders_accounts() {
        let accounts = parse_accounts(&accounts_json(), "github.com").unwrap();
        assert_eq!(
            accounts,
            vec![
                Account {
                    login: "bob".into(),
                    active: true
                },
                Account {
                    login: "alice".into(),
                    active: false
                }
            ]
        );
        assert_eq!(
            order_accounts(&accounts, Some("ALICE"))
                .iter()
                .map(|account| account.login.as_str())
                .collect::<Vec<_>>(),
            vec!["alice", "bob"]
        );
        assert_eq!(
            order_accounts(&accounts, Some("unknown"))
                .iter()
                .map(|account| account.login.as_str())
                .collect::<Vec<_>>(),
            vec!["bob", "alice"]
        );
        assert!(parse_accounts("not json", "github.com").is_err());
    }
}
