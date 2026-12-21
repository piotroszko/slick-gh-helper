use std::path::{Path, PathBuf};

pub const DEFAULT_BIND: &str = "0.0.0.0";
pub const DEFAULT_PORT: u16 = 47822;

const DEFAULT_NEW_PR_DEBOUNCE_MS: u64 = 1_000;
const DEFAULT_LOW_APPROVAL_POLL_MS: u64 = 20_000;
const DEFAULT_HIGH_APPROVAL_POLL_MS: u64 = 5 * 60_000;
const DEFAULT_TICK_MS: u64 = 100;
const TOKEN_FILE_NAME: &str = "auth-token";

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub bind: String,
    pub port: u16,
    pub data_dir: PathBuf,
    pub new_pr_debounce_ms: u64,
    pub low_approval_poll_ms: u64,
    pub high_approval_poll_ms: u64,
    pub tick_ms: u64,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            bind: DEFAULT_BIND.to_string(),
            port: DEFAULT_PORT,
            data_dir: PathBuf::from("./data"),
            new_pr_debounce_ms: DEFAULT_NEW_PR_DEBOUNCE_MS,
            low_approval_poll_ms: DEFAULT_LOW_APPROVAL_POLL_MS,
            high_approval_poll_ms: DEFAULT_HIGH_APPROVAL_POLL_MS,
            tick_ms: DEFAULT_TICK_MS,
        }
    }
}

fn env_u64(name: &str, fallback: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(fallback)
}

fn env_u16(name: &str, fallback: u16) -> u16 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(fallback)
}

impl ServerConfig {
    pub fn from_env() -> Self {
        Self {
            bind: std::env::var("GH_HELPER_BIND").unwrap_or_else(|_| DEFAULT_BIND.to_string()),
            port: env_u16("GH_HELPER_PORT", DEFAULT_PORT),
            data_dir: PathBuf::from(
                std::env::var("GH_HELPER_DATA_DIR").unwrap_or_else(|_| "./data".to_string()),
            ),
            new_pr_debounce_ms: env_u64(
                "GH_HELPER_NEW_PR_DEBOUNCE_MS",
                DEFAULT_NEW_PR_DEBOUNCE_MS,
            ),
            low_approval_poll_ms: env_u64(
                "GH_HELPER_LOW_APPROVAL_POLL_MS",
                DEFAULT_LOW_APPROVAL_POLL_MS,
            ),
            high_approval_poll_ms: env_u64(
                "GH_HELPER_HIGH_APPROVAL_POLL_MS",
                DEFAULT_HIGH_APPROVAL_POLL_MS,
            ),
            tick_ms: env_u64("GH_HELPER_TICK_MS", DEFAULT_TICK_MS),
        }
    }
}

pub(crate) fn load_or_create_token(data_dir: &Path) -> Result<String, String> {
    std::fs::create_dir_all(data_dir)
        .map_err(|error| format!("Could not create data directory: {error}"))?;
    let path = data_dir.join(TOKEN_FILE_NAME);
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let token = existing.trim().to_string();
        if token.len() >= 16 {
            return Ok(token);
        }
    }
    let token = generate_token()?;
    std::fs::write(&path, format!("{token}\n"))
        .map_err(|error| format!("Could not persist auth token: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(token)
}

fn generate_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| format!("Could not generate auth token: {error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}
