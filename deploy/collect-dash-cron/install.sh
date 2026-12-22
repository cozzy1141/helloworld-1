#!/usr/bin/env bash
# Idempotent installer for the collect-dash cron wiring (deploy/cron/bridge-collect-dash.cron).
#
# Usage:
#   sudo bash deploy/collect-dash-cron/install.sh --ensure
#   BRIDGE_COLLECT_DASH_CRON_DISABLED=1 sudo bash deploy/collect-dash-cron/install.sh --ensure
#   sudo bash deploy/collect-dash-cron/install.sh --enable
#   bash deploy/collect-dash-cron/install.sh --enable --dry-run
#   sudo bash deploy/collect-dash-cron/install.sh --status
#   sudo bash deploy/collect-dash-cron/install.sh --check [--supply-max-age 20m]
#   sudo bash deploy/collect-dash-cron/install.sh --status --crontab-check
#   sudo bash deploy/collect-dash-cron/install.sh --disable
#   sudo bash deploy/collect-dash-cron/install.sh --uninstall
#   sudo bash deploy/collect-dash-cron/install.sh --enable --cron-dir DIR --log FILE  # tests/staging
#   bash deploy/collect-dash-cron/install.sh --enable --cron-file FILE --log FILE    # temp crontab file smoke
#
# Only the single managed target is touched (<cron-dir>/bridge-collect-dash, or
# --cron-file FILE). Re-running --enable atomically overwrites that target with
# the checked-in content, so there is never a duplicate schedule line.
# --ensure is the deployment entrypoint with three states: an already-matching
# target is silent rc=0; a missing target is created once; a target that exists
# with different content is a conflict: it is reported and never overwritten
# (audit it, then use --enable to adopt it explicitly, or --disable first).
# A failed write is fatal: rc!=0 and no success line is printed unless the target
# is re-read and matches the checked-in source.
# It is enabled by default. BRIDGE_COLLECT_DASH_CRON_DISABLED=1|true|yes|on is
# the escape switch: --ensure/--enable remove the managed target and do not
# create it (0|false|no|off|unset keeps it enabled). The cron file itself cannot
# read this env; the escape is applied by this installer at deploy time.
# Dual-write exit: once this managed /etc/cron.d file is deployed, delete any
# hand-installed crontab entry for the same collect-dash command; owner keeper.
# The installer detects such entries by default only for the real /etc/cron.d
# target (or with --crontab-check): --ensure/--enable warn, --check fails,
# --status reports none/dual-write/UNKNOWN. It never deletes the hand entry.
# --dry-run prints the planned create/update/unchanged/remove action and makes
# no filesystem changes (no target, parent directory, or log creation).
# --check is read-only: the target must match the checked-in source, and unless
# --no-db-check is given, the running dash container must be able to open its DB
# with `bridge db health` and report a fresh supply watermark (default 20m).
# A missing DB or stale watermark fails; it is never created or hand-edited.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
NAME=bridge-collect-dash
SRC="$HERE/../cron/bridge-collect-dash.cron"
CRON_DIR=/etc/cron.d
CRON_FILE=""
LOG=/home/collin/.local/state/bridge/collect-dash.cron.log
ACTION=""
DRY_RUN=0
DOCKER=${DOCKER:-docker}
DASH_CONTAINER=bridge-dash
DASH_DB=/home/bridge/.local/state/bridge/bridge.db
DASH_BRIDGE=/usr/local/bin/bridge
DB_CHECK=1
SUPPLY_MAX_AGE=20m
ENV_DISABLED=BRIDGE_COLLECT_DASH_CRON_DISABLED
CRONTAB_CHECK=auto
CRONTAB_STATE=skipped
CRONTAB_MATCHES=""

usage() {
  sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

escape_disabled() {
  case "$(printf '%s' "${!ENV_DISABLED:-}" | tr '[:upper:]' '[:lower:]')" in
    1|true|yes|on) return 0 ;;
    *) return 1 ;;
  esac
}

while [ $# -gt 0 ]; do
  case "$1" in
    --ensure) ACTION=ensure ;;
    --enable) ACTION=enable ;;
    --disable|--uninstall) ACTION=disable ;;
    --status) ACTION=status ;;
    --check) ACTION=check ;;
    --dry-run) DRY_RUN=1 ;;
    --docker) DOCKER=${2:?--docker 需要命令}; shift ;;
    --docker=*) DOCKER=${1#*=} ;;
    --container) DASH_CONTAINER=${2:?--container 需要名字}; shift ;;
    --container=*) DASH_CONTAINER=${1#*=} ;;
    --dash-db) DASH_DB=${2:?--dash-db 需要路径}; shift ;;
    --dash-db=*) DASH_DB=${1#*=} ;;
    --dash-bridge) DASH_BRIDGE=${2:?--dash-bridge 需要路径}; shift ;;
    --dash-bridge=*) DASH_BRIDGE=${1#*=} ;;
    --no-db-check) DB_CHECK=0 ;;
    --crontab-check) CRONTAB_CHECK=yes ;;
    --no-crontab-check) CRONTAB_CHECK=no ;;
    --supply-max-age) SUPPLY_MAX_AGE=${2:?--supply-max-age 需要时长}; shift ;;
    --supply-max-age=*) SUPPLY_MAX_AGE=${1#*=} ;;
    --cron-dir) CRON_DIR=${2:?--cron-dir 需要目录}; shift ;;
    --cron-dir=*) CRON_DIR=${1#*=} ;;
    --cron-file|--crontab-file) CRON_FILE=${2:?--cron-file 需要文件}; shift ;;
    --cron-file=*|--crontab-file=*) CRON_FILE=${1#*=} ;;
    --log) LOG=${2:?--log 需要文件}; shift ;;
    --log=*) LOG=${1#*=} ;;
    --source) SRC=${2:?--source 需要文件}; shift ;;
    --source=*) SRC=${1#*=} ;;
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

crontab_check_enabled() {
  case "$CRONTAB_CHECK" in
    yes) return 0 ;;
    no) return 1 ;;
  esac
  [ -z "$CRON_FILE" ] && [ "$CRON_DIR" = /etc/cron.d ]
}

