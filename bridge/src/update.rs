use crate::gh::run_command_with_timeout;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

pub const DEFAULT_UPDATE_URL: &str =
    "https://raw.githubusercontent.com/piotroszko/slick-gh-helper/main/bridge/update.json";
const DEFAULT_INTERVAL_SECS: u64 = 6 * 60 * 60;
const MIN_INTERVAL_SECS: u64 = 60;
const MANIFEST_FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(75);
const UPDATER_STACK_BYTES: usize = 128 * 1024;

#[derive(Debug, Clone, PartialEq)]
struct UpdateAsset {
    url: String,
    sha256: String,
}

#[derive(Debug, Clone, PartialEq)]
struct UpdateManifest {
    version: String,
    assets: HashMap<String, UpdateAsset>,
}

#[derive(Debug, Clone, PartialEq)]
enum UpdateOutcome {
    UpToDate,
    Updated { version: String },
}

trait UpdateTransport {
    fn fetch_text(&self, url: &str) -> Result<String, String>;
    fn download(&self, url: &str, dest: &Path) -> Result<(), String>;
}

struct CurlTransport;

fn run_curl(command: &mut Command, timeout: Duration) -> Result<String, String> {
    let output = run_command_with_timeout(command, timeout, "curl not found on PATH.")
        .map_err(|error| error.detail)?;
    if !output.success {
        let detail = output.stderr.trim();
        return Err(if detail.is_empty() {
            "curl failed.".into()
        } else {
            detail.to_string()
        });
    }
    Ok(output.stdout)
}

impl UpdateTransport for CurlTransport {
    fn fetch_text(&self, url: &str) -> Result<String, String> {
        let mut command = Command::new("curl");
        command.args([
            "--fail",
            "--silent",
            "--show-error",
            "--location",
            "--max-time",
            "15",
            "--max-filesize",
            "65536",
            url,
        ]);
        run_curl(&mut command, MANIFEST_FETCH_TIMEOUT)
    }

    fn download(&self, url: &str, dest: &Path) -> Result<(), String> {
        let mut command = Command::new("curl");
        command
            .args([
                "--fail",
                "--silent",
                "--show-error",
                "--location",
                "--max-time",
                "60",
                "--output",
            ])
            .arg(dest)
            .arg(url);
        run_curl(&mut command, DOWNLOAD_TIMEOUT).map(|_| ())
    }
}

fn version() -> &'static str {
    option_env!("BRIDGE_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

fn parse_version(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let without_prefix = trimmed
        .strip_prefix("bridge-v")
        .or_else(|| trimmed.strip_prefix('v'))
        .unwrap_or(trimmed);
    let mut parts = without_prefix.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch_part = parts.next()?;
    let patch_digits: String = patch_part
        .chars()
        .take_while(|character| character.is_ascii_digit())
        .collect();
    if patch_digits.is_empty() {
        return None;
    }
    let patch = patch_digits.parse::<u64>().ok()?;
    Some((major, minor, patch))
}

fn is_newer(remote: &str, current: &str) -> Result<bool, String> {
    let remote_version =
        parse_version(remote).ok_or_else(|| format!("Invalid manifest version: {remote}"))?;
    let current_version =
        parse_version(current).ok_or_else(|| format!("Invalid current version: {current}"))?;
    Ok(remote_version > current_version)
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn parse_manifest(text: &str) -> Result<UpdateManifest, String> {
    let value: Value =
        serde_json::from_str(text).map_err(|_| "Update manifest is invalid JSON.".to_string())?;
    let object = value
        .as_object()
        .ok_or_else(|| "Update manifest must be a JSON object.".to_string())?;
    let version = object
        .get("version")
        .and_then(Value::as_str)
        .filter(|version| parse_version(version).is_some())
        .ok_or_else(|| "Update manifest has an invalid version.".to_string())?
        .to_string();
    let assets_object = object
        .get("assets")
        .and_then(Value::as_object)
        .ok_or_else(|| "Update manifest has invalid assets.".to_string())?;
    let mut assets = HashMap::new();
    for (key, entry) in assets_object {
        let asset = entry
            .as_object()
            .ok_or_else(|| format!("Update asset {key} is invalid."))?;
        let url = asset
            .get("url")
            .and_then(Value::as_str)
            .filter(|url| url.starts_with("https://"))
            .ok_or_else(|| format!("Update asset {key} has an invalid URL."))?
            .to_string();
        let sha256 = asset
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|sha| valid_sha256(sha))
            .ok_or_else(|| format!("Update asset {key} has an invalid sha256."))?
            .to_ascii_lowercase();
        assets.insert(key.clone(), UpdateAsset { url, sha256 });
    }
    Ok(UpdateManifest { version, assets })
}

fn platform_keys() -> Vec<String> {
    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let mut keys = vec![format!("{os}-{arch}")];
    if os == "macos" {
        keys.push("macos-universal".to_string());
    }
    keys
}

fn select_asset<'a>(manifest: &'a UpdateManifest, keys: &[String]) -> Option<&'a UpdateAsset> {
    keys.iter().find_map(|key| manifest.assets.get(key))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    Ok(sha256_hex(&bytes))
}

