#!/bin/sh
# trunk successor 回测：combination-gate 22 测 + canary 29 测 + CLI 冒烟。
# 位置无关：可在仓内 scripts/trunk/ 下跑，也可在本地包根目录跑（自动找 payload/scripts/trunk）。
# 只读本地文件，不联网、不 SSH、不改仓。任一步失败即非零退出。
set -u
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -f "$HERE/combination_gate.py" ]; then
  DIR="$HERE"
elif [ -f "$HERE/payload/scripts/trunk/combination_gate.py" ]; then
  DIR="$HERE/payload/scripts/trunk"
else
  echo "BACKTEST-FAIL cannot locate scripts/trunk near $HERE" >&2; exit 3
fi
cd "$DIR" || exit 3
PY=${PYTHON:-python3}
fail=0
step() { echo "== $1"; }

step "unit combination_gate (expect 22)"
"$PY" -m unittest test_combination_gate > /tmp/trunk-bt-gate.log 2>&1 || { echo "FAIL test_combination_gate"; fail=1; }
tail -3 /tmp/trunk-bt-gate.log

step "unit canary_probe (expect 29)"
"$PY" -m unittest test_canary_probe > /tmp/trunk-bt-canary.log 2>&1 || { echo "FAIL test_canary_probe"; fail=1; }
tail -3 /tmp/trunk-bt-canary.log

# CLI 冒烟：断言 rc 与关键字段，不只看退出码
smoke() { # name expected_rc needle cmd...
  _name=$1; _rc=$2; _needle=$3; shift 3
  _out=$("$@" 2>&1); _got=$?
  if [ "$_got" -ne "$_rc" ]; then echo "FAIL smoke $_name rc=$_got want=$_rc out=$_out"; fail=1; return; fi
  case "$_out" in *"$_needle"*) echo "ok smoke $_name rc=$_got";; *) echo "FAIL smoke $_name missing '$_needle' out=$_out"; fail=1;; esac
}
step "CLI smoke combination_gate"
smoke gate-green  0 '"action": "SHADOW_FF_SUGGESTED"'    "$PY" combination_gate.py --file examples/green.json
smoke gate-eject  1 '"action": "SHADOW_EJECT"'           "$PY" combination_gate.py --file examples/red-eject.json
smoke gate-bisect 1 '"action": "SHADOW_BISECT_REQUIRED"' "$PY" combination_gate.py --file examples/red-bisect.json

step "CLI smoke canary_probe (disabled template must be UNKNOWN, never PASS)"
# 模板全 disabled：collect 必然 UNKNOWN rc2 / enable_allowed=false（防假 PASS）
smoke canary-disabled 2 '"enable_allowed": false' "$PY" canary_probe.py collect --config canary.config.example.json

if [ "$fail" -ne 0 ]; then echo "TRUNK-SUCCESSOR-BACKTEST-FAIL"; exit 1; fi
echo "TRUNK-SUCCESSOR-BACKTEST-OK"
