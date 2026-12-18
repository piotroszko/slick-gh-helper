#!/usr/bin/env bash
set -euo pipefail

VERSION="${1:-}"
if [[ -z "${VERSION}" ]]; then
  echo "Usage: $0 <version>   (for example: $0 0.2.0)" >&2
  exit 1
fi
if [[ ! "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Version must be a plain x.y.z value." >&2
  exit 1
fi
if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This release builder builds a macOS universal binary." >&2
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAG="bridge-v${VERSION}"
UNIVERSAL="${ROOT}/bridge/target/slick-gh-bridge-macos-universal"

for tool in cargo rustup lipo shasum gh; do
  if ! command -v "${tool}" >/dev/null 2>&1; then
    echo "${tool} is required." >&2
    exit 1
  fi
done

sed -i '' "s/^version = \"[^\"]*\"/version = \"${VERSION}\"/" "${ROOT}/bridge/Cargo.toml"
rustup target add aarch64-apple-darwin x86_64-apple-darwin >/dev/null
BRIDGE_VERSION="${VERSION}" cargo build --release --target aarch64-apple-darwin --manifest-path "${ROOT}/bridge/Cargo.toml"
BRIDGE_VERSION="${VERSION}" cargo build --release --target x86_64-apple-darwin --manifest-path "${ROOT}/bridge/Cargo.toml"
lipo -create \
  "${ROOT}/bridge/target/aarch64-apple-darwin/release/slick-gh-bridge" \
  "${ROOT}/bridge/target/x86_64-apple-darwin/release/slick-gh-bridge" \
  -output "${UNIVERSAL}"
SHA256="$(shasum -a 256 "${UNIVERSAL}" | awk '{print $1}')"
ASSET_NAME="slick-gh-bridge-macos-universal"
ASSET_URL="https://github.com/piotroszko/slick-gh-helper/releases/download/${TAG}/${ASSET_NAME}"

gh release create "${TAG}" "${UNIVERSAL}#${ASSET_NAME}" \
  --title "Bridge ${VERSION}" \
  --notes "Rust localhost bridge ${VERSION}."

cat > "${ROOT}/bridge/update.json" <<JSON
{
  "version": "${VERSION}",
  "assets": {
    "macos-universal": {
      "url": "${ASSET_URL}",
      "sha256": "${SHA256}"
    }
  }
}
JSON

echo "Published release ${TAG}."
echo "Updated bridge/Cargo.toml, bridge/Cargo.lock, and bridge/update.json. Commit and push them to main so running bridges self-update:"
echo "  git add bridge/Cargo.toml bridge/Cargo.lock bridge/update.json && git commit -m \"Release bridge ${VERSION}\" && git push"
