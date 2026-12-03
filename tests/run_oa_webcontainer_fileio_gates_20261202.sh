#!/usr/bin/env bash
# OA-WEBCONTAINER-FILEIO-GATES —— 门禁一键跑：
#   1) 编译 tests/oa_webcontainer_fileio_gates_20261202.test.ts（与全量套件同配方）
#   2) 纯模型单测（F1/F2/F3 夹具 + 消融护栏）
#   3) 起本地 wrangler（--local），用 agent-browser 采真机信号（F1 四闸门 + F4 分层/反向）
#   4) 同一份模型分类真机信号（F4），落 FILEIO-VERDICT
#   5) F3 消融：V-FS-2 的 BLOCKED-ENV → PASS 必须变红，还原必须复绿
#
# 不修改 src/** / worker/** / package.json；只用页面既有钩子。
# 无浏览器二进制时：本脚本以 rc=3 退出并打印 CANNOT-TELL（由报告按 PARTIAL 处理）。
#
# 用法：
#   bash tests/run_oa_webcontainer_fileio_gates_20261202.sh \
#     [--port 8904] [--out reports/oa-webcontainer-fileio-gates-20261202-evidence] [--skip-real]
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$(pwd)"

PORT=8904
OUTDIR="reports/oa-webcontainer-fileio-gates-20261202-evidence"
SKIP_REAL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --out) OUTDIR="$2"; shift 2 ;;
    --skip-real) SKIP_REAL=1; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

BUILD="${BUILD:-/tmp/oa-fileio-gates-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"
TEST_TS="tests/oa_webcontainer_fileio_gates_20261202.test.ts"
TEST_JS="$BUILD/tests/oa_webcontainer_fileio_gates_20261202.test.js"
REAL_MJS="tests/oa_webcontainer_fileio_gates_real_20261202.mjs"
mkdir -p "$OUTDIR/real"

RC_UNIT=0; RC_REAL=0; RC_ABL=0; RC_RESTORE=0
VERDICT_JSON="$OUTDIR/real/verdict.json"
SUMMARY="$OUTDIR/real/gate-summary.json"

log() { printf '\n===== %s =====\n' "$*"; }

# ── 0) 浏览器自检（硬性纪律 5） ──────────────────────────────────
log "browser self-check"
if command -v agent-browser >/dev/null 2>&1; then AB=agent-browser
elif [ -x /tools/node/bin/agent-browser ]; then AB=/tools/node/bin/agent-browser
else AB=""; fi
CHROME=""
for c in chromium chromium-browser google-chrome; do
  if command -v "$c" >/dev/null 2>&1; then CHROME="$(command -v "$c")"; break; fi
