#!/bin/sh
# path-mirror 入口：每 60s 跑一次 exec-path-mirror.sh（幂等，已镜像时立即返回）。
# serve 重启后 namespace 重建，下一次循环自动补好。这是 compose 里唯一还留着的轮询。
set -eu

while true; do
  ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=8 \
    root@8.219.203.228 'bash -s' < /home/bridge/deploy/exec-path-mirror.sh || true
  sleep 60
done
