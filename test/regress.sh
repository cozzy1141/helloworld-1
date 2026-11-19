#!/usr/bin/env bash
# 端到端回归：不需要 Docker，不需要网络，单机自洽。
# 用法: bash test/regress.sh [bridge 二进制路径]
set -uo pipefail

BIN_ARG=${1:-./bridge}
[ -x "$BIN_ARG" ] || { echo "找不到可执行文件: $BIN_ARG"; exit 1; }
# 后续会 cd 到工作目录，必须先转成绝对路径
BIN=$(cd "$(dirname "$BIN_ARG")" && pwd)/$(basename "$BIN_ARG")

WORK=$(mktemp -d)
SRV_ROOT="$WORK/srv"
LOCAL="$WORK/local"
PORT=${PORT:-17860}
TOKEN="regress-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export BRIDGE_TOKEN="$TOKEN"

cleanup() {
  [ -n "${SRV_PID:-}" ] && kill "$SRV_PID" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$SRV_ROOT" "$LOCAL"
cat > "$WORK/backends.json" <<EOF
{
  "backends": [{"name":"local-http","url":"http://127.0.0.1:$PORT","token_env":"BRIDGE_TOKEN",
                "priority":100,"session":true,"exec":true,"max_concurrent":4}],
  "path_map": {"$LOCAL": "$SRV_ROOT/work"},
  "auto_push": true,
  "fallback_local": false,
  "health_ttl_s": 3
}
EOF
export BRIDGE_CONFIG="$WORK/backends.json"
export BRIDGE_LOG="$WORK/shim.log"

"$BIN" serve -listen "127.0.0.1:$PORT" -name regress -roots "$SRV_ROOT" \
  -max-jobs 4 -timeout 30s -max-output 1048576 > "$WORK/serve.log" 2>&1 &
SRV_PID=$!
for _ in $(seq 1 30); do
  curl -fsS "http://127.0.0.1:$PORT/v1/health" >/dev/null 2>&1 && break
  sleep 0.2
done

PASS=0; FAIL=0
ck() { # 名称 实际 期望
  if [ "$2" = "$3" ]; then echo "  ok   $1"; PASS=$((PASS+1));
  else echo "  FAIL $1  期望[$3] 实际[$2]"; FAIL=$((FAIL+1)); fi
}
ckin() { # 名称 实际 子串
  case "$2" in *"$3"*) echo "  ok   $1"; PASS=$((PASS+1));;
  *) echo "  FAIL $1  期望包含[$3] 实际[$2]"; FAIL=$((FAIL+1));; esac
}

echo "[1] 健康检查"
ckin "health ok" "$(curl -s "http://127.0.0.1:$PORT/v1/health")" '"ok":true'

echo "[2] exec 基础 / 流分离 / 退出码"
ck "echo" "$("$BIN" exec -cwd "$SRV_ROOT" -- echo hello 2>&1)" "hello"
ck "stdout" "$("$BIN" exec -cwd "$SRV_ROOT" -- sh -c 'echo O; echo E 1>&2' 2>/dev/null)" "O"
ck "stderr" "$("$BIN" exec -cwd "$SRV_ROOT" -- sh -c 'echo O; echo E 1>&2' 2>&1 1>/dev/null)" "E"
"$BIN" exec -cwd "$SRV_ROOT" -- sh -c 'exit 42' >/dev/null 2>&1; ck "exit=42" "$?" "42"

echo "[3] 超时与输出上限"
"$BIN" exec -cwd "$SRV_ROOT" -timeout 2 -- sleep 30 >/dev/null 2>&1; ck "timeout=124" "$?" "124"
N=$("$BIN" exec -cwd "$SRV_ROOT" -timeout 20 -- sh -c 'head -c 3000000 /dev/zero | tr "\0" a' 2>/dev/null | wc -c)
[ "$N" -le 1100000 ] && { echo "  ok   截断 $N"; PASS=$((PASS+1)); } || { echo "  FAIL 未截断 $N"; FAIL=$((FAIL+1)); }

