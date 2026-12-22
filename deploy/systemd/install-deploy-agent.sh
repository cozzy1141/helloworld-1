#!/usr/bin/env bash
# Idempotent installer for the bridge deploy-agent host systemd *user* unit.
#
# Contract:
#   - target already installed with exact rendered content => silent rc 0
#     ("silent if installed");
#   - target missing => atomically write unit (+ 0600 deploy-agent.env from the
#     checked-in example when absent), optionally daemon-reload/enable/start
#     ("install if missing");
#   - target exists but differs (broken/outdated managed unit or a foreign
#     file) => error rc 3 and NEVER overwrite ("error without overwrite").
#
# Usage:
#   bash deploy/systemd/install-deploy-agent.sh                 # install (idempotent)
#   bash deploy/systemd/install-deploy-agent.sh --install
#   bash deploy/systemd/install-deploy-agent.sh --status        # 0 installed / 1 missing / 3 conflict
#   bash deploy/systemd/install-deploy-agent.sh --check         # read-only verify
#   bash deploy/systemd/install-deploy-agent.sh --dry-run       # validate, print plan, no writes
#   bash deploy/systemd/install-deploy-agent.sh --uninstall     # remove managed unit (keeps env)
#     [--purge-env] [--repo-dir DIR] [--unit-dir DIR] [--env-dir DIR]
#     [--no-systemctl]
#
# This script is delivered for deployment by the main session/keeper. It is NOT
# run against the control plane by the authoring lane. Production defaults stay
# OFF: PIPELINE_ENABLED=0 and BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=0 in the unit; the
# operator override file can enable auto-claim only after review.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPO_DIR=$(cd "$HERE/../.." && pwd)
UNIT_SRC="$HERE/bridge-deploy-agent.service"
ENV_EXAMPLE="$HERE/deploy-agent.env.example"
UNIT_NAME=bridge-deploy-agent.service
HOME_DIR=${HOME:-/root}
UNIT_DIR=""
ENV_DIR=""
ACTION=""
DRY_RUN=0
USE_SYSTEMCTL=1
PURGE_ENV=0
MANAGED_MARKER="# Managed by deploy/systemd/install-deploy-agent.sh"

usage() {
  sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --install) ACTION=install ;;
    --status) ACTION=status ;;
    --check) ACTION=check ;;
    --uninstall|--disable) ACTION=uninstall ;;
    --dry-run|--self-check) DRY_RUN=1 ;;
    --purge-env) PURGE_ENV=1 ;;
    --no-systemctl) USE_SYSTEMCTL=0 ;;
    --repo-dir) REPO_DIR=${2:?--repo-dir 需要目录}; shift ;;
    --repo-dir=*) REPO_DIR=${1#*=} ;;
    --unit-dir) UNIT_DIR=${2:?--unit-dir 需要目录}; shift ;;
    --unit-dir=*) UNIT_DIR=${1#*=} ;;
    --env-dir) ENV_DIR=${2:?--env-dir 需要目录}; shift ;;
    --env-dir=*) ENV_DIR=${1#*=} ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

ACTION=${ACTION:-install}
if [ "$DRY_RUN" = 1 ] && [ -z "${ACTION_EXPLICIT:-}" ]; then
  ACTION=install
fi
UNIT_DIR=${UNIT_DIR:-$HOME_DIR/.config/systemd/user}
ENV_DIR=${ENV_DIR:-$HOME_DIR/.config/bridge}
TARGET="$UNIT_DIR/$UNIT_NAME"
ENV_TARGET="$ENV_DIR/deploy-agent.env"

if [ ! -r "$UNIT_SRC" ]; then
  echo "ERROR: 缺少 unit 源文件: $UNIT_SRC" >&2
  exit 1
fi
if [ "$ACTION" = install ] && [ ! -f "$REPO_DIR/deploy/deploy_agent.py" ]; then
  echo "ERROR: repo 目录不存在 deploy/deploy_agent.py: $REPO_DIR" >&2
  exit 1
fi
# Keep %h for the standard checkout and absolute path otherwise, so the real
# ExecStart always points at an existing deploy_agent.py in this repo.
render_unit() {
  python3 - "$UNIT_SRC" "$REPO_DIR" "$HOME_DIR" "$MANAGED_MARKER" <<'PY'
import sys
from pathlib import Path

src, repo, home, marker = sys.argv[1:5]
text = Path(src).read_text(encoding="utf-8")
home_bridge = str(Path(home) / "bridge")
if str(Path(repo).resolve()) == str(Path(home_bridge).resolve()):
    replaced = text
else:
    replaced = text.replace("%h/bridge", str(Path(repo).resolve()))
sys.stdout.write(marker + "\n" + replaced)
PY
}

DESIRED=$(render_unit)

ensure_env_possible() {
  [ -r "$ENV_EXAMPLE" ] || { echo "ERROR: 缺少 env 示例: $ENV_EXAMPLE" >&2; return 1; }
  return 0
}

file_mode() {
  stat -c '%a' "$1" 2>/dev/null || echo unknown
}

env_ok() {
  [ -f "$ENV_TARGET" ] || return 1
  case "$(file_mode "$ENV_TARGET")" in
    600|400) return 0 ;;
    *) return 1 ;;
  esac
}

