#!/usr/bin/env bash
# 控制端三个 bridge 组件容器化（host 网络，沿用原端口，外部零改动）
# 组件：主 relay(18880/19001) / dash(8765) / colab relay(18881/19002)
set -euo pipefail
IMG=bridge-control:2.0.0-colab-sched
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

# ---------- 1. 主 relay ----------
log "=== 3. 启动主 relay 容器 (18880/19001) ==="
$SUDO docker run -d --name bridge-relay \
  --restart unless-stopped --init --network host \
  --env-file /etc/bridge/relay.env \
  --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --pids-limit 256 --stop-timeout 15 \
  --health-cmd '/usr/local/bin/healthcheck' --health-interval 15s \
  --health-timeout 3s --health-retries 3 --health-start-period 5s \
  "$IMG"
log "  bridge-relay started"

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
    -trust-proxy-auth
log "  bridge-dash started"

# ---------- 3. colab relay ----------
log "=== 5. 启动 colab relay 容器 (18881/19002) ==="
$SUDO docker run -d --name bridge-colab-relay \
  --restart unless-stopped --init --network host \
  --user 1000:1000 -e HOME=/home/bridge \
  -v /home/collin/.config/bridge:/home/bridge/.config/bridge \
  --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --pids-limit 256 --stop-timeout 15 \
  --entrypoint /usr/local/bin/bridge "$IMG" \
  executor relay -name colab
log "  bridge-colab-relay started"

sleep 8
log "=== 6. 状态汇总 ==="
$SUDO docker ps --filter name=bridge- --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