# Classify the live user crontab: none / dual-write / UNKNOWN. A hand-installed
# entry is never removed here (owner keeper); an unreadable crontab is UNKNOWN,
# never treated as clean.
check_crontab_dual_write() {
  local out
  CRONTAB_MATCHES=""
  if ! crontab_check_enabled; then
    CRONTAB_STATE=skipped
    return 0
  fi
  if ! command -v crontab >/dev/null 2>&1; then
    CRONTAB_STATE=unknown
    return 0
  fi
  if out=$(crontab -l 2>&1); then
    :
  else
    case "$out" in
      *"no crontab"*) CRONTAB_STATE=none; return 0 ;;
      *) CRONTAB_STATE=unknown; return 0 ;;
    esac
  fi
  CRONTAB_MATCHES=$(printf '%s\n' "$out" \
    | grep -vE '^[[:space:]]*(#|$)' \
    | grep -F 'collect-dash' || true)
  if [ -n "$CRONTAB_MATCHES" ]; then
    CRONTAB_STATE=dual-write
  else
    CRONTAB_STATE=none
  fi
}

warn_crontab_dual_write() {
  check_crontab_dual_write
  [ "$CRONTAB_STATE" = dual-write ] || return 0
  echo "警告：crontab 仍有手工 collect-dash 条目（dual-write）；受管文件部署后请删除（owner keeper）：" >&2
  printf '%s\n' "$CRONTAB_MATCHES" | sed 's/^/  /' >&2
}

report_crontab_status() {
  check_crontab_dual_write
  case "$CRONTAB_STATE" in
    skipped) echo "(未检查：非默认 cron 目标；加 --crontab-check 强制)" ;;
    unknown) echo "UNKNOWN：无法读取 crontab（不当作无手装条目）" ;;
    none) echo "none：未发现手工 collect-dash 条目" ;;
    dual-write)
      echo "dual-write：crontab 仍有手工 collect-dash 条目（owner keeper 删除）："
      printf '%s\n' "$CRONTAB_MATCHES" | sed 's/^/  /'
      ;;
  esac
}

require_crontab_clean_for_check() {
  check_crontab_dual_write
  case "$CRONTAB_STATE" in
    dual-write)
      echo "dual-write：crontab 仍有手工 collect-dash 条目；删除后再 check（owner keeper）：" >&2
      printf '%s\n' "$CRONTAB_MATCHES" | sed 's/^/  /' >&2
      exit 1
      ;;
    unknown)
      echo "UNKNOWN：无法读取 crontab；未证明无手装条目，不当作 PASS" >&2
      ;;
  esac
}

# Atomically install SRC at TARGET. Returns 1 when TARGET already matches
# (no write), 0 when it was created/replaced, 2 on any write failure. Failures
# are explicit returns (not set -e) because callers test the result.
atomic_install_target() {
  local target_dir tmp
  target_dir=$(dirname "$TARGET")
  if [ -d "$TARGET" ]; then
    echo "目标不是普通文件（是目录）：$TARGET" >&2
    return 2
  fi
  if ! install -d -m 0755 "$target_dir"; then
    echo "无法创建目标目录：$target_dir" >&2
    return 2
  fi
  if ! tmp=$(mktemp "$target_dir/.${NAME}.XXXXXX"); then
    echo "无法在目标目录创建临时文件：$target_dir" >&2
    return 2
  fi
  trap 'rm -f "$tmp"' EXIT
  if ! cat "$SRC" >"$tmp" || ! chmod 0644 "$tmp"; then
    rm -f "$tmp"
    trap - EXIT
    echo "写入临时文件失败：$target_dir" >&2
    return 2
  fi
  if [ -f "$TARGET" ] && cmp -s "$tmp" "$TARGET"; then
    rm -f "$tmp"
    trap - EXIT
    return 1
  fi
  if ! mv -f "$tmp" "$TARGET"; then
    rm -f "$tmp"
    trap - EXIT
    echo "原子替换失败：$TARGET" >&2
    return 2
  fi
  trap - EXIT
  return 0
}

