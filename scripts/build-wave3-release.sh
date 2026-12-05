#!/usr/bin/env bash
# Build the live Wave 3 app and atomically switch public/index.html to it.
set -euo pipefail
cd "$(dirname "$0")/.."

npm run build:wave3

mapfile -t bundles < <(find public/assets -maxdepth 1 -type f -name 'wave3-app-*.js' -printf '%f\n' | sort)
if [ "${#bundles[@]}" -lt 1 ]; then
  echo 'release build produced no wave3-app bundle' >&2
  exit 1
fi
entry=""
for candidate in "${bundles[@]}"; do
  if grep -q 'mcp-server-retry' "public/assets/$candidate"; then
    entry="$candidate"
    break
  fi
done
if [ -z "$entry" ]; then
  echo 'release bundle lacks mcp-server-retry; candidates:' >&2
  printf ' - %s\n' "${bundles[@]}" >&2
  exit 1
fi
bundle="public/assets/$entry"

python3 - "$entry" <<'PY'
from pathlib import Path
import os
import sys

entry = sys.argv[1]
path = Path("public/index.html")
old = path.read_text(encoding="utf-8")
lines = old.splitlines(keepends=True)
needle = 'src="/assets/wave3-app-'
indices = [i for i, line in enumerate(lines) if needle in line]
if len(indices) != 1:
    raise SystemExit(f"expected one live wave3 entry, found {len(indices)}")
i = indices[0]
line = lines[i]
start = line.index(needle) + len('src="/assets/')
end = line.index('"', start)
lines[i] = line[:start] + entry + line[end:]
tmp = path.with_name(path.name + ".tmp")
tmp.write_text("".join(lines), encoding="utf-8")
os.replace(tmp, path)
PY

live=$(grep -oE '/assets/wave3-app-[^" ]+\.js' public/index.html)
test "$live" = "/assets/$entry"
test -f "public${live}"
printf 'wave3 release entry: %s\n' "$live"
printf 'wave3 release sha256: '
sha256sum "$bundle" | cut -d' ' -f1