echo "[4] 安全边界"
ckin "越权 cwd" "$("$BIN" exec -cwd /etc -- ls 2>&1)" "outside allowed roots"
ck "未签名 401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/exec" -d '{}')" "401"
ck "错误签名 401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/exec" \
    -H "X-Bridge-Ts: $(date +%s)" -H "X-Bridge-Sig: deadbeef" -d '{}')" "401"

echo "[5] 会话双工与路径映射"
echo HELLO > "$LOCAL/f.txt"; mkdir -p "$LOCAL/sub"; echo SUB > "$LOCAL/sub/g.txt"
OUT=$(cd "$LOCAL" && printf 'duplex\n' | BRIDGE_REMOTE_BIN=/bin/cat BRIDGE_FALLBACK=0 "$BIN" shim 2>/dev/null)
ck "回显" "$OUT" "duplex"
ck "自动推送" "$(cat "$SRV_ROOT/work/f.txt" 2>/dev/null)" "HELLO"
( cd "$LOCAL" && printf '' | BRIDGE_REMOTE_BIN=/bin/sh BRIDGE_FALLBACK=0 "$BIN" shim -- -c 'exit 7' >/dev/null 2>&1 )
ck "会话退出码" "$?" "7"

echo "[6] 文件同步"
echo MOD > "$SRV_ROOT/work/f.txt"
"$BIN" sync pull "$WORK/pulled" -from "$SRV_ROOT/work" >/dev/null 2>&1
ck "pull 内容" "$(cat "$WORK/pulled/f.txt" 2>/dev/null)" "MOD"
ck "pull 子目录" "$(cat "$WORK/pulled/sub/g.txt" 2>/dev/null)" "SUB"
mkdir -p "$LOCAL/node_modules"; echo junk > "$LOCAL/node_modules/x.js"
"$BIN" sync push "$LOCAL" -to "$SRV_ROOT/pushed" >/dev/null 2>&1
[ -d "$SRV_ROOT/pushed/node_modules" ] && { echo "  FAIL node_modules 被传"; FAIL=$((FAIL+1)); } \
  || { echo "  ok   跳过 node_modules"; PASS=$((PASS+1)); }

echo "[7] tar 穿越防护"
python3 - "$WORK/evil.tar.gz" <<'PY'
import sys, tarfile, io
buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode='w:gz') as t:
    d = b'pwned'; ti = tarfile.TarInfo('../escape.txt'); ti.size = len(d)
    t.addfile(ti, io.BytesIO(d))
open(sys.argv[1], 'wb').write(buf.getvalue())
PY
TS=$(date +%s)
SIG=$(python3 -c "
import hmac,hashlib
print(hmac.new(b'$TOKEN', b'$TS'+b'\nPOST\n/v1/fs/put\n', hashlib.sha256).hexdigest())")
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST \
  "http://127.0.0.1:$PORT/v1/fs/put?dest=$SRV_ROOT/work" \
  -H "X-Bridge-Ts: $TS" -H "X-Bridge-Sig: $SIG" \
  -H "Content-Type: application/gzip" --data-binary @"$WORK/evil.tar.gz")
[ "$CODE" != "200" ] && { echo "  ok   穿越包被拒 ($CODE)"; PASS=$((PASS+1)); } \
  || { echo "  FAIL 穿越包被接受"; FAIL=$((FAIL+1)); }
[ -f "$SRV_ROOT/escape.txt" ] && { echo "  FAIL 文件逃逸"; FAIL=$((FAIL+1)); } \
  || { echo "  ok   未逃逸"; PASS=$((PASS+1)); }

