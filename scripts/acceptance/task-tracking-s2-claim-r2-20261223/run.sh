#!/usr/bin/env bash
# Fail-first acceptance for the S2 claim core (r2).
# At beta this is RED: `bridge tasks db admit` does not exist. With the slice it
# is GREEN: one winner per dedup key, stale fence rejected, expired lease
# reclaimable, shadow records without mutating.
set -euo pipefail

BIN=${1:?usage: run.sh /path/to/bridge}
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
DB=$D/bridge.db
pass=0

check() { # check <name> <condition-rc>
  if [ "$2" -eq 0 ]; then pass=$((pass + 1)); echo "PASS $1"; else echo "FAIL $1"; exit 1; fi
}

# 1. empty DB cold start: no task, no claim, rc=0
out=$("$BIN" tasks db admit -claim-mode claim -claim-cap 1 -owner cold -dedup-key cold-1 -db "$DB")
check "cold_start_nothing_claimed" "$(echo "$out" | grep -q 'claimed=0' && echo 0 || echo 1)"

# 2. concurrent claim of one task under the same dedup key: exactly one winner
"$BIN" tasks db create race-1 -db "$DB" >/dev/null
"$BIN" tasks db admit -claim-mode claim -claim-cap 1 -owner w1 -dedup-key race-1 -db "$DB" >"$D/w1" &
"$BIN" tasks db admit -claim-mode claim -claim-cap 1 -owner w2 -dedup-key race-1 -db "$DB" >"$D/w2" &
wait
winners=$(grep -h 'replayed=false claimed=1' "$D/w1" "$D/w2" | wc -l)
check "one_winner" "$([ "$winners" -eq 1 ] && echo 0 || echo 1)"
events=$("$BIN" tasks db events race-1 -db "$DB" | grep -c 'claimed' || true)
check "one_claimed_event" "$([ "$events" -eq 1 ] && echo 0 || echo 1)"
replay=$("$BIN" tasks db admit -claim-mode claim -claim-cap 1 -owner w3 -dedup-key race-1 -db "$DB")
check "replay_no_reclaim" "$(echo "$replay" | grep -q 'replayed=true claimed=0' && echo 0 || echo 1)"

# 3. shadow records a would-claim but leaves the task queued/epoch 0
"$BIN" tasks db create shadow-1 -db "$DB" >/dev/null
sh=$("$BIN" tasks db admit -claim-mode shadow -claim-cap 1 -owner sh -dedup-key sh-1 -claim-shadow-ledger "$D/shadow.jsonl" -db "$DB")
check "shadow_would_claim" "$(echo "$sh" | grep -q 'claimed=0' && [ -s "$D/shadow.jsonl" ] && echo 0 || echo 1)"
"$BIN" tasks db show shadow-1 -db "$DB" | grep -E '^state[[:space:]]+queued' >/dev/null && check "shadow_no_mutation" 0 || check "shadow_no_mutation" 1

# 4. expired lease is reclaimable and the old fence cannot write back
"$BIN" tasks db create lease-1 -db "$DB" >/dev/null
old=$("$BIN" tasks db admit -claim-mode claim -claim-cap 1 -owner old -ttl 1ms -dedup-key lease-old -db "$DB")
tok=$(echo "$old" | sed -n 's/.* token=\([^ ]*\).*/\1/p')
epoch=$(echo "$old" | sed -n 's/.* epoch=\([0-9]*\).*/\1/p')
sleep 0.05
reaped=$("$BIN" tasks db reap -db "$DB" | head -1)
check "expired_lease_reaped" "$([ "$reaped" = "reaped=1" ] && echo 0 || echo 1)"
new=$("$BIN" tasks db admit -claim-mode claim -claim-cap 1 -owner new -dedup-key lease-new -db "$DB")
check "lease_reclaimed" "$(echo "$new" | grep -q 'claimed=1' && echo 0 || echo 1)"
if "$BIN" tasks db renew lease-1 -owner old -token "$tok" -epoch "$epoch" -db "$DB" >/dev/null 2>&1; then
  check "stale_fence_rejected" 1
else
  check "stale_fence_rejected" 0
fi

echo "SUMMARY pass=$pass fail=0 overall=PASS"
