#!/bin/sh
# path-mirror 入口：每 60s 跑一次 exec-path-mirror.sh（幂等，已镜像时立即返回）。
# serve 重启后 namespace 重建，下一次循环自动补好。这是 compose 里唯一还留着的轮询。
set -eu

# Host key pinning（替代 StrictHostKeyChecking=accept-new 的 TOFU）：
# 容器内只能看到 baked 的入口脚本与挂载的 ~/.ssh、exec-path-mirror.sh，
# 拿不到 deploy/ssh-known-hosts.sh，因此 pin 逻辑内联在这里（canonical
# 版本见 deploy/ssh-known-hosts.sh，两处语义一致：已 pin 则复用，未 pin
# 则 keyscan 拉取并校验指纹后写入 known_hosts（0600），之后一律
# StrictHostKeyChecking=yes）。~/.ssh 由宿主挂载，known_hosts 早已 pin 住
# 执行端 key，首次运行通常是 no-op。
# 注意：本文件是 bake 进镜像的，改动需重新构建镜像才对运行中容器生效。
KNOWN_HOSTS="${SSH_KNOWN_HOSTS_FILE:-$HOME/.ssh/known_hosts}"
ensure_known_hosts() {
  if [ -f "$KNOWN_HOSTS" ] && ssh-keygen -F 8.219.203.228 -f "$KNOWN_HOSTS" >/dev/null 2>&1; then
    return 0
  fi
  _tmp=$(mktemp) || return 1
  if ! ssh-keyscan -t ed25519,rsa,ecdsa 8.219.203.228 >"$_tmp" 2>/dev/null || [ ! -s "$_tmp" ]; then
    echo "path-mirror: ssh-keyscan 执行端 host key 失败，拒绝连接（fail-closed）" >&2
    rm -f "$_tmp"
    return 1
  fi
  if ! ssh-keygen -lf "$_tmp" >/dev/null 2>&1; then
    echo "path-mirror: 扫描到的 host key 无法解析指纹，拒绝写入" >&2
    rm -f "$_tmp"
    return 1
  fi
  if [ -n "${EXPECTED_HOST_FINGERPRINT:-}" ]; then
    for _fp in $EXPECTED_HOST_FINGERPRINT; do
      if ! ssh-keygen -lf "$_tmp" | grep -q -- "$_fp"; then
        echo "path-mirror: host key 指纹与 EXPECTED_HOST_FINGERPRINT 不匹配，拒绝写入" >&2
        rm -f "$_tmp"
        return 1
      fi
    done
  else
    echo "path-mirror: 首次 pin 执行端 host key（TOFU，未设 EXPECTED_HOST_FINGERPRINT）：$(ssh-keygen -lf "$_tmp" | tr '\n' ';')" >&2
  fi
  mkdir -p "$(dirname "$KNOWN_HOSTS")"
  chmod 700 "$(dirname "$KNOWN_HOSTS")" 2>/dev/null || true
  touch "$KNOWN_HOSTS"
  chmod 600 "$KNOWN_HOSTS"
  cat "$_tmp" >>"$KNOWN_HOSTS"
  rm -f "$_tmp"
}

while true; do
  ensure_known_hosts || true
  ssh -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$KNOWN_HOSTS" -o BatchMode=yes -o ConnectTimeout=8 \
    root@8.219.203.228 'bash -s' < /home/bridge/deploy/exec-path-mirror.sh || true
  sleep 60
done
