use crate::model::{PrKey, PrStatus};
use rusqlite::{params, Connection};
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, PartialEq)]
pub struct StoredStatus {
    pub status: PrStatus,
    pub fetched_at_ms: i64,
}

pub(crate) struct Store {
    connection: Connection,
}

impl Store {
    pub(crate) fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("Could not create data directory: {error}"))?;
        }
        let connection = Connection::open(path)
            .map_err(|error| format!("Could not open SQLite database: {error}"))?;
        connection
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 PRAGMA synchronous = NORMAL;
                 CREATE TABLE IF NOT EXISTS pr_status (
                   host TEXT NOT NULL,
                   owner TEXT NOT NULL,
                   repo TEXT NOT NULL,
                   number INTEGER NOT NULL,
                   state TEXT NOT NULL,
                   merged INTEGER NOT NULL,
                   approvals INTEGER NOT NULL,
                   branch TEXT,
                   source_branch TEXT,
                   fetched_at INTEGER NOT NULL,
                   PRIMARY KEY (host, owner, repo, number)
                 );",
            )
            .map_err(|error| format!("Could not initialize SQLite database: {error}"))?;
        Ok(Self { connection })
    }

    pub(crate) fn load_all(&self) -> Result<HashMap<PrKey, StoredStatus>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT host, owner, repo, number, state, merged, approvals, branch, source_branch, fetched_at FROM pr_status",
            )
            .map_err(|error| format!("Could not query SQLite statuses: {error}"))?;
        let rows = statement
            .query_map([], |row| {
                let host: String = row.get(0)?;
                let owner: String = row.get(1)?;
                let repo: String = row.get(2)?;
                let number: i64 = row.get(3)?;
                let state: String = row.get(4)?;
                let merged: i64 = row.get(5)?;
                let approvals: i64 = row.get(6)?;
                let branch: Option<String> = row.get(7)?;
                let source_branch: Option<String> = row.get(8)?;
                let fetched_at_ms: i64 = row.get(9)?;
                Ok((
                    PrKey {
                        host,
                        owner,
                        repo,
                        number: number.max(0) as u64,
                    },
                    StoredStatus {
                        status: PrStatus {
                            state,
                            merged: merged != 0,
                            approvals: approvals.max(0) as usize,
                            branch,
                            source_branch,
                        },
                        fetched_at_ms,
                    },
                ))
            })
            .map_err(|error| format!("Could not load SQLite statuses: {error}"))?;
        let mut statuses = HashMap::new();
        for row in rows {
            let (key, status) = row.map_err(|error| format!("Could not read SQLite row: {error}"))?;
            statuses.insert(key, status);
        }
        Ok(statuses)
    }

    pub(crate) fn upsert(
        &self,
        key: &PrKey,
        status: &PrStatus,
        fetched_at_ms: i64,
    ) -> Result<(), String> {
        self.connection
            .execute(
                "INSERT INTO pr_status
                 (host, owner, repo, number, state, merged, approvals, branch, source_branch, fetched_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(host, owner, repo, number) DO UPDATE SET
                   state = excluded.state,
                   merged = excluded.merged,
                   approvals = excluded.approvals,
                   branch = excluded.branch,
                   source_branch = excluded.source_branch,
                   fetched_at = excluded.fetched_at",
                params![
                    key.host,
                    key.owner,
                    key.repo,
                    key.number as i64,
                    status.state,
                    if status.merged { 1 } else { 0 },
                    status.approvals as i64,
                    status.branch,
                    status.source_branch,
                    fetched_at_ms,
                ],
            )
            .map_err(|error| format!("Could not store PR status: {error}"))?;
        Ok(())
    }

    pub(crate) fn touch(&self, key: &PrKey, fetched_at_ms: i64) -> Result<(), String> {
        self.connection
            .execute(
                "UPDATE pr_status SET fetched_at = ?1 WHERE host = ?2 AND owner = ?3 AND repo = ?4 AND number = ?5",
                params![
                    fetched_at_ms,
                    key.host,
                    key.owner,
                    key.repo,
                    key.number as i64
                ],
            )
            .map_err(|error| format!("Could not update PR fetch time: {error}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db_path(name: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "slick-gh-helper-server-test-{name}-{}-{nanos}.db",
            std::process::id()
        ))
    }

    #[test]
    fn persists_and_reloads_statuses() {
        let path = temp_db_path("store");
        let key = PrKey::new("github.com", "acme", "app", 12);
        let status = PrStatus {
            state: "open".to_string(),
            merged: false,
            approvals: 2,
            branch: Some("main".to_string()),
            source_branch: Some("feature/foo".to_string()),
        };
        {
            let store = Store::open(&path).unwrap();
            store.upsert(&key, &status, 1234).unwrap();
        }
        {
            let store = Store::open(&path).unwrap();
            let loaded = store.load_all().unwrap();
            assert_eq!(
                loaded.get(&key),
                Some(&StoredStatus {
                    status: status.clone(),
                    fetched_at_ms: 1234,
                })
            );
            store.touch(&key, 5678).unwrap();
        }
        {
            let store = Store::open(&path).unwrap();
            let loaded = store.load_all().unwrap();
            assert_eq!(loaded.get(&key).unwrap().fetched_at_ms, 5678);
        }
        let _ = std::fs::remove_file(path);
    }
}