fn check_for_update(
    transport: &dyn UpdateTransport,
    manifest_url: &str,
    current_version: &str,
    current_exe: &Path,
) -> Result<UpdateOutcome, String> {
    let manifest_text = transport.fetch_text(manifest_url)?;
    let manifest = parse_manifest(&manifest_text)?;
    if !is_newer(&manifest.version, current_version)? {
        return Ok(UpdateOutcome::UpToDate);
    }
    let keys = platform_keys();
    let asset = select_asset(&manifest, &keys)
        .ok_or_else(|| format!("No update asset for {}.", keys.join(", ")))?;
    let parent = current_exe
        .parent()
        .ok_or_else(|| "Current executable has no parent directory.".to_string())?;
    let temp_path = parent.join(format!(".slick-gh-bridge-update-{}", std::process::id()));
    let _ = fs::remove_file(&temp_path);
    transport.download(&asset.url, &temp_path)?;
    let actual = match sha256_file(&temp_path) {
        Ok(actual) => actual,
        Err(error) => {
            let _ = fs::remove_file(&temp_path);
            return Err(error);
        }
    };
    if actual != asset.sha256 {
        let _ = fs::remove_file(&temp_path);
        return Err("Downloaded bridge checksum did not match the manifest.".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) = fs::set_permissions(&temp_path, fs::Permissions::from_mode(0o755)) {
            let _ = fs::remove_file(&temp_path);
            return Err(error.to_string());
        }
    }
    if let Err(error) = fs::rename(&temp_path, current_exe) {
        let _ = fs::remove_file(&temp_path);
        return Err(error.to_string());
    }
    Ok(UpdateOutcome::Updated {
        version: manifest.version,
    })
}

#[cfg(unix)]
fn reexec(current_exe: &Path) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    let error = Command::new(current_exe).exec();
    Err(format!("Could not restart bridge after update: {error}"))
}

#[cfg(not(unix))]
fn reexec(_current_exe: &Path) -> Result<(), String> {
    Err("Bridge self-update restart is only supported on Unix.".into())
}

fn update_once(manifest_url: &str) -> Result<bool, String> {
    let current_exe = std::env::current_exe().map_err(|error| error.to_string())?;
    match check_for_update(&CurlTransport, manifest_url, version(), &current_exe)? {
        UpdateOutcome::UpToDate => Ok(false),
        UpdateOutcome::Updated { version } => {
            println!("[gh-helper-bridge] updated to {version}; restarting");
            reexec(&current_exe)?;
            Ok(true)
        }
    }
}

