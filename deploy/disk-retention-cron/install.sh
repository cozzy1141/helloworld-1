#!/usr/bin/env bash
# Idempotent installer for the unified disk-retention cron wiring
# (deploy/cron/bridge-disk-retention.cron, dry-run by default).
#
# Usage:
#   sudo bash deploy/disk-retention-cron/install.sh --enable
#   bash deploy/disk-retention-cron/install.sh --enable --dry-run
#   sudo bash deploy/disk-retention-cron/install.sh --status
#   sudo bash deploy/disk-retention-cron/install.sh --check
#   sudo bash deploy/disk-retention-cron/install.sh --disable
#   sudo bash deploy/disk-retention-cron/install.sh --uninstall
#   sudo bash deploy/disk-retention-cron/install.sh --enable --cron-dir DIR --log FILE
#   bash deploy/disk-retention-cron/install.sh --enable --cron-file FILE --log FILE
#
# Only the single managed target is touched (<cron-dir>/bridge-disk-retention,
# or --cron-file FILE). Re-running --enable atomically overwrites that target
# with the checked-in dry-run content, so there is never a duplicate schedule
# line or implicit --apply activation. --dry-run makes no filesystem changes.
# --check is read-only: target must match the checked-in source (still dry-run)
# and, unless --no-smoke is given, runs the policy tool against a temp missing
# root with injected disk-full bytes to prove rc=0 dry-run reporting + metadata.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
NAME=bridge-disk-retention
SRC="$HERE/../cron/bridge-disk-retention.cron"
TOOL="$HERE/../disk-retention.py"
POLICY="$HERE/../disk-retention-policy.json"
CRON_DIR=/etc/cron.d
CRON_FILE=""
LOG=/home/collin/.local/state/bridge/disk-retention.log
LOG_USER=${LOG_USER:-collin}
ACTION=""
DRY_RUN=0
SMOKE=1

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --enable) ACTION=enable ;;
    --disable|--uninstall) ACTION=disable ;;
    --status) ACTION=status ;;
    --check) ACTION=check ;;
    --dry-run) DRY_RUN=1 ;;
    --no-smoke) SMOKE=0 ;;
    --cron-dir) CRON_DIR=${2:?--cron-dir 需要目录}; shift ;;
    --cron-dir=*) CRON_DIR=${1#*=} ;;
    --cron-file|--crontab-file) CRON_FILE=${2:?--cron-file 需要文件}; shift ;;
    --cron-file=*|--crontab-file=*) CRON_FILE=${1#*=} ;;
    --log) LOG=${2:?--log 需要文件}; shift ;;
    --log=*) LOG=${1#*=} ;;
    --source) SRC=${2:?--source 需要文件}; shift ;;
    --source=*) SRC=${1#*=} ;;
    --tool) TOOL=${2:?--tool 需要文件}; shift ;;
    --tool=*) TOOL=${1#*=} ;;
    --policy) POLICY=${2:?--policy 需要文件}; shift ;;
    --policy=*) POLICY=${1#*=} ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [ -z "$ACTION" ]; then
  if [ "$DRY_RUN" = 1 ]; then
    ACTION=enable
  else
    usage >&2
    exit 2
  fi
fi
[ -r "$SRC" ] || { echo "找不到 cron 源文件: $SRC" >&2; exit 1; }

if [ -n "$CRON_FILE" ]; then
  TARGET=$CRON_FILE
else
  TARGET="$CRON_DIR/$NAME"
fi

need_root_for_default_target() {
  if [ "$DRY_RUN" = 1 ]; then
    return 0
  fi
  if [ -z "$CRON_FILE" ] && [ "$CRON_DIR" = /etc/cron.d ] && [ "$(id -u)" != 0 ]; then
    echo "写入 $TARGET 需要 root；或用 --cron-dir/--cron-file 指向可写目标。" >&2
    exit 1
  fi
}

command_line() {
  grep -vE '^[[:space:]]*(#|$|[A-Za-z_]+=)' "$SRC" | tail -n 1
}

run_smoke() {
  if [ "$SMOKE" != 1 ]; then
    return 0
  fi
  [ -r "$TOOL" ] || { echo "找不到保留工具: $TOOL" >&2; return 1; }
  [ -r "$POLICY" ] || { echo "找不到策略文件: $POLICY" >&2; return 1; }
  command -v python3 >/dev/null 2>&1 || { echo "找不到 python3" >&2; return 1; }
  tmpd=$(mktemp -d "${TMPDIR:-/tmp}/disk-retention-check.XXXXXX")
  out="$tmpd/out.jsonl"
  rc=0
  python3 "$TOOL" \
      --config "$POLICY" --root "$tmpd/missing-tree" \
      --index "$tmpd/index.jsonl" --lock "$tmpd/lock" \
      --state "$tmpd/state.json" --disk-free-bytes 0 >"$out" 2>&1 || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "dry-run smoke 失败 rc=$rc" >&2
    sed -n '1,20p' "$out" >&2 || true
    rm -rf "$tmpd"
    return 1
  fi
  if ! python3 - "$out" <<'PY'
import json
import sys

events = []
with open(sys.argv[1], "r", encoding="utf-8", errors="replace") as fh:
    for line in fh:
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except Exception:
            pass
sums = [e for e in events if e.get("event") == "summary"]
if not sums:
    print("dry-run smoke: no summary event", file=sys.stderr)
    sys.exit(1)
s = sums[-1]
if s.get("mode") != "dry-run" or s.get("tier") != "critical" \
        or s.get("reclaimed_bytes") != 0:
    print("dry-run smoke: unexpected summary %r" % (s,), file=sys.stderr)
    sys.exit(1)
for key in ("watermark", "retention", "protection", "limit_hits"):
    if key not in s:
        print("dry-run smoke: missing summary field %s" % key, file=sys.stderr)
        sys.exit(1)
PY
  then
    echo "dry-run smoke 输出校验失败" >&2
    rm -rf "$tmpd"
    return 1
  fi
  rm -rf "$tmpd"
  echo "dry-run smoke: ok (mode=dry-run tier=critical missing-root rc=0 zero-write)"
}

case "$ACTION" in
  enable)
    if [ "$DRY_RUN" = 1 ]; then
      if [ -f "$TARGET" ]; then
        if cmp -s "$SRC" "$TARGET"; then
          state=unchanged
        else
          state=update
        fi
      else
        state=create
      fi
      echo "[dry-run] would $state: $TARGET"
      if [ -e "$LOG" ]; then
        echo "[dry-run] log exists: $LOG"
      else
        echo "[dry-run] would create log: $LOG"
      fi
      command_line
      exit 0
    fi
    need_root_for_default_target
    target_dir=$(dirname "$TARGET")
    install -d -m 0755 "$target_dir"
    tmp=$(mktemp "$target_dir/.${NAME}.XXXXXX")
    trap 'rm -f "$tmp"' EXIT
    cat "$SRC" >"$tmp"
    chmod 0644 "$tmp"
    if [ -f "$TARGET" ] && cmp -s "$tmp" "$TARGET"; then
      rm -f "$tmp"
      trap - EXIT
      state="已安装（无变化，幂等）"
    else
      mv -f "$tmp" "$TARGET"
      trap - EXIT
      state="已安装（幂等覆盖，不会重复）"
    fi
    if [ ! -e "$LOG" ]; then
      mkdir -p "$(dirname "$LOG")"
      : >"$LOG"
      if [ "$(id -u)" = 0 ] && id "$LOG_USER" >/dev/null 2>&1; then
        chown "$LOG_USER": "$LOG" 2>/dev/null || true
      fi
      chmod 0644 "$LOG" 2>/dev/null || true
    fi
    echo "$state：$TARGET"
    command_line
    echo "日志：$LOG"
    ;;
  disable)
    if [ "$DRY_RUN" = 1 ]; then
      if [ -e "$TARGET" ]; then
        echo "[dry-run] would remove: $TARGET"
      else
        echo "[dry-run] nothing to remove: $TARGET"
      fi
      echo "[dry-run] log kept: $LOG"
      exit 0
    fi
    need_root_for_default_target
    if [ -e "$TARGET" ]; then
      rm -f "$TARGET"
      echo "已移除：$TARGET（日志保留：$LOG）"
    else
      echo "未安装：$TARGET（无需移除；日志保留：$LOG）"
    fi
    ;;
  check)
    echo "== cron =="
    if [ ! -f "$TARGET" ]; then
      echo "not installed: $TARGET" >&2
      exit 1
    fi
    if ! cmp -s "$SRC" "$TARGET"; then
      echo "drift: $TARGET 与仓库源不一致（重跑 --enable 覆盖）" >&2
      exit 1
    fi
    line=$(command_line)
    case "$line" in
      *--apply*)
        echo "unsafe: 活跃调度行包含 --apply，默认必须先 dry-run" >&2
        exit 1
        ;;
    esac
    echo "installed: $TARGET (与仓库源一致；默认 dry-run)"
    echo "$line"
    if [ "$SMOKE" = 1 ]; then
      echo "== dry-run smoke =="
      run_smoke
    fi
    ;;
  status)
    echo "== cron =="
    if [ -f "$TARGET" ]; then
      if cmp -s "$SRC" "$TARGET"; then
        echo "installed: $TARGET (与仓库源一致；默认 dry-run)"
      else
        echo "drift: $TARGET 与仓库源不一致（重跑 --enable 覆盖）"
      fi
      command_line
    else
      echo "not installed: $TARGET"
    fi
    echo "== log =="
    if [ -f "$LOG" ]; then
      ls -l "$LOG"
      tail -n 3 "$LOG" || true
    else
      echo "(无日志：$LOG)"
    fi
    ;;
esac
