#!/usr/bin/env bash
# 在小服务器上执行：唤醒 ECS -> 传包 -> 远端部署 -> 回传结果
set -uo pipefail
SRC=/home/collin/bridge-deploy
LOG=/home/collin/bridge-deploy/deploy.log
exec > "$LOG" 2>&1
echo "=== deploy start $(date) ==="

source /home/collin/.config/ecs/env
export PYTHONPATH=/home/collin/.local/ecs-sdk
KEY=/home/collin/.ssh/ecs_control_ed25519
SSH="ssh -i $KEY -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=15 -o ServerAliveInterval=20 root@$ECS_HOST"

# 部署包里的二进制必须来自当前仓库构建，否则会出现"改了代码、线上还是老版本"
# 的假成功（历史上就踩过：包里留着 1.2.0，ECS 一直跑旧画像）。
if [[ ! -x /home/collin/bridge/bridge ]]; then
  echo "!! 先构建：cd /home/collin/bridge && make build VERSION=x.y.z" >&2
  exit 1
fi
install -m 0755 /home/collin/bridge/bridge "$SRC/bridge"
install -m 0755 /home/collin/bridge/deploy/remote-deploy.sh "$SRC/remote-deploy.sh"
echo "[0] 已同步二进制 $(/home/collin/bridge/bridge version) 到 $SRC"

echo "[a] 确保 ECS Running"
python3 /home/collin/.local/bin/ecs-ctl.py ensure-running 2>&1 | tail -2

echo "[b] 等 SSH 就绪"
for i in $(seq 1 40); do
  $SSH true 2>/dev/null && { echo "  ssh ready try=$i"; break; }
  sleep 5
done

echo "[c] 传包到 ECS"
ssh -i $KEY -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
  root@$ECS_HOST "mkdir -p /tmp/bridge-bundle"
scp -i $KEY -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
  "$SRC/bridge" "$SRC/Dockerfile" "$SRC/cert.pem" "$SRC/key.pem" "$SRC/pin.txt" "$SRC/token.txt" \
  root@$ECS_HOST:/tmp/bridge-bundle/

echo "[d] 上传并执行远端部署脚本"
scp -i $KEY -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
  "$SRC/remote-deploy.sh" root@$ECS_HOST:/tmp/remote-deploy.sh
$SSH "bash /tmp/remote-deploy.sh /tmp/bridge-bundle" 2>&1

echo "[e] 完成 $(date)"