pub(crate) fn spawn_updater() {
    if matches!(
        std::env::var("GH_BRIDGE_NO_UPDATE").as_deref(),
        Ok("1") | Ok("true") | Ok("yes")
    ) {
        return;
    }
    let manifest_url =
        std::env::var("GH_BRIDGE_UPDATE_URL").unwrap_or_else(|_| DEFAULT_UPDATE_URL.to_string());
    let interval_secs = std::env::var("GH_BRIDGE_UPDATE_INTERVAL_SECS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(DEFAULT_INTERVAL_SECS)
        .max(MIN_INTERVAL_SECS);
    let spawn_result = std::thread::Builder::new()
        .name("gh-bridge-updater".into())
        .stack_size(UPDATER_STACK_BYTES)
        .spawn(move || loop {
            if let Err(error) = update_once(&manifest_url) {
                eprintln!("[gh-helper-bridge] update check failed: {error}");
            }
            std::thread::sleep(Duration::from_secs(interval_secs));
        });
    if spawn_result.is_err() {
        eprintln!("[gh-helper-bridge] could not start updater thread");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    struct FakeTransport {
        manifest: Result<String, String>,
        bytes: Result<Vec<u8>, String>,
        fetches: Mutex<Vec<String>>,
        downloads: Mutex<Vec<String>>,
    }

    impl FakeTransport {
        fn new(manifest: Result<String, String>, bytes: Result<Vec<u8>, String>) -> Self {
            Self {
                manifest,
                bytes,
                fetches: Mutex::new(Vec::new()),
                downloads: Mutex::new(Vec::new()),
            }
        }
    }

    impl UpdateTransport for FakeTransport {
        fn fetch_text(&self, url: &str) -> Result<String, String> {
            self.fetches.lock().unwrap().push(url.to_string());
            self.manifest.clone()
        }

        fn download(&self, url: &str, dest: &Path) -> Result<(), String> {
            self.downloads.lock().unwrap().push(url.to_string());
            let bytes = self.bytes.clone()?;
            fs::create_dir_all(dest.parent().unwrap()).map_err(|error| error.to_string())?;
            fs::write(dest, bytes).map_err(|error| error.to_string())
        }
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "slick-gh-bridge-{name}-{}-{unique}",
            std::process::id()
        ))
    }

    fn manifest_for(bytes: &[u8], version: &str, key: &str) -> String {
        json!({
            "version": version,
            "assets": {
                key: {
                    "url": "https://example.test/slick-gh-bridge",
                    "sha256": sha256_hex(bytes)
                }
            }
        })
        .to_string()
    }

    #[test]
    fn parses_versions_and_compares_updates() {
        assert_eq!(parse_version("bridge-v1.2.3"), Some((1, 2, 3)));
        assert_eq!(parse_version("v0.1.0-beta.1"), Some((0, 1, 0)));
        assert_eq!(parse_version("0.10.0"), Some((0, 10, 0)));
        assert_eq!(parse_version("not-a-version"), None);
        assert_eq!(is_newer("0.2.0", "0.1.9"), Ok(true));
        assert_eq!(is_newer("0.1.0", "0.1.0"), Ok(false));
        assert_eq!(is_newer("0.9.0", "0.10.0"), Ok(false));
        assert!(is_newer("bad", "0.1.0").is_err());
    }

    #[test]
    fn parses_manifests_and_rejects_bad_assets() {
        let sha = sha256_hex(b"binary");
        let manifest = parse_manifest(&manifest_for(b"binary", "1.0.0", "macos-aarch64")).unwrap();
        assert_eq!(manifest.version, "1.0.0");
        assert_eq!(
            manifest.assets.get("macos-aarch64"),
            Some(&UpdateAsset {
                url: "https://example.test/slick-gh-bridge".into(),
                sha256: sha.clone()
            })
        );
        assert!(parse_manifest("not json").is_err());
        assert!(parse_manifest(&json!({"version": "1.0.0"}).to_string()).is_err());
        assert!(parse_manifest(
            &json!({
                "version": "1.0.0",
                "assets": {"macos": {"url": "http://insecure.test/bin", "sha256": sha}}
            })
            .to_string()
        )
        .is_err());
        assert!(parse_manifest(
            &json!({
                "version": "1.0.0",
                "assets": {"macos": {"url": "https://example.test/bin", "sha256": "short"}}
            })
            .to_string()
        )
        .is_err());
    }

    #[test]
    fn selects_platform_asset_with_universal_fallback() {
        let manifest = UpdateManifest {
            version: "1.0.0".into(),
            assets: HashMap::from([
                (
                    "macos-aarch64".into(),
                    UpdateAsset {
                        url: "https://example.test/arm".into(),
                        sha256: "a".repeat(64),
                    },
                ),
                (
                    "macos-universal".into(),
                    UpdateAsset {
                        url: "https://example.test/universal".into(),
                        sha256: "b".repeat(64),
                    },
                ),
            ]),
        };
        let keys = vec!["macos-aarch64".to_string(), "macos-universal".to_string()];
        assert_eq!(
            select_asset(&manifest, &keys).map(|asset| asset.url.as_str()),
            Some("https://example.test/arm")
        );
        let fallback_keys = vec!["macos-x86_64".to_string(), "macos-universal".to_string()];
        assert_eq!(
            select_asset(&manifest, &fallback_keys).map(|asset| asset.url.as_str()),
            Some("https://example.test/universal")
        );
        assert!(select_asset(&manifest, &["linux-x86_64".to_string()]).is_none());
    }

    #[test]
    fn updates_binary_after_checksum_match() {
        let dir = temp_dir("replace");
        fs::create_dir_all(&dir).unwrap();
        let current = dir.join("slick-gh-bridge");
        fs::write(&current, b"old-binary").unwrap();
        let bytes = b"new-binary".to_vec();
        let key = platform_keys().remove(0);
        let transport =
            FakeTransport::new(Ok(manifest_for(&bytes, "9.9.9", &key)), Ok(bytes.clone()));
        let outcome = check_for_update(
            &transport,
            "https://example.test/manifest.json",
            "0.1.0",
            &current,
        )
        .unwrap();
        assert_eq!(
            outcome,
            UpdateOutcome::Updated {
                version: "9.9.9".into()
            }
        );
        assert_eq!(fs::read(&current).unwrap(), bytes);
        assert_eq!(
            transport.fetches.lock().unwrap().as_slice(),
            ["https://example.test/manifest.json"]
        );
        assert_eq!(transport.downloads.lock().unwrap().len(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&current).unwrap().permissions().mode() & 0o111,
                0o111
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn skips_download_when_version_is_current() {
        let dir = temp_dir("current");
        fs::create_dir_all(&dir).unwrap();
        let current = dir.join("slick-gh-bridge");
        fs::write(&current, b"old-binary").unwrap();
        let key = platform_keys().remove(0);
        let transport = FakeTransport::new(
            Ok(manifest_for(b"new-binary", "0.1.0", &key)),
            Ok(b"new-binary".to_vec()),
        );
        let outcome = check_for_update(
            &transport,
            "https://example.test/manifest.json",
            "0.1.0",
            &current,
        )
        .unwrap();
        assert_eq!(outcome, UpdateOutcome::UpToDate);
        assert!(transport.downloads.lock().unwrap().is_empty());
        assert_eq!(fs::read(&current).unwrap(), b"old-binary");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_checksum_mismatch_and_missing_asset() {
        let dir = temp_dir("mismatch");
        fs::create_dir_all(&dir).unwrap();
        let current = dir.join("slick-gh-bridge");
        fs::write(&current, b"old-binary").unwrap();
        let key = platform_keys().remove(0);
        let transport = FakeTransport::new(
            Ok(manifest_for(b"expected-binary", "9.9.9", &key)),
            Ok(b"tampered-binary".to_vec()),
        );
        let result = check_for_update(
            &transport,
            "https://example.test/manifest.json",
            "0.1.0",
            &current,
        );
        assert!(result.is_err());
        assert_eq!(fs::read(&current).unwrap(), b"old-binary");
        assert_eq!(
            fs::read_dir(&dir).unwrap().count(),
            1,
            "temp download should be removed"
        );

        let transport = FakeTransport::new(
            Ok(manifest_for(b"new-binary", "9.9.9", "unrelated-platform")),
            Ok(b"new-binary".to_vec()),
        );
        let result = check_for_update(
            &transport,
            "https://example.test/manifest.json",
            "0.1.0",
            &current,
        );
        assert!(result.is_err());
        assert!(transport.downloads.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