status_report() {
  if [ ! -e "$TARGET" ]; then
    echo "missing: $TARGET"
    return 1
  fi
  if [ ! -f "$TARGET" ]; then
    echo "conflict: $TARGET 不是普通文件"
    return 3
  fi
  if [ "$(cat "$TARGET")" != "$DESIRED" ]; then
    echo "conflict: $TARGET 内容与渲染后的 unit 不一致（拒绝覆盖）"
    return 3
  fi
  if [ ! -f "$ENV_TARGET" ]; then
    echo "missing-env: $ENV_TARGET"
    return 1
  fi
  if ! env_ok; then
    echo "conflict: $ENV_TARGET 权限必须是 0600/0400（当前 $(file_mode "$ENV_TARGET")）"
    return 3
  fi
  echo "installed: $TARGET env=$ENV_TARGET"
  return 0
}

maybe_systemctl() {
  local sub=$1
  shift
  if [ "$USE_SYSTEMCTL" != 1 ] || [ "$DRY_RUN" = 1 ]; then
    return 0
  fi
  command -v systemctl >/dev/null 2>&1 || return 0
  if ! systemctl --user show-environment >/dev/null 2>&1; then
    return 0
  fi
  systemctl --user "$sub" "$@"
}

if [ "$ACTION" = status ]; then
  rc=0
  status_report || rc=$?
  exit "$rc"
fi

if [ "$ACTION" = check ]; then
  rc=0
  status_report || rc=$?
  if [ "$rc" = 0 ] && [ "$USE_SYSTEMCTL" = 1 ] && command -v systemctl >/dev/null 2>&1 \
      && systemctl --user show-environment >/dev/null 2>&1; then
    if ! systemctl --user is-enabled "$UNIT_NAME" >/dev/null 2>&1; then
      echo "not-enabled: $UNIT_NAME"
      rc=1
    fi
  fi
  exit "$rc"
fi

if [ "$ACTION" = uninstall ]; then
  if [ ! -e "$TARGET" ]; then
    exit 0
  fi
  if [ ! -f "$TARGET" ] || [ "$(cat "$TARGET")" != "$DESIRED" ]; then
    echo "ERROR: $TARGET 不是本安装器管理的匹配 unit，拒绝删除" >&2
    exit 3
  fi
  if [ "$DRY_RUN" = 1 ]; then
    echo "[dry-run] would remove $TARGET"
    if [ "$PURGE_ENV" = 1 ]; then
      echo "[dry-run] would remove $ENV_TARGET"
    fi
    exit 0
  fi
  maybe_systemctl disable --now "$UNIT_NAME" || true
  rm -f "$TARGET"
  maybe_systemctl daemon-reload || true
  if [ "$PURGE_ENV" = 1 ]; then
    rm -f "$ENV_TARGET"
  fi
  exit 0
fi

if [ "$ACTION" != install ]; then
  echo "未知动作: $ACTION" >&2
  exit 2
fi

# Install: classify existing state before touching anything.
if [ -e "$TARGET" ]; then
  if [ ! -f "$TARGET" ] || [ "$(cat "$TARGET")" != "$DESIRED" ]; then
    echo "ERROR: $TARGET 已存在但与渲染后的 unit 不一致（broken/conflicting），拒绝覆盖" >&2
    exit 3
  fi
fi
if [ -e "$ENV_TARGET" ]; then
  if [ ! -f "$ENV_TARGET" ] || ! env_ok; then
    echo "ERROR: $ENV_TARGET 已存在但不是 0600/0400 普通文件，拒绝覆盖" >&2
    exit 3
  fi
else
  ensure_env_possible
fi

if [ -e "$TARGET" ] && [ -f "$ENV_TARGET" ] && env_ok && [ "$(cat "$TARGET")" = "$DESIRED" ]; then
  # Already installed: ensure systemd is enabled/started when available, stay silent.
  maybe_systemctl daemon-reload || true
  maybe_systemctl enable "$UNIT_NAME" >/dev/null 2>&1 || true
  maybe_systemctl is-active --quiet "$UNIT_NAME" || maybe_systemctl start "$UNIT_NAME" >/dev/null 2>&1 || true
  exit 0
fi

if [ "$DRY_RUN" = 1 ]; then
  if [ ! -e "$TARGET" ]; then
    echo "[dry-run] would install $TARGET"
  fi
  if [ ! -e "$ENV_TARGET" ]; then
    echo "[dry-run] would create 0600 $ENV_TARGET from example"
  fi
  echo "[dry-run] would daemon-reload/enable/start $UNIT_NAME"
  exit 0
fi

mkdir -p "$UNIT_DIR" "$ENV_DIR"
if [ ! -e "$TARGET" ]; then
  tmp=$(mktemp "$UNIT_DIR/.$UNIT_NAME.XXXXXX")
  printf '%s\n' "$DESIRED" > "$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$TARGET"
fi
if [ ! -e "$ENV_TARGET" ]; then
  tmp=$(mktemp "$ENV_DIR/.deploy-agent.env.XXXXXX")
  (umask 077; cat "$ENV_EXAMPLE" > "$tmp")
  chmod 0600 "$tmp"
  mv -f "$tmp" "$ENV_TARGET"
fi
maybe_systemctl daemon-reload || true
maybe_systemctl enable "$UNIT_NAME" >/dev/null 2>&1 || true
maybe_systemctl start "$UNIT_NAME" >/dev/null 2>&1 || true
exit 0