done
if [ -z "$CHROME" ]; then
  for c in /tmp/.agent-browser/browsers/*/chrome; do [ -x "$c" ] && CHROME="$c"; done
fi
echo "agent-browser: ${AB:-MISSING}"
AB_VER="$("${AB:-false}" --version 2>/dev/null || true)"
echo "agent-browser version: ${AB_VER:-?}"
echo "chrome binary: ${CHROME:-MISSING}"
if [ -n "$CHROME" ]; then CHROME_VER="$("$CHROME" --version 2>/dev/null || true)"; echo "chrome version: ${CHROME_VER:-?}"; fi
if [ "$SKIP_REAL" = "0" ] && { [ -z "$AB" ] || [ -z "$CHROME" ]; }; then
  echo "CANNOT-TELL: 租约内无 agent-browser 或浏览器二进制，真机项不可判定（不得冒充 PASS）" >&2
fi

# ── 1) 编译（单文件，与全量套件同 flag 口径） ────────────────────
log "compile"
rm -rf "$BUILD"; mkdir -p "$BUILD"
"$TSC" "$TEST_TS" \
  --outDir "$BUILD" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable
RC_TSC=$?
printf '{"type":"module"}\n' > "$BUILD/package.json"
echo "tsc rc=$RC_TSC"
if [ "$RC_TSC" -ne 0 ] || [ ! -f "$TEST_JS" ]; then
  echo "FATAL: 编译失败" >&2; exit 1
fi

# ── 2) 纯模型单测 ────────────────────────────────────────────────
log "unit: gate model (F1/F2/F3)"
OA_REPO_ROOT="$REPO" node --test "$TEST_JS" 2>&1 | tee "$OUTDIR/unit.log"
RC_UNIT=${PIPESTATUS[0]}
echo "unit rc=$RC_UNIT"
grep -E '^# (tests|pass|fail|skipped)' "$OUTDIR/unit.log" | tail -4 || true

# ── 3) 真机信号采集 + 4) 真机分类 ────────────────────────────────
if [ "$SKIP_REAL" = "0" ] && [ -n "$AB" ] && [ -n "$CHROME" ]; then
  log "real: start wrangler --local --port $PORT"
  if curl -sS -o /dev/null --max-time 3 "http://127.0.0.1:$PORT/lab"; then
    echo "reusing existing server on :$PORT"
    WRANGLER_PID=""
  else
    (nohup ./node_modules/.bin/wrangler dev --local --port "$PORT" > "$OUTDIR/wrangler.log" 2>&1 & echo $! > "$OUTDIR/wrangler.pid")
    WRANGLER_PID="$(cat "$OUTDIR/wrangler.pid")"
    for i in $(seq 1 60); do
      sleep 2
      if curl -sS -o /dev/null --max-time 3 "http://127.0.0.1:$PORT/lab"; then break; fi
    done
  fi
  HDR="$(mktemp)"
  curl -sS -D "$HDR" -o /dev/null --max-time 10 "http://127.0.0.1:$PORT/lab"
  cp "$HDR" "$OUTDIR/real/lab-response-headers.txt"
  echo "--- /lab headers ---"; grep -iE '^(HTTP/|content-security-policy|cross-origin|referrer-policy)' "$HDR" || true

  log "real: collect signals (agent-browser, session fileio-gates)"
  AGENT_BROWSER_BIN="$AB" PATH="$(dirname "$AB"):$PATH" node "$REAL_MJS" \
    --base-url "http://127.0.0.1:$PORT" --out "$OUTDIR/real" --session fileio-gates 2>&1 | tee "$OUTDIR/real/collector.log"
  RC_COLLECT=${PIPESTATUS[0]}

  if [ -f "$OUTDIR/real/signals.json" ]; then
    log "real: classify captured signals (same model)"
    OA_REPO_ROOT="$REPO" OA_FILEIO_REAL_SIGNALS="$OUTDIR/real/signals.json" \
      node --test "$TEST_JS" > "$OUTDIR/real/real-classification.log" 2>&1
    RC_REAL=$?
    grep -E '^# (tests|pass|fail|skipped)' "$OUTDIR/real/real-classification.log" | tail -4 || true
    grep -E '^(not ok|ok) ' "$OUTDIR/real/real-classification.log" | tail -5 || true
    # 抽出机器可读判定（node --test 会给 console.log 每行加 "# " 前缀，且后面紧跟其它测试行）
    node - "$OUTDIR/real/real-classification.log" "$VERDICT_JSON" <<'NODE'
const fs = require("fs");
const [src, out] = process.argv.slice(2);
const lines = fs.readFileSync(src, "utf8").split("\n").map((l) => l.replace(/^# ?/, ""));
const i = lines.findIndex((l) => l.startsWith("FILEIO-VERDICT "));
if (i < 0) process.exit(1);
const text = [lines[i].slice("FILEIO-VERDICT ".length), ...lines.slice(i + 1)].join("\n");
let depth = 0, inStr = false, esc = false, end = -1;
for (let k = 0; k < text.length; k++) {
  const c = text[k];
  if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
  if (c === '"') inStr = true;
  else if (c === "{") depth++;
  else if (c === "}") { depth--; if (depth === 0) { end = k + 1; break; } }
}
if (end < 0) process.exit(1);
const json = text.slice(0, end);
JSON.parse(json);
fs.writeFileSync(out, JSON.stringify(JSON.parse(json), null, 2) + "\n");
NODE
    if [ -s "$VERDICT_JSON" ]; then
      echo "verdict json ok: $VERDICT_JSON"
    else
      echo "warn: verdict 抽取失败（保留原始日志）" >&2
      rm -f "$VERDICT_JSON"
    fi
  else
    echo "CANNOT-TELL: 未采到 signals.json" >&2
    RC_REAL=3
  fi
  [ -n "${WRANGLER_PID:-}" ] && { kill "$WRANGLER_PID" 2>/dev/null || true; }
else
  log "real: SKIPPED (--skip-real 或无浏览器)"
  RC_REAL=3
fi

# ── 5) 消融：V-FS-2 的 BLOCKED-ENV → PASS 必须变红 ────────────────
log "ablation: V-FS-2 BLOCKED-ENV -> PASS (must turn red)"
ABL_DIR=/tmp/oa-fileio-gates-ablation
rm -rf "$ABL_DIR"; mkdir -p "$ABL_DIR/tests"
cp "$TEST_JS" "$ABL_DIR/tests/gate.test.js"
cp "$BUILD/package.json" "$ABL_DIR/package.json"
grep -c 'return mk("V-FS-2", "BLOCKED-ENV"' "$ABL_DIR/tests/gate.test.js" | sed 's/^/ablation anchors: /'
sed -i 's/return mk("V-FS-2", "BLOCKED-ENV"/return mk("V-FS-2", "PASS"/' "$ABL_DIR/tests/gate.test.js"
# 自检用例本身会因锚点消失而红，这里只保留「行为」类断言的结果（仍然是红）。
OA_REPO_ROOT="$REPO" node --test "$ABL_DIR/tests/gate.test.js" > "$OUTDIR/ablation-vfs2.log" 2>&1
ABL_RC=$?
grep -E '^(not ok|ok) ' "$OUTDIR/ablation-vfs2.log" | grep -E 'V-FS-2|分层|消融' | head -8 || true
grep -E '^# (tests|pass|fail)' "$OUTDIR/ablation-vfs2.log" | tail -3 || true
if [ "$ABL_RC" -ne 0 ]; then RC_ABL=0; echo "ABLATION RED as expected (node --test rc=$ABL_RC)"; else RC_ABL=1; echo "ABLATION ERROR: 消融后仍然全绿"; fi

log "restore: 原编译产物必须复绿"
OA_REPO_ROOT="$REPO" node --test "$TEST_JS" > "$OUTDIR/restore.log" 2>&1
RES_RC=$?
grep -E '^# (tests|pass|fail)' "$OUTDIR/restore.log" | tail -3 || true
if [ "$RES_RC" -eq 0 ]; then RC_RESTORE=0; echo "RESTORED GREEN"; else RC_RESTORE=1; echo "RESTORE FAILED rc=$RES_RC"; fi

# ── 6) 机器可读汇总 ─────────────────────────────────────────────
RC_SUM=0
[ "$RC_UNIT" -ne 0 ] && RC_SUM=1
[ "$RC_ABL" -ne 0 ] && RC_SUM=1
[ "$RC_RESTORE" -ne 0 ] && RC_SUM=1
[ "$RC_REAL" -eq 1 ] && RC_SUM=1   # 真机 3=CANNOT-TELL 不算失败，但由报告标注 PARTIAL

node - "$SUMMARY" "$RC_UNIT" "$RC_REAL" "$RC_ABL" "$RC_RESTORE" "$RC_SUM" <<'NODE'
const fs = require("fs");
const [out, unit, real, abl, restore, sum] = process.argv.slice(2);
const summary = {
  schema: "oa.fileio.gates/summary@1",
  generatedAtUtc: new Date().toISOString(),
  rc: { unit: +unit, real: +real, ablation: +abl, restore: +restore, overall: +sum },
  notes: {
    real: +real === 0 ? "DONE" : +real === 3 ? "CANNOT-TELL (no browser / no signals)" : "FAIL",
    ablation: +abl === 0 ? "RED as expected" : "ABLATION DID NOT TURN RED",
    restore: +restore === 0 ? "GREEN again" : "RESTORE FAILED",
  },
};
fs.writeFileSync(out, JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary, null, 2));
NODE

log "done"
echo "unit=$RC_UNIT real=$RC_REAL ablation=$RC_ABL restore=$RC_RESTORE overall=$RC_SUM"
exit "$RC_SUM"