# Re-read the target after a write: no success line without this passing.
verify_target_matches() {
  if [ ! -f "$TARGET" ] || ! cmp -s "$SRC" "$TARGET"; then
    echo "安装失败：$TARGET 不存在或与仓库源不一致" >&2
    exit 1
  fi
}

# Escape switch: remove the managed schedule and stay off. Silent when the
# target is already absent so a repeated ensure is a no-op.
remove_disabled_target() {
  if [ -e "$TARGET" ]; then
    rm -f "$TARGET"
    echo "已禁用（$ENV_DISABLED）：已移除 $TARGET"
  fi
}

case "$ACTION" in
  ensure)
    if escape_disabled; then
      if [ "$DRY_RUN" = 1 ]; then
        if [ -e "$TARGET" ]; then
          echo "[dry-run] would remove (disabled): $TARGET"
        else
          echo "[dry-run] disabled: nothing to remove: $TARGET"
        fi
        exit 0
      fi
      need_root_for_default_target
      remove_disabled_target
      exit 0
    fi
    if [ "$DRY_RUN" = 1 ]; then
      if [ ! -e "$TARGET" ]; then
        echo "[dry-run] would create: $TARGET"
      elif cmp -s "$SRC" "$TARGET"; then
        echo "[dry-run] unchanged: $TARGET"
      else
        echo "[dry-run] conflict (would not overwrite): $TARGET" >&2
        exit 1
      fi
      exit 0
    fi
    need_root_for_default_target
    warn_crontab_dual_write
    if [ -e "$TARGET" ]; then
      if cmp -s "$SRC" "$TARGET"; then
        exit 0
      fi
      echo "冲突：$TARGET 已存在且与仓库源不同；ensure 不覆盖。先审计 diff，再用 --enable 显式接管，或 --disable 后重跑。" >&2
      exit 1
    fi
    rc=0
    atomic_install_target || rc=$?
    case "$rc" in
      0|1) ;;
      *) exit "$rc" ;;
    esac
    verify_target_matches
    if [ ! -e "$LOG" ]; then
      mkdir -p "$(dirname "$LOG")"
      : >"$LOG"
    fi
    echo "已确保（新建）：$TARGET"
    command_line
    echo "日志：$LOG"
    ;;
  enable)
    if escape_disabled; then
      if [ "$DRY_RUN" = 1 ]; then
        if [ -e "$TARGET" ]; then
          echo "[dry-run] would remove (disabled): $TARGET"
        else
          echo "[dry-run] disabled: nothing to remove: $TARGET"
        fi
        exit 0
      fi
      need_root_for_default_target
      remove_disabled_target
      exit 0
    fi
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
    warn_crontab_dual_write
    rc=0
    atomic_install_target || rc=$?
    case "$rc" in
      0) state="已安装（幂等覆盖，不会重复）" ;;
      1) state="已安装（无变化，幂等）" ;;
      *) exit "$rc" ;;
    esac
    verify_target_matches
    if [ ! -e "$LOG" ]; then
      mkdir -p "$(dirname "$LOG")"
      : >"$LOG"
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
    echo "installed: $TARGET (与仓库源一致)"
    command_line
    require_crontab_clean_for_check
    if [ "$DB_CHECK" = 1 ]; then
      echo "== dash db read =="
      command -v "$DOCKER" >/dev/null 2>&1 || {
        echo "找不到 docker 命令: $DOCKER（或加 --no-db-check）" >&2
        exit 1
      }
      running=$("$DOCKER" inspect -f '{{.State.Running}}' "$DASH_CONTAINER" 2>/dev/null || true)
      if [ "$running" != true ]; then
        echo "dash 容器未运行: $DASH_CONTAINER（或加 --no-db-check）" >&2
        exit 1
      fi
      "$DOCKER" exec "$DASH_CONTAINER" "$DASH_BRIDGE" db health -db "$DASH_DB" -json
      echo "dash db read: ok ($DASH_CONTAINER:$DASH_DB)"
      echo "== supply freshness (max age $SUPPLY_MAX_AGE) =="
      "$DOCKER" exec "$DASH_CONTAINER" "$DASH_BRIDGE" db supply -db "$DASH_DB" -max-age "$SUPPLY_MAX_AGE"
    fi
    ;;
  status)
    echo "== escape =="
    if escape_disabled; then
      echo "disabled: $ENV_DISABLED=$(printf '%s' "${!ENV_DISABLED:-}")"
    else
      echo "enabled（逃生开关 $ENV_DISABLED 未命中）"
    fi
    echo "== cron =="
    if [ -f "$TARGET" ]; then
      if cmp -s "$SRC" "$TARGET"; then
        echo "installed: $TARGET (与仓库源一致)"
      else
        echo "drift: $TARGET 与仓库源不一致（重跑 --enable 覆盖）"
      fi
      command_line
    else
      echo "not installed: $TARGET"
    fi
    echo "== crontab =="
    report_crontab_status
    echo "== log =="
    if [ -f "$LOG" ]; then
      ls -l "$LOG"
      tail -n 3 "$LOG" || true
    else
      echo "(无日志：$LOG)"
    fi
    ;;
esac
