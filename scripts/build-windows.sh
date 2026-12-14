#!/usr/bin/env bash
# Build the native Windows bridge binaries and checksums (no publish).
#
# Output:
#   dist/windows/bridge-windows-amd64.exe (+ .sha256)
#   dist/windows/bridge-windows-arm64.exe (+ .sha256)
#   dist/windows/VERSION
#
# Release mapping: tag windows-v<version>, assets named bridge-windows-<arch>.exe
# and .exe.sha256. The installer accepts -Version <tag> (or latest).
set -euo pipefail

cd "$(dirname "$0")/.."

VERSION="${VERSION:-$(git describe --tags --always --dirty 2>/dev/null || echo dev)}"
OUT="${OUT:-dist/windows}"
mkdir -p "$OUT"

echo "windows-dist: version=$VERSION out=$OUT"
printf '%s\n' "$VERSION" > "$OUT/VERSION"

for arch in amd64 arm64; do
  echo "  build GOOS=windows GOARCH=$arch"
  CGO_ENABLED=0 GOOS=windows GOARCH="$arch" \
    go build -trimpath -ldflags "-s -w -X main.Version=$VERSION" \
    -o "$OUT/bridge-windows-$arch.exe" ./cmd/bridge
  # sidecar: "<sha256>  <basename>" (installer reads the first whitespace field)
  (cd "$OUT" && sha256sum "bridge-windows-$arch.exe" > "bridge-windows-$arch.exe.sha256")
done

# Ship the PowerShell entry points next to the binaries so a release has one
# consistent asset set (installer + uninstaller + checksums).
cp deploy/windows/install-bridge.ps1 deploy/windows/uninstall-bridge.ps1 "$OUT/"

if command -v file >/dev/null 2>&1; then
  file "$OUT"/bridge-windows-*.exe
fi
ls -lh "$OUT"
cat "$OUT"/*.sha256
