#!/usr/bin/env bash
# Task 4 — control-plane re-check suite (native /work/one-agent).
# Runs the exact gates Wave3 claimed, capturing only MY measured numbers.
cd /work/one-agent || exit 1
LOG=eval/acceptance-evidence/backtests.log
: > "$LOG"
st() { echo "[$1] exit=$2 @ $(date -u +%H:%M:%SZ)" >> "$LOG"; }

echo "### P0 oracle (old live bundle vs baseline)" >> "$LOG"
python3 tests/session_entries_v49_backtest.py --js tests/fixtures/legacy-index/index-6b43af336f.js --baseline-js tests/fixtures/legacy-index/index-96f833cf00.js >> "$LOG" 2>&1; st p0 $?

echo "### Full TS suite" >> "$LOG"
bash tests/run_oa_wave3_full_suite.sh >> "$LOG" 2>&1; st fullts $?

echo "### tsc project" >> "$LOG"
./node_modules/.bin/tsc -p tsconfig.json >> "$LOG" 2>&1; st tsc_project $?

echo "### tsc app" >> "$LOG"
./node_modules/.bin/tsc -p tsconfig.app.json >> "$LOG" 2>&1; st tsc_app $?

echo "### worker tsc (--allowImportingTsExtensions)" >> "$LOG"
./node_modules/.bin/tsc worker/src/*.ts --noEmit --allowImportingTsExtensions \
  --target ES2022 --module ESNext --moduleResolution Bundler --skipLibCheck \
  --lib ES2022,DOM,DOM.Iterable --types node >> "$LOG" 2>&1; st tsc_worker $?

echo "### eval reference" >> "$LOG"
node eval/runner.mjs --mode reference >> "$LOG" 2>&1; st eval $?

echo "### wave3 app backtest" >> "$LOG"
bash tests/run_oa_wave3_app_backtest.sh >> "$LOG" 2>&1; st wave3app $?

echo "ALLDONE @ $(date -u +%H:%M:%SZ)" >> "$LOG"