use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PrKey {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: u64,
}

impl PrKey {
    pub fn new(host: &str, owner: &str, repo: &str, number: u64) -> Self {
        Self {
            host: host.trim().to_ascii_lowercase(),
            owner: owner.trim().to_ascii_lowercase(),
            repo: repo.trim().to_ascii_lowercase(),
            number,
        }
    }

    pub fn key(&self) -> String {
        format!("{}/{}/{}#{}", self.host, self.owner, self.repo, self.number)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrStatus {
    pub state: String,
    pub merged: bool,
    pub approvals: usize,
    pub branch: Option<String>,
    pub source_branch: Option<String>,
}

impl PrStatus {
    pub fn to_json(&self) -> Value {
        let mut value = json!({
            "state": self.state,
            "merged": self.merged,
            "approvals": self.approvals,
        });
        if let Some(branch) = &self.branch {
            value["branch"] = json!(branch);
        }
        if let Some(source_branch) = &self.source_branch {
            value["sourceBranch"] = json!(source_branch);
        }
        value
    }
}

pub fn count_approvals(reviews: &[Value]) -> usize {
    let mut latest: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
    for review in reviews {
        let Some(object) = review.as_object() else {
            continue;
        };
        let login = object
            .get("author")
            .and_then(|author| author.get("login"))
            .and_then(Value::as_str)
            .or_else(|| {
                object
                    .get("user")
                    .and_then(|user| user.get("login"))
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

pub fn status_from_pull(pull: &Value) -> Option<PrStatus> {
    let object = pull.as_object()?;
    let raw_state = object
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    let merged = object.get("merged").and_then(Value::as_bool) == Some(true)
        || object
            .get("mergedAt")
            .or_else(|| object.get("merged_at"))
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
        .get("baseRefName")
        .or_else(|| object.get("base").and_then(|base| base.get("ref")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
        .map(str::to_string);
    let source_branch = object
        .get("headRefName")
        .or_else(|| object.get("head").and_then(|head| head.get("ref")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
        .map(str::to_string);
    let reviews = object
        .get("reviews")
        .and_then(|reviews| reviews.get("nodes"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    Some(PrStatus {
        state: state.to_string(),
        merged,
        approvals: count_approvals(reviews),
        branch,
        source_branch,
    })
}
