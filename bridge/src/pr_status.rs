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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
                &json!({"state": "open", "merged": false, "base": {"ref": "qa"}, "head": {"ref": "feature/foo"}}),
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
            summarize_pull(&json!({"state": "closed", "merged_at": "2026-01-01T00:00:00Z"}), &[]),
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
}
