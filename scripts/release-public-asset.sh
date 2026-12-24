#!/usr/bin/env bash
# Public release asset publisher (dry-run by default).
# Real upload requires BRIDGE_RELEASE_PAT and DRY_RUN=0.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VERSION="${VERSION:-sha-$(git rev-parse --short=7 HEAD)}"
GIT_SHA="${GIT_SHA:-$(git rev-parse HEAD)}"
ASSET_NAME="${ASSET_NAME:-bridge-linux-amd64}"
DIST="${DIST:-dist/public-release}"
DRY_RUN="${DRY_RUN:-1}"
MOCK="${MOCK:-0}"

mkdir -p "$DIST"

echo "[release] version=$VERSION git_sha=$GIT_SHA asset=$ASSET_NAME dry_run=$DRY_RUN mock=$MOCK"

# 1. build standalone binary
echo "[release] building linux/amd64 standalone binary"
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o "$DIST/$ASSET_NAME" ./cmd/bridge 2>&1 || {
  # fallback: build a trivial main if cmd/bridge unavailable? fail
  echo "BUILD_FAIL" >&2; exit 1
}

# 2. scan (fail-closed)
echo "[release] scanning binary"
if ! bash scripts/scan-release-binary.sh "$DIST/$ASSET_NAME" scripts/release-scan-allowlist.txt; then
  echo "SCAN_FAIL_CLOSED: aborting upload" >&2
  exit 1
fi

# 3. sha256 + size
SHA256=$(sha256sum "$DIST/$ASSET_NAME" | awk '{print $1}')
SIZE=$(stat -c%s "$DIST/$ASSET_NAME")
echo "$SHA256  $ASSET_NAME" > "$DIST/sha256sums.txt"
echo "[release] sha256=$SHA256 size=$SIZE"

# 4. write manifest
cat > "$DIST/manifest.json" <<JSON
{"version":"$VERSION","git_sha":"$GIT_SHA","asset":"$ASSET_NAME","sha256":"$SHA256","size":$SIZE,"os":"linux","arch":"amd64"}
JSON

# 5. credential check
if [ "$DRY_RUN" != "1" ]; then
  if [ -z "${BRIDGE_RELEASE_PAT:-}" ]; then
    echo "ERROR: BRIDGE_RELEASE_PAT is not set; fail-closed (no GHCR_PAT fallback)" >&2
    exit 1
  fi
fi

# 6. upload (dry-run prints only)
if [ "$DRY_RUN" = "1" ] || [ "$MOCK" = "1" ]; then
  echo "[release] DRY_RUN: would upload $ASSET_NAME to stickland1101/bridge-release tag=$VERSION"
  echo "[release] DRY_RUN: would verify anonymous read-back sha=$SHA256"
  echo "[release] DRY_RUN: would upload sha256sums.txt + manifest.json"
  echo "[release] DRY_RUN OK"
  exit 0
fi

echo "real upload not implemented in lane (owner claims after merge)" >&2
exit 1