echo "[8] 后端不可用时降级"
kill "$SRV_PID" 2>/dev/null; wait "$SRV_PID" 2>/dev/null; SRV_PID=""
sleep 0.3
echo LOCAL_FALLBACK | BRIDGE_REMOTE_BIN=/bin/cat BRIDGE_FALLBACK=1 \
  BRIDGE_LOCAL_BIN=/bin/cat "$BIN" shim >/dev/null 2>&1
ck "无后端时本地兜底" "$?" "0"

echo "[9] 托管平台约定：PORT 环境变量"
# 端口要现取：固定 +1 可能撞上本机别的容器/残留进程。
PORT2=$(python3 -c 'import socket;s=socket.socket();s.bind(("",0));print(s.getsockname()[1]);s.close()')
PORT=$PORT2 "$BIN" serve -name portenv -roots "$SRV_ROOT" -max-jobs 2 -timeout 20s \
  > "$WORK/serve2.log" 2>&1 &
P2_PID=$!
for _ in $(seq 1 30); do
  curl -fsS "http://127.0.0.1:$PORT2/v1/health" >/dev/null 2>&1 && break
  sleep 0.2
done
ckin "PORT 生效" "$(curl -s "http://127.0.0.1:$PORT2/v1/health")" '"ok":true'
ck "PORT 生效(绑 0.0.0.0)" "$(curl -s "http://127.0.0.1:$PORT2/v1/health" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["name"])' 2>/dev/null)" "portenv"
kill "$P2_PID" 2>/dev/null; wait "$P2_PID" 2>/dev/null

echo "[10] 探测失败后台唤醒（不阻塞请求）"
MARK="$WORK/woke.txt"; rm -f "$MARK"
cat > "$WORK/dead.json" <<EOF
{"backends":[{"name":"dead","url":"http://127.0.0.1:9","token_env":"BRIDGE_TOKEN","priority":100,
  "session":true,"exec":true,"max_concurrent":2,"wake_cmd":"echo woke > $MARK"}],
 "fallback_local":false,"health_ttl_s":1}
EOF
START=$(date +%s%N)
BRIDGE_CONFIG="$WORK/dead.json" "$BIN" exec -cwd "$SRV_ROOT" -- true >/dev/null 2>&1
COST=$(( ($(date +%s%N) - START) / 1000000 ))
for _ in $(seq 1 25); do [ -f "$MARK" ] && break; sleep 0.2; done
ck "wake_cmd 被触发" "$(cat "$MARK" 2>/dev/null)" "woke"
[ "$COST" -lt 5000 ] && { echo "  ok   请求未被唤醒阻塞 (${COST}ms)"; PASS=$((PASS+1)); } \
  || { echo "  FAIL 请求被阻塞 ${COST}ms"; FAIL=$((FAIL+1)); }

echo "[11] 长静默会话保活（WS ping）"
"$BIN" serve -listen "127.0.0.1:$PORT" -name regress2 -roots "$SRV_ROOT" -max-jobs 4 \
  -timeout 30s -max-output 1048576 > "$WORK/serve3.log" 2>&1 &
SRV_PID=$!
for _ in $(seq 1 30); do
  curl -fsS "http://127.0.0.1:$PORT/v1/health" >/dev/null 2>&1 && break
  sleep 0.2
done
# 边缘代理会掐静默 WS：这里用 1s 间隔打满 4s 静默，验证 ping 不破坏数据流。
OUT=$(cd "$LOCAL" && printf 'ping-ok\n' \
  | BRIDGE_WS_PING=1 BRIDGE_REMOTE_BIN=/bin/sh BRIDGE_FALLBACK=0 "$BIN" shim -- -c 'sleep 4; cat' 2>/dev/null)
ck "静默 4s 后仍可用" "$OUT" "ping-ok"
kill "$SRV_PID" 2>/dev/null; wait "$SRV_PID" 2>/dev/null; SRV_PID=""

echo
echo "===== 通过 $PASS / 失败 $FAIL ====="
[ "$FAIL" -eq 0 ]
