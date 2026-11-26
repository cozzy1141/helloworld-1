#!/bin/sh
# dash-tasks 入口：auth 从 0600 文件读，有就传 -auth，没有就不传。
set -eu

set -- dash -listen 127.0.0.1:8767 -interval 5 -procs 8 \
  -tasks /home/bridge/.local/state/bridge/tasks.jsonl \
  -exec-queue /home/bridge/.local/state/bridge/exec-queue.json \
  -events-file /home/bridge/.local/state/bridge/sessions.jsonl \
  -relay-control /home/bridge/.local/state/bridge/relay-control.json \
  -relay-status /home/bridge/.local/state/bridge/relay-status.json \
  -config /home/bridge/.config/bridge/backends.json \

auth_file="/home/bridge/.local/state/bridge/dash-tasks.auth"
if [ -s "$auth_file" ]; then
  set -- "$@" -auth "$(cat "$auth_file")"
fi

exec /usr/local/bin/bridge "$@"
