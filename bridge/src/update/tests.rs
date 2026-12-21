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
