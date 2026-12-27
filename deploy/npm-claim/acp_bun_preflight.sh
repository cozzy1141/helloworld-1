#!/bin/sh
# acp_bun_preflight.sh — bind-mount 启动前闸门（npm-claim）。
#
# 宿主 /opt/bridge/acp-bun 缺失/为空时，compose 的 bind-mount 会遮住镜像内
# 副本，a2a-server 因 -acp-command 不可执行崩溃循环。本脚本在
# `docker compose up` / 部署 agent 拉起 a2a-server 之前跑：任一检查失败
# 即非零退出，调用方必须中止启动，不带病上线。
#
# 检查项（自身零改动：不建目录、不写文件）：
#   1. HOST_DIR 存在且 claude-agent-acp 可执行（test -x），缺失/不可
#      执行即 rc!=0 中止；claude 若存在须可执行，缺失记 WARN
#      （生产认领以 --smoke + --pin-file 显式收紧，见 CLAIM.md）；
#   2. 可执行文件对 other 有 r+x（容器 user 1000:1000，宿主属主未必相同）；
#   3. ACP_BUN_SHA256 环境变量给定时校验 claude-agent-acp 的 sha256，
#      不符 rc!=0；--pin-file 显式给定时另按 sha256sum 格式校验两
#      文件，pin 文件缺失同样中止（无 pin = 未走提取校验链）；
#   4. 可选 --tarball <file> --tarball-sha256 <hex>：提取包对 Dockerfile
#      ARG CLAUDE_AGENT_ACP_SHA256 的校验（提取步用，日常 preflight 可省）；
#   5. 可选 --smoke：宿主直接跑 claude --version（glibc 宿主才可跑；
#      失败只在显式 --smoke 时计入退出码）。
#
# pin 文件的产生（提取步，见 CLAIM.md 闸门 1）：tarball 先对 Dockerfile
# ARG pin 校验通过、解包后，在宿主目录生成：
#   (cd /opt/bridge/acp-bun && sha256sum claude-agent-acp claude) \
#     > /opt/bridge/acp-bun.sha256sums
# 之后每次 preflight 以此为准；升级 adapter = 换目录 + 重新生成 pin +
# 重起 a2a-server，三者同批，禁止只换其一。
#
# 用法：
#   acp_bun_preflight.sh [HOST_DIR] [--pin-file FILE] [--smoke]
#                        [--tarball FILE --tarball-sha256 HEX]
#   HOST_DIR 缺省 /opt/bridge/acp-bun。
# 环境变量：ACP_BUN_SHA256（claude-agent-acp 期望 sha256）、
#           ACP_BUN_DIR、ACP_BUN_PIN_FILE（参数优先；pin 仅在显式
#           给定 --pin-file 或 ACP_BUN_PIN_FILE 时校验）。
# 退出码：0 全过；1 检查失败（中止启动）；2 用法错误。
set -u

DIR="${ACP_BUN_DIR:-/opt/bridge/acp-bun}"
PIN_FILE="${ACP_BUN_PIN_FILE:-}"
SMOKE=0
TARBALL=""
TARBALL_SHA256=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:?--dir needs a value}"; shift 2 ;;
    --pin-file) PIN_FILE="${2:?--pin-file needs a value}"; shift 2 ;;
    --tarball) TARBALL="${2:?--tarball needs a value}"; shift 2 ;;
    --tarball-sha256) TARBALL_SHA256="${2:?--tarball-sha256 needs a value}"; shift 2 ;;
    --smoke) SMOKE=1; shift ;;
    --) shift; [ $# -gt 0 ] && { DIR="$1"; shift; } ;;
    -*) echo "ERROR: unknown arg: $1" >&2; exit 2 ;;
    *) DIR="$1"; shift ;;
    -h|--help) sed -n '2,36p' "$0"; exit 0 ;;
  esac
done

fail=0
note_fail() { echo "FAIL: $1" >&2; fail=1; }

echo "preflight dir=$DIR pin_file=${PIN_FILE:-<none>} ACP_BUN_SHA256=${ACP_BUN_SHA256:+<set>}"

if [ ! -d "$DIR" ]; then
  note_fail "host acp-bun dir missing: $DIR (bind-mount would shadow image copy; abort start)"
else
  for bin in claude-agent-acp claude; do
    if [ ! -e "$DIR/$bin" ] && [ "$bin" = "claude" ]; then
      echo "WARN: $DIR/claude missing (production claim must use --smoke/--pin-file)"
    elif [ ! -x "$DIR/$bin" ]; then
      note_fail "missing or not executable: $DIR/$bin"
    else
      # other r+x：容器 user 1000:1000 未必等于宿主属主
      perms=$(stat -c '%a' "$DIR/$bin" 2>/dev/null || echo "")
      case "$perms" in
        *[157]) : ;;  # other 位含 x（1/5/7 结尾近似判断，下行精确复核）
        *) note_fail "other-execute bit missing: $DIR/$bin mode=$perms (need a+rX)" ;;
      esac
      if [ -n "$perms" ]; then
        other=$((perms % 10))
        if [ $((other & 5)) -ne 5 ]; then
          note_fail "other r+x incomplete: $DIR/$bin mode=$perms (need a+rX)"
        fi
      fi
      echo "ok: $DIR/$bin executable mode=${perms:-UNKNOWN}"
    fi
  done
fi

if [ -n "${ACP_BUN_SHA256:-}" ]; then
  if [ -f "$DIR/claude-agent-acp" ] && \
     echo "$ACP_BUN_SHA256  $DIR/claude-agent-acp" | sha256sum -c - >/dev/null 2>&1; then
    echo "ok: claude-agent-acp sha256 matches ACP_BUN_SHA256"
  else
    note_fail "claude-agent-acp sha256 does not match ACP_BUN_SHA256"
  fi
fi

if [ -n "$PIN_FILE" ] && [ ! -f "$PIN_FILE" ]; then
  note_fail "sha256 pin file missing: $PIN_FILE (extraction chain not done; abort start)"
elif [ -n "$PIN_FILE" ] && [ -d "$DIR" ]; then
  if (cd "$DIR" && sha256sum -c "$PIN_FILE"); then
    echo "ok: sha256 pin verified against $PIN_FILE"
  else
    note_fail "sha256 pin mismatch (see sha256sum output above)"
  fi
fi

if [ -n "$TARBALL" ]; then
  if [ -z "$TARBALL_SHA256" ]; then
    echo "ERROR: --tarball requires --tarball-sha256 (Dockerfile ARG CLAUDE_AGENT_ACP_SHA256)" >&2
    exit 2
  fi
  if echo "$TARBALL_SHA256  $TARBALL" | sha256sum -c -; then
    echo "ok: tarball sha256 matches pin"
  else
    note_fail "tarball sha256 mismatch: $TARBALL"
  fi
fi

if [ "$SMOKE" -eq 1 ] && [ -x "$DIR/claude" ]; then
  if out=$("$DIR/claude" --version 2>&1); then
    echo "ok: smoke claude --version: $out"
  else
    note_fail "smoke claude --version failed: $out"
  fi
fi

if [ "$fail" -ne 0 ]; then
  echo "PREFLIGHT FAILED — do not start a2a-server with the bind-mount" >&2
  exit 1
fi
echo "PREFLIGHT OK"
exit 0
