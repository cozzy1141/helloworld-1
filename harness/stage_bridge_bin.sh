#!/usr/bin/env bash
# 把指定 bridge 二进制暂存进 colab-lab admin 的 --bridge-bin 位置（默认
# /opt/bridge-bin/bridge，即 docker volume `bridge-bin`），供执行端租约
# bootstrap 从 /dl/bridge/<sha256> 下载。替换后 admin 按 mtime+size 自动
# 刷新 sha/URL（harness/admin_app.py:_refresh_bridge_sha），无需重启容器。
#
# 两种字节来源（都不在控制面构建）：
#   --from-image TAG   从 GHCR 已构建镜像取 /usr/local/bin/bridge（需 docker）
#   --from-file PATH   取现成文件（例如控制面 bridge-control 容器里的
#                      /usr/local/bin/bridge；调用方自证 sha/版本）
#
# 用法：
#   harness/stage_bridge_bin.sh --check
#   harness/stage_bridge_bin.sh --from-image f0f697a
#   harness/stage_bridge_bin.sh --from-file /usr/local/bin/bridge
#   harness/stage_bridge_bin.sh --rollback [--backup PATH]
#
# 安全：输入必须是可执行的 bridge（`version` 输出以 "bridge " 开头）；
# 覆盖前必定备份旧字节并把 backup 路径打印出来；回滚即还原备份。
set -euo pipefail
IMAGE_REPO=${IMAGE_REPO:-ghcr.io/stickland1101/bridge-executor}
VOLUME=${VOLUME:-bridge-bin}
TARGET=${TARGET:-}
BACKUP=${BACKUP:-}
MODE=check
SRC=""
TAG=""

die() { echo "stage_bridge_bin: $*" >&2; exit 1; }

# 控制容器里没有 /opt/bridge-bin；admin 容器同 uid 可通过 /proc/<pid>/root 访问。
resolve_target() {
  if [[ -n "$TARGET" ]]; then return; fi
  if [[ -e /opt/bridge-bin/bridge ]]; then TARGET=/opt/bridge-bin/bridge; return; fi
  local pid
  pid=$(pgrep -f "harness admin" | head -1 || true)
  [[ -n "$pid" ]] || die "找不到 admin 进程，也无法定位 /opt/bridge-bin/bridge（可用 TARGET= 指定）"
  TARGET="/proc/$pid/root/opt/bridge-bin/bridge"
}

check_bin() {
  local f=$1 v
  [[ -f "$f" ]] || die "不存在：$f"
  v=$("$f" version 2>/dev/null || true)
  [[ "$v" == bridge\ * ]] || die "不是可执行的 bridge：$f（version 输出=${v:-空}）"
  echo "  version: $v"
  echo "  sha256:  $(sha256sum "$f" | cut -d' ' -f1)"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) MODE=check ;;
    --from-image) MODE=stage; TAG=$2; shift ;;
    --from-file) MODE=stage; SRC=$2; shift ;;
    --target) TARGET=$2; shift ;;
    --backup) BACKUP=$2; shift ;;
    --rollback) MODE=rollback ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) die "未知参数：$1" ;;
  esac
  shift
done
resolve_target

if [[ "$MODE" == check ]]; then
  echo "target: $TARGET"; check_bin "$TARGET"
  sha=$(sha256sum "$TARGET" | cut -d' ' -f1)
  code=$(curl -s -o /dev/null -w '%{http_code}' "${PUBLIC_URL:-https://colab.uglycat.cc}/dl/bridge/$sha" || true)
  echo "  /dl/bridge/$sha -> HTTP $code"
  exit 0
fi

if [[ "$MODE" == rollback ]]; then
  [[ -n "$BACKUP" && -f "$BACKUP" ]] || die "rollback 需要 --backup <备份文件>"
  check_bin "$BACKUP"
  python3 - "$TARGET" "$BACKUP" <<'PY'
import os,sys
t,b=sys.argv[1],sys.argv[2]; data=open(b,'rb').read()
fd=os.open(t, os.O_WRONLY|os.O_TRUNC)
try:
    off=0
    while off<len(data): off+=os.write(fd,data[off:])
    os.fsync(fd)
finally: os.close(fd)
PY
  echo "rolled back -> $TARGET"; check_bin "$TARGET"; exit 0
fi

# stage
if [[ -n "$TAG" ]]; then
  command -v docker >/dev/null || die "--from-image 需要 docker（或改用 --from-file）"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  SRC="$tmp/bridge"
  docker run --rm --entrypoint cat "$IMAGE_REPO:$TAG" /usr/local/bin/bridge > "$SRC"
  chmod 0755 "$SRC"
fi
check_bin "$SRC"
[[ -n "$BACKUP" ]] || BACKUP="/tmp/bridge-bin.bak-$(sha256sum "$TARGET" 2>/dev/null | cut -c1-12 || echo none)"
cp "$TARGET" "$BACKUP" 2>/dev/null || die "备份旧二进制失败：$TARGET -> $BACKUP"
echo "backup: $BACKUP（$(sha256sum "$BACKUP" | cut -d' ' -f1)）"
python3 - "$TARGET" "$SRC" <<'PY'
import os,sys
t,s=sys.argv[1],sys.argv[2]; data=open(s,'rb').read()
fd=os.open(t, os.O_WRONLY|os.O_TRUNC)
try:
    off=0
    while off<len(data): off+=os.write(fd,data[off:])
    os.fsync(fd)
finally: os.close(fd)
print(f"wrote {len(data)} bytes -> {t}")
PY
echo "staged:"; check_bin "$TARGET"
echo "回滚：$0 --rollback --backup $BACKUP"
