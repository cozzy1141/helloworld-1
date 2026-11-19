#!/usr/bin/env bash
# 在 ECS 上组装 bridge 运行时分发包（bridge 二进制 + pi 运行时）。
set -euo pipefail
KEY=$HOME/.ssh/ecs_control_ed25519
ECS=root@8.219.203.228
SSH="ssh -i $KEY -o StrictHostKeyChecking=no -o ConnectTimeout=10"

echo "[1/4] 准备目录并推送 bridge 二进制"
$SSH $ECS 'mkdir -p /opt/bundle/stage/pi/bin && rm -rf /opt/bundle/stage/pi/pkg'
$SSH $ECS 'cat > /opt/bundle/stage/bridge && chmod 755 /opt/bundle/stage/bridge' < "$HOME/.local/bin/bridge"

echo "[2/4] 从运行中的容器抠出 pi 运行时"
$SSH $ECS 'set -e
  rm -rf /tmp/pipkg && mkdir -p /tmp/pipkg
  docker cp bridge-runner:/usr/local/lib/node_modules/@earendil-works/pi-coding-agent /tmp/pipkg/pkg
  rm -rf /tmp/pipkg/pkg/docs /tmp/pipkg/pkg/examples /tmp/pipkg/pkg/schemas /tmp/pipkg/pkg/CHANGELOG.md
  rm -rf /opt/bundle/stage/pi/pkg && mv /tmp/pipkg/pkg /opt/bundle/stage/pi/pkg
  cat > /opt/bundle/stage/pi/bin/pi <<EOF
#!/bin/sh
exec node /tmp/rt/pi/pkg/dist/bundle/cli.js "\$@"
EOF
  chmod 755 /opt/bundle/stage/pi/bin/pi
  du -sh /opt/bundle/stage/pi/pkg'

echo "[3/4] 打包"
$SSH $ECS 'cd /opt/bundle/stage && tar czf /opt/bundle/bridge-bundle.tar.gz bridge pi && chmod 644 /opt/bundle/bridge-bundle.tar.gz && ls -lh /opt/bundle/bridge-bundle.tar.gz'

echo "[4/4] 建受限账号（只能 cat 这一个文件）"
$SSH $ECS 'set -e
  id bundle >/dev/null 2>&1 || useradd -r -m -d /home/bundle -s /usr/sbin/nologin bundle
  install -d -m 700 -o bundle -g bundle /home/bundle/.ssh
  if [ ! -f /opt/bundle/bundle_key ]; then ssh-keygen -t ed25519 -N "" -C bridge-bundle -f /opt/bundle/bundle_key >/dev/null; fi
  chmod 600 /opt/bundle/bundle_key
  printf "command=\"cat /opt/bundle/bridge-bundle.tar.gz\",no-port-forwarding,no-pty,no-agent-forwarding,no-X11-forwarding,no-user-rc %s\n" "$(cat /opt/bundle/bundle_key.pub)" > /home/bundle/.ssh/authorized_keys
  chown bundle:bundle /home/bundle/.ssh/authorized_keys
  chmod 600 /home/bundle/.ssh/authorized_keys
  echo "key ready"; cat /opt/bundle/bundle_key'
