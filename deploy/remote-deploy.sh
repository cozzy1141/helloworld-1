#!/usr/bin/env bash
# 在 ECS 上执行：安装镜像并以 systemd 托管容器。
set -euo pipefail
SRC=${1:-/tmp/bridge-bundle}
TOKEN=$(cat "$SRC/token.txt")
PIN=$(grep -o '[0-9a-f]\{64\}' "$SRC/pin.txt" | head -1)

install -d -m 755 /opt/bridge /opt/bridge/certs /opt/bridge/data
install -m 755 "$SRC/bridge" /opt/bridge/bridge
install -m 644 "$SRC/Dockerfile" /opt/bridge/Dockerfile
install -m 644 "$SRC/cert.pem" /opt/bridge/certs/cert.pem
install -m 600 "$SRC/key.pem"  /opt/bridge/certs/key.pem
# 容器以 uid 10001 运行，证书必须对该 uid 可读，否则 serve 起不来
chown 10001:10001 /opt/bridge/certs/cert.pem /opt/bridge/certs/key.pem
chmod 640 /opt/bridge/certs/cert.pem
chmod 600 /opt/bridge/certs/key.pem

umask 077
printf 'BRIDGE_TOKEN=%s\n' "$TOKEN" > /opt/bridge/env
chmod 600 /opt/bridge/env

echo "[1/4] 构建镜像"
docker build -q -t bridge-runner:1.0.0 -f /opt/bridge/Dockerfile /opt/bridge

echo "[2/4] 写 systemd unit"
cat > /etc/systemd/system/bridge-runner.service <<'UNIT'
[Unit]
Description=Bridge Runner (agent exec backend)
After=docker.service network-online.target
Requires=docker.service

[Service]
Type=simple
Restart=always
RestartSec=5
EnvironmentFile=/opt/bridge/env
ExecStartPre=-/usr/bin/docker rm -f bridge-runner
ExecStart=/usr/bin/docker run --rm --name bridge-runner \
  --memory=3g --memory-swap=3g --cpus=1.8 --pids-limit=512 \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --read-only --tmpfs /tmp:rw,exec,size=512m \
  -v /opt/bridge/data:/work \
  -v /opt/bridge/certs:/certs:ro \
  -e BRIDGE_TOKEN \
  -p 7860:7860 \
  bridge-runner:1.0.0 \
  serve -listen :7860 -name ecs -roots /work,/tmp \
    -tls-cert /certs/cert.pem -tls-key /certs/key.pem \
    -max-jobs 4 -max-sessions 6 -session-idle 45m \
    -timeout 20m -max-output 8388608
ExecStop=/usr/bin/docker stop -t 15 bridge-runner

[Install]
WantedBy=multi-user.target
UNIT

echo "[3/4] 启动"
systemctl daemon-reload
systemctl enable bridge-runner >/dev/null 2>&1
systemctl restart bridge-runner
sleep 6

echo "[4/4] 自检"
systemctl is-active bridge-runner || true
docker ps --filter name=bridge-runner --format '  {{.Status}}'
curl -fsSk https://127.0.0.1:7860/v1/health && echo
echo "PIN=$PIN"
