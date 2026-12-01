#!/usr/bin/env bash
# Identical operation sequence for both trees. Only PORT/LABEL/OUT differ.
set -uo pipefail
export PATH="/tools/node/bin:$PATH"
PORT="$1"; LABEL="$2"; OUT="$3"
S="vault-verify"
B() { agent-browser --session "$S" "$@"; }
URL="http://127.0.0.1:$PORT/index.html"
SCRIPTS="$(cd "$(dirname "$0")" && pwd)/scripts"
mkdir -p "$OUT"

ev() { # ev <jsfile> <outfile>
  B eval --stdin < "$SCRIPTS/$1" > "$OUT/$2" 2>"$OUT/$2.err"
  echo "--- $2 (rc=$?) ---" >> "$OUT/00-trace.txt"
}

panel() { # open the right panel by a real click unless it is already VISIBLE
  # The aside is always in the DOM and hidden with display:none, so presence is
  # not enough: gate on [data-right-open] / element visibility.
  local state tries=0
  while [ $tries -lt 3 ]; do
    state=$(B eval --stdin < "$SCRIPTS/00_panel_state.js" 2>/dev/null | tr -d '"')
    echo "panel-state: $state" >> "$OUT/00-trace.txt"
    [ "$state" = "OPEN" ] && return 0
    B click '[data-testid="right-toggle"]' >> "$OUT/00-trace.txt" 2>&1
    sleep 1
    tries=$((tries+1))
  done
  echo "PANEL-OPEN-FAILED" >> "$OUT/00-trace.txt"
  return 1
}

fill_checked() { # fill_checked <selector> <value> : fail loudly if the DOM value did not change
  B fill "$1" "$2" >> "$OUT/00-trace.txt" 2>&1
  sleep 1
  got=$(B eval "(() => { const el = document.querySelector('$1'); return el ? el.value : '__MISSING__'; })()" 2>/dev/null | tr -d '"')
  echo "fill-check $1 -> '$got'" >> "$OUT/00-trace.txt"
  if [ "$got" != "$2" ]; then echo "FILL-VERIFY-FAILED $1 expected='$2' got='$got'" >> "$OUT/00-trace.txt"; return 1; fi
  return 0
}

echo "=== $LABEL ($URL) ===" | tee "$OUT/00-trace.txt"

# --- S0: clean slate -------------------------------------------------------
B open "$URL" >> "$OUT/00-trace.txt" 2>&1
B wait --load domcontentloaded >> "$OUT/00-trace.txt" 2>&1
B console --clear >/dev/null 2>&1
ev 01_clean.js 01-clean.json
B reload >> "$OUT/00-trace.txt" 2>&1; sleep 2

# --- S1: open the settings panel (real user click) -------------------------
panel
ev 09_probe_env.js 02-env-before.json

# --- S2: V12b — real storage quota exhaustion, then a settings edit ---------
ev 0A_bundle_identity.js 02b-bundle-identity.json
ev 02_quota_fill.js 03-quota-fill.json
ev 02b_write_control.js 03b-write-control.json
# The payload must GROW to be a genuine quota failure: overwriting the existing
# settings key with a smaller value fits in the freed space and would succeed.
LONG_BASE="http://127.0.0.1:9/v1-verify-$(printf 'v%.0s' $(seq 1 2000))"
fill_checked '[data-testid="gateway-base"]' "$LONG_BASE" 
ev 03_probe_save_failure.js 04-save-failure.json
B screenshot "$OUT/10-$LABEL-quota-save-failure.png" --full >> "$OUT/00-trace.txt" 2>&1
B console > "$OUT/04b-console-after-quota.txt" 2>&1

# --- S3: V13 — legacy plaintext migration + typed key ----------------------
ev 01_clean.js 05-clean-again.json
ev 04_seed_legacy.js 06-seed-legacy.json
B reload >> "$OUT/00-trace.txt" 2>&1; sleep 2
panel
ev 05_probe_v13.js 07-v13-before-typing.json
fill_checked '[data-testid="api-key"]' 'TESTKEY-VAULTVERIFY-NOT-A-REAL-KEY-0001'
ev 05_probe_v13.js 08-v13-after-typing.json
ev 06_dump_storage.js 09-storage-dump.json
B screenshot "$OUT/11-$LABEL-api-key-dom.png" --full >> "$OUT/00-trace.txt" 2>&1

# --- S4: refresh recovery per SecretSink contract --------------------------
B reload >> "$OUT/00-trace.txt" 2>&1; sleep 2
panel
ev 07_probe_refresh.js 10-refresh-recovery.json

# --- S5: deleted-entry surface --------------------------------------------
ev 08_probe_deleted.js 11-deleted-entries.json

# --- S6: console / network -------------------------------------------------
B console > "$OUT/12-console.txt" 2>&1
B errors > "$OUT/13-errors.txt" 2>&1
B network requests > "$OUT/14-network.txt" 2>&1
echo "=== $LABEL done ===" | tee -a "$OUT/00-trace.txt"
