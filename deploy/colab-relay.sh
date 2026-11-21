#!/usr/bin/env bash
# 启动/守护 Colab 专用的第二条 bridge relay。
#
#   deploy/colab-relay.sh start     # 后台启动（幂等）
#   deploy/colab-relay.sh stop
#   deploy/colab-relay.sh status
#   deploy/colab-relay.sh token     # 打印 token 文件路径（不打印 token 本身）
#
# 关键约束：
#   * 独立 token（默认 ~/.config/bridge/colab.token，0600，≥24 字符）
#   * 只监听 127.0.0.1:18881；backend colab=127.0.0.1:19002
#   * 绝不重启 :18880 的主 relay，也不碰现有 agent 后端
set -euo pipefail

BRIDGE_BIN="${BRIDGE_BIN:-/usr/local/bin/bridge}"
TOKEN_FILE="${TOKEN_FILE:-$HOME/.config/bridge/colab.token}"
LISTEN="${LISTEN:-127.0.0.1:18881}"
BACKEND="${BACKEND:-colab=127.0.0.1:19002}"
RUN_DIR="${RUN_DIR:-$HOME/.local/state/bridge}"
PIDFILE="$RUN_DIR/colab-relay.pid"
LOG="${LOG:-$RUN_DIR/colab-relay.log}"

mkdir -p "$RUN_DIR"
chmod 700 "$RUN_DIR" 2>/dev/null || true

ensure_token() {
  if [ ! -s "$TOKEN_FILE" ]; then
    mkdir -p "$(dirname "$TOKEN_FILE")"
    umask 077
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$TOKEN_FILE"
    echo "已生成 token：$TOKEN_FILE"
  fi
  chmod 600 "$TOKEN_FILE" 2>/dev/null || true
  local n
  n=$(wc -c < "$TOKEN_FILE")
  if [ "$n" -lt 24 ]; then
    echo "token 太短（$n < 24）：$TOKEN_FILE" >&2
    exit 2
  fi
}

running() {
  [ -s "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

case "${1:-}" in
  start)
    ensure_token
    if running; then
      echo "已运行 pid=$(cat "$PIDFILE")"
      exit 0
    fi
    token=$(cat "$TOKEN_FILE")
    echo "启动 relay $LISTEN backend=$BACKEND"
    BRIDGE_TOKEN="$token" nohup "$BRIDGE_BIN" relay -listen "$LISTEN" \
      -backend "$BACKEND" -token-env BRIDGE_TOKEN >>"$LOG" 2>&1 &
    echo $! > "$PIDFILE"
    sleep 1
    if running; then
      echo "ok pid=$(cat "$PIDFILE") log=$LOG"
    else
      echo "启动失败，最近日志：" >&2
      tail -20 "$LOG" >&2 || true
      exit 1
    fi
    ;;
  stop)
    if running; then
      pid=$(cat "$PIDFILE")
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 30); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.2
      done
      kill -9 "$pid" 2>/dev/null || true
      echo "已停止 pid=$pid"
    else
      echo "未运行"
    fi
    rm -f "$PIDFILE"
    ;;
  status)
    if running; then
      echo "running pid=$(cat "$PIDFILE") listen=$LISTEN backend=$BACKEND"
      curl -fsS -m 3 "http://$LISTEN/v1/agents" 2>/dev/null || true
      echo
    else
      echo "stopped"
      exit 1
    fi
    ;;
  token)
    echo "$TOKEN_FILE"
    ;;
  *)
    echo "用法: $0 {start|stop|status|token}" >&2
    exit 2
    ;;
esac
