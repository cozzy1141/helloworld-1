#!/bin/bash
# 资源调度回归：策略解析、无执行端溢出、wrapper 本地路径、租约读写。
# 用法: bash test/sched_regress.sh ./bridge
set -uo pipefail
BIN=${1:-./bridge}
BIN=$(cd "$(dirname "$BIN")" && pwd)/$(basename "$BIN")
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
fail=0
ok() { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1"; fail=$((fail+1)); }

mkdir -p "$TMP"
cat > "$TMP/backends.json" <<'JSON'
{"backends":[]}
JSON
cat > "$TMP/sched.json" <<'JSON'
{"mode":"enforce"}
JSON
export BRIDGE_CONFIG="$TMP/backends.json"
export BRIDGE_SCHED="$TMP/sched.json"
export BRIDGE_LEASES="$TMP/leases.json"
export BRIDGE_LOG="$TMP/wrap.log"

echo "[1] 无执行端：claude 溢出本地"
out=$("$BIN" sched why sid:test -agent claude -cwd /tmp 2>&1)
if grep -q "would be:   local / local" <<<"$out"; then ok "would be local"; else bad "why 输出: $out"; fi

echo "[2] 无执行端：wrapper 本地执行"
out=$(BRIDGE_LOCAL_BIN=/bin/echo "$BIN" agentwrap -- hello 2>/dev/null)
if [ "$out" = "hello" ]; then ok "wrapper local"; else bad "wrapper 输出: $out"; fi

echo "[3] 策略缺省值"
rm -f "$TMP/sched.json"
out=$("$BIN" sched status 2>&1)
if grep -q "mode:        observe" <<<"$out" && grep -q "max_local_cli=1" <<<"$out"; then
  ok "默认 observe / 本地 1"
else
  bad "status: $out"
fi

echo "[4] 坏策略文件 fail-open"
echo '{bad json' > "$TMP/sched.json"
BRIDGE_SCHED="$TMP/sched.json" "$BIN" sched status >/dev/null 2>&1
if [ $? -eq 0 ]; then ok "坏文件不崩"; else bad "坏文件导致失败"; fi

echo "[5] 租约文件 0600"
rm -f "$TMP/sched.json" "$TMP/leases.json"
echo '{"mode":"enforce"}' > "$TMP/sched.json"
BRIDGE_LOCAL_BIN=/bin/echo "$BIN" agentwrap -- lease-test >/dev/null 2>&1
if [ -f "$TMP/leases.json" ]; then
  perm=$(stat -c '%a' "$TMP/leases.json")
  if [ "$perm" = "600" ]; then ok "leases 0600"; else bad "leases 权限 $perm"; fi
else
  bad "没有写租约"
fi

if [ "$fail" -ne 0 ]; then
  echo "sched_regress: $fail 项失败"
  exit 1
fi
echo "sched_regress: 全部通过"
