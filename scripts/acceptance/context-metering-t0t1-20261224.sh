#!/usr/bin/env bash
# Acceptance for context metering T0/T1-design.
#
# Invariants:
#   - default is no-op / observation only: the session file is byte-identical;
#   - system prompt absent from JSONL is UNKNOWN, not zero;
#   - all four segment families are accounted;
#   - resend multiple comes from real usage fields;
#   - repeated tool hashes are counted, not deleted;
#   - compaction conclusion is evidence-based;
#   - T1 shadow is an estimate only (no spool, no truncation);
#   - metrics_samples write/read is replace-by-key and read-only reads never
#     create a database.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$root"

go test ./internal/contextmeter ./internal/bridgedb -run 'Test(Measure|Shadow|ContextMetrics)' -count=1
go build -o "$tmp/bridge" ./cmd/bridge

cat >"$tmp/session.jsonl" <<'JSONL'
{"type":"session","id":"accept-s1","cwd":"/x","version":3}
{"type":"model_change","provider":"p","modelId":"m"}
{"type":"message","message":{"role":"system","content":[{"type":"text","text":""}]}}
{"type":"message","message":{"role":"user","content":[{"type":"text","text":"TASK"}]}}
{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"hello"},{"type":"toolCall","id":"t1","name":"bash","arguments":{"cmd":"x"}}],"usage":{"input":10,"output":5,"cacheRead":90,"cacheWrite":0,"totalTokens":105}}}
{"type":"message","message":{"role":"toolResult","toolCallId":"t1","content":[{"type":"text","text":"AAAA"}]}}
{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"again"}],"usage":{"input":20,"output":10,"cacheRead":180,"cacheWrite":0,"totalTokens":210}}}
{"type":"message","message":{"role":"toolResult","toolCallId":"t2","content":[{"type":"text","text":"AAAA"}]}}
{"type":"message","message":{"role":"user","content":[{"type":"text","text":"follow"}]}}
{"type":"compaction","summary":"SUM","tokensBefore":950}
JSONL

before=$(sha256sum "$tmp/session.jsonl" | awk '{print $1}')
"$tmp/bridge" context-meter -json -context-window 1000 -reserve-tokens 100 -session "$tmp/session.jsonl" >"$tmp/report.jsonl"
after=$(sha256sum "$tmp/session.jsonl" | awk '{print $1}')
test "$before" = "$after" || { echo "input transcript changed" >&2; exit 1; }

python3 - "$tmp/report.jsonl" <<'PY'
import json, sys
r = json.loads(open(sys.argv[1], encoding="utf-8").read())
assert r["enabled"] and r["session_id"] == "accept-s1" and r["model"] == "m", r
seg = {s["name"]: s for s in r["segments"]}
assert seg["system"]["known"] is False, seg["system"]
assert seg["task"]["bytes"] == len('{"type":"text","text":"TASK"}'), seg["task"]
assert seg["tool_result"]["bytes"] == 2 * len('{"type":"text","text":"AAAA"}'), seg["tool_result"]
assert seg["assistant_text"]["bytes"] == len('{"type":"text","text":"hello"}') + len('{"type":"text","text":"again"}'), seg["assistant_text"]
assert seg["summary"]["bytes"] == len("SUM"), seg["summary"]
assert r["prompt"]["resend_multiple"] == 1.5, r["prompt"]
assert r["repeat"]["duplicate_occurrences"] == 1 and r["repeat"]["duplicate_bytes"] == 4, r["repeat"]
assert r["compaction"]["trigger_tokens"] == 900 and r["compaction"]["conclusion"] == "TRIGGERED", r["compaction"]
assert r["shadow"]["enabled"] is False, r["shadow"]
print("T0 report assertions: PASS")
PY

"$tmp/bridge" context-meter -json -shadow-threshold-tokens 100 -session "$tmp/session.jsonl" >"$tmp/shadow.jsonl"
python3 - "$tmp/shadow.jsonl" <<'PY'
import json, sys
r = json.loads(open(sys.argv[1], encoding="utf-8").read())
sh = r["shadow"]
assert sh["enabled"] and sh["threshold_tokens"] == 100, sh
assert sh["qualifying_tool_results"] == 0 and sh["saved_bytes_upper"] == 0, sh
assert len(sh["assumptions"]) >= 3, sh
print("T1 shadow-only assertions: PASS")
PY

"$tmp/bridge" context-meter -db "$tmp/ctx.db" -write -context-window 1000 -reserve-tokens 100 -session "$tmp/session.jsonl" >/dev/null
"$tmp/bridge" context-meter -db "$tmp/ctx.db" -read -json >"$tmp/rows.jsonl"
python3 - "$tmp/rows.jsonl" <<'PY'
import json, sys
rows = [json.loads(line) for line in open(sys.argv[1], encoding="utf-8") if line.strip()]
assert len(rows) >= 12, len(rows)
assert all(r["subject"] == "accept-s1" for r in rows), rows
assert any(r["metric"] == "context.prompt.resend_multiple" and r["value"] == 1.5 for r in rows), rows
print(f"metrics_samples round-trip: PASS ({len(rows)} rows)")
PY

"$tmp/bridge" context-meter -db "$tmp/missing.db" -read >/dev/null
test ! -e "$tmp/missing.db" || { echo "read created a database" >&2; exit 1; }

echo "CONTEXT-METERING-T0T1-ACCEPTANCE-PASS"
