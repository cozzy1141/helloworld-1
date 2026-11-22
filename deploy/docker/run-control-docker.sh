#!/usr/bin/env bash
# 控制端两个 bridge 组件容器化（host 网络，沿用原端口，外部零改动）
# 组件：合并后的 relay（18880+18881 / 19001+19002，单进程多 group）/ dash(8765)
# 面板可停用某个 relay group；控制文件在 ~/.local/state/bridge/relay-control.json。
set -euo pipefail
IMG=${IMG:-bridge-control:2.1.0-relay-groups}
# 首次或升级时先构建镜像（relay target 同时包含 dash 要用的同一个二进制）：
#   sudo docker build -f deploy/docker/Dockerfile --target relay \
#     --build-arg VERSION="$(./bridge version)" -t "$IMG" .
SUDO="sudo"
# 预先认证（交互式；运行时按需提供 sudo 凭据）
sudo -v

log(){ echo "[$(date '+%F %T')] $*"; }

# ---------- 停止旧拉起源 ----------
log "=== 1. 停止旧的 systemd / user-systemd / cron 拉起源 ==="
# 主 relay: systemd
$SUDO systemctl stop bridge-relay 2>/dev/null || true
$SUDO systemctl disable bridge-relay 2>/dev/null || true
log "  bridge-relay (systemd) stopped+disabled"
# dash: user systemd
systemctl --user stop bridge-dash 2>/dev/null || true
systemctl --user disable bridge-dash 2>/dev/null || true
pkill -f '[b]ridge dash -listen 127.0.0.1:8765' 2>/dev/null || true
log "  bridge-dash (user systemd) stopped+disabled"
# colab relay: 由 colab-lab keepalive.sh 每分拉起 -> 加守护开关跳过
mkdir -p /home/collin/.local/state/bridge
echo "containerized" > /home/collin/.local/state/bridge/colab-relay.containerized
pkill -f '[b]ridge executor relay -name colab' 2>/dev/null || true
log "  colab executor relay stopped + containerized flag set"

# 等端口释放
sleep 3
log "=== 2. 端口检查（应全部空闲）==="
for p in 18880 19001 8765 18881 19002; do
  if ss -tln 2>/dev/null | grep -q ":$p "; then log "  WARN port $p still in use"; else log "  port $p free"; fi
done

# ---------- 清理旧容器 ----------
for c in bridge-relay bridge-dash bridge-colab-relay; do
  $SUDO docker rm -f "$c" 2>/dev/null || true
done

# ---------- 1. 主 relay（单进程、多 group） ----------
# 18880(agent) 和 18881(colab) 由同一个进程托管：各自的 register 端口、
# token 文件与后端端口不变，但不再需要两个容器/两套 supervisor。
# 面板通过 ~/.local/state/bridge/relay-control.json 启停 group。
log "=== 3. 启动合并后的 relay 容器 (18880+18881 / 19001+19002) ==="
[ -f /home/collin/.config/bridge/executors/agent.json ] || {
  log "  ERROR: 缺少 /home/collin/.config/bridge/executors/agent.json"
  log "  合并模式要求主 relay 也走策略目录；先按 docs/relay-groups.md 建好 agent 策略"
  exit 2
}
$SUDO docker run -d --name bridge-relay \
  --restart unless-stopped --init --network host \
  --user 1000:1000 -e HOME=/home/bridge \
  -e RELAY_HEALTH_PORTS=18880,18881 \
  -v /home/collin/.config/bridge:/home/bridge/.config/bridge:ro \
  -v /home/collin/.local/state/bridge:/home/bridge/.local/state/bridge:rw \
  --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --pids-limit 256 --stop-timeout 15 \
  --health-cmd '/usr/local/bin/healthcheck' --health-interval 15s \
  --health-timeout 3s --health-retries 3 --health-start-period 5s \
  --entrypoint /usr/local/bin/bridge "$IMG" \
  executor relay -all \
    -dir /home/bridge/.config/bridge/executors \
    -control /home/bridge/.local/state/bridge/relay-control.json \
    -status /home/bridge/.local/state/bridge/relay-status.json
log "  bridge-relay started（agent + colab 两个 group）"

# ---------- 2. dash ----------
log "=== 4. 启动 dash 容器 (8765) ==="
$SUDO docker run -d --name bridge-dash \
  --restart unless-stopped --init --network host \
  --user 1000:1000 -e HOME=/home/bridge \
  -v /home/collin/.local/state/bridge:/home/bridge/.local/state/bridge \
  --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --pids-limit 256 --stop-timeout 15 \
  --entrypoint /usr/local/bin/bridge "$IMG" \
  dash -listen 127.0.0.1:8765 -interval 5 -history 90 -procs 12 \
    -state /home/bridge/.local/state/bridge/dash-history.jsonl \
    -queue-state= \
    -events-file /home/bridge/.local/state/bridge/sessions.jsonl \
    -relay-control /home/bridge/.local/state/bridge/relay-control.json \
    -relay-status /home/bridge/.local/state/bridge/relay-status.json \
    -trust-proxy-auth
log "  bridge-dash started"

# 旧的 bridge-colab-relay 容器已在上面 rm -f；回滚时按 docs/relay-groups.md
# 重新用 `executor relay -name colab` 拉起即可。这里不再保留第二个 relay。

sleep 8
log "=== 5. 状态汇总 ==="
$SUDO docker ps --filter name=bridge- --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
