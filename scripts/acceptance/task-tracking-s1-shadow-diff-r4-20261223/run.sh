#!/usr/bin/env bash
# S1 shadow-diff r4 acceptance (fail-first): writer -> reader -> reconcile on
# real DB rows, explicit exit window (<=24h), no authority write.
#
# Usage: ./run.sh [--bin /path/to/bridge]
# Exits 0 only when every check passes.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
bin=""
while [ $# -gt 0 ]; do
	case "$1" in
	--bin) bin="$2"; shift 2 ;;
	*) echo "unknown arg: $1" >&2; exit 2 ;;
	esac
done
cd "$root" || exit 2

tmp="$(mktemp -d "${TMPDIR:-/tmp}/tts1shadow-r4.XXXXXX")" || exit 2
trap 'rm -rf "$tmp"' EXIT
if [ -z "$bin" ]; then
	bin="$tmp/bridge"
	if ! go build -o "$bin" ./cmd/bridge; then
		echo "FAIL build bridge"
		exit 1
	fi
fi

rfc3339() {
	python3 -c 'import datetime,sys; print(datetime.datetime.fromtimestamp(int(sys.argv[1]), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$1"
}
now="$(date -u +%s)"
cut="$(rfc3339 $((now + 3600)))"
del="$(rfc3339 $((now + 7200)))"

db="$tmp/authority.db"
shadow="$tmp/shadow.db"
echo "== go test ./internal/taskshadow"
if ! go test ./internal/taskshadow -count=1; then
	echo "FAIL go test ./internal/taskshadow"
	exit 1
fi

echo "== real authority rows via the real CLI"
"$bin" db migrate -db "$db" -json >"$tmp/migrate.json" 2>&1 || { echo "FAIL migrate"; exit 1; }
"$bin" tasks db create t1 -title "task one" -db "$db" -json >"$tmp/create1.json" 2>&1 || { echo "FAIL create t1"; exit 1; }
"$bin" tasks db claim t1 -owner lane-r4 -ttl 30m -db "$db" -json >"$tmp/claim.json" 2>&1 || { echo "FAIL claim t1"; exit 1; }
token="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$tmp/claim.json")"
# Never keep the plaintext claim token in an artifact.
python3 - "$tmp/claim.json" <<'PY'
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d.pop("token", None)
json.dump(d, open(p, "w"), indent=2)
PY
"$bin" tasks db start t1 -owner lane-r4 -token "$token" -epoch 1 -db "$db" -json >"$tmp/start1.json" 2>&1 || { echo "FAIL start t1"; exit 1; }
"$bin" tasks db create t2 -title "task two" -db "$db" -json >"$tmp/create2.json" 2>&1 || { echo "FAIL create t2"; exit 1; }

# Phase 0 (fail-first): no observations yet.  It must be RED, never a zero diff.
"$bin" tasks db shadow read -db "$db" -shadow "$shadow" -owner lane-r4 -cutover-at "$cut" -delete-at "$del" -json >"$tmp/p0-read.json" 2>"$tmp/p0-read.err"
echo $? >"$tmp/p0-read.rc"
# Phase 1: writer + reader + declared exit on real authority rows.
"$bin" tasks db shadow run -db "$db" -shadow "$shadow" -owner lane-r4 -cutover-at "$cut" -delete-at "$del" -json >"$tmp/p1-run.json" 2>"$tmp/p1-run.err"
echo $? >"$tmp/p1-run.rc"
# Same declared plan must be restatable, not silently changed.
"$bin" tasks db shadow run -db "$db" -shadow "$shadow" -owner lane-r4 -cutover-at "$cut" -delete-at "$del" -json >"$tmp/p1b-run.json" 2>"$tmp/p1b-run.err"
echo $? >"$tmp/p1b-run.rc"

# Phase 2: a divergent observation blocks; reconcile repairs.
python3 - "$shadow" <<'PY'
import sqlite3, sys, time
c = sqlite3.connect(sys.argv[1])
c.execute("INSERT INTO task_observations(task_id,state,attempts,epoch,observed_at,writer,source) VALUES('t1','settled',9,9,?, 'executor','executor_claim')", (int(time.time()*1000),))
c.commit()
PY
"$bin" tasks db shadow read -db "$db" -shadow "$shadow" -json >"$tmp/p2-read.json" 2>"$tmp/p2-read.err"; echo $? >"$tmp/p2-read.rc"
"$bin" tasks db shadow reconcile -db "$db" -shadow "$shadow" -owner lane-r4 -json >"$tmp/p2-reconcile.json" 2>"$tmp/p2-reconcile.err"; echo $? >"$tmp/p2-reconcile.rc"
# Phase 3: an orphan observation is explicit, then explicitly retracted.
python3 - "$shadow" <<'PY'
import sqlite3, sys, time
c = sqlite3.connect(sys.argv[1])
c.execute("INSERT INTO task_observations(task_id,state,attempts,epoch,observed_at,writer,source) VALUES('ghost','queued',0,0,?, 'executor','executor_claim')", (int(time.time()*1000),))
c.commit()
PY
"$bin" tasks db shadow read -db "$db" -shadow "$shadow" -json >"$tmp/p3-read.json" 2>"$tmp/p3-read.err"; echo $? >"$tmp/p3-read.rc"
"$bin" tasks db shadow reconcile -db "$db" -shadow "$shadow" -owner lane-r4 -retract-orphans -json >"$tmp/p3-reconcile.json" 2>"$tmp/p3-reconcile.err"; echo $? >"$tmp/p3-reconcile.rc"
"$bin" tasks db shadow read -db "$db" -shadow "$shadow" -json >"$tmp/p3b-read.json" 2>"$tmp/p3b-read.err"; echo $? >"$tmp/p3b-read.rc"
# Phase 4: a stale observation blocks; reconcile refreshes it.
python3 - "$shadow" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("INSERT INTO task_observations(task_id,state,attempts,epoch,observed_at,writer,source) VALUES('t2','queued',0,0,0, 'executor','executor_claim')")
c.commit()
PY
"$bin" tasks db shadow read -db "$db" -shadow "$shadow" -json >"$tmp/p4-read.json" 2>"$tmp/p4-read.err"; echo $? >"$tmp/p4-read.rc"
"$bin" tasks db shadow reconcile -db "$db" -shadow "$shadow" -owner lane-r4 -json >"$tmp/p4-reconcile.json" 2>"$tmp/p4-reconcile.err"; echo $? >"$tmp/p4-reconcile.rc"
# Phase 5: a cutover outside 24h is refused, not accepted as "later".
far="$(rfc3339 $((now + 90000)))"
"$bin" tasks db shadow read -db "$db" -shadow "$shadow" -owner lane-r4 -cutover-at "$far" -delete-at "$(rfc3339 $((now + 93600)))" -json >"$tmp/p5-read.json" 2>"$tmp/p5-read.err"; echo $? >"$tmp/p5-read.rc"
# A fresh ledger with a >24h plan is refused at declaration time.
"$bin" tasks db shadow run -db "$db" -shadow "$tmp/shadow-far.db" -owner lane-r4 -cutover-at "$far" -delete-at "$(rfc3339 $((now + 93600)))" -json >"$tmp/p5-run.json" 2>"$tmp/p5-run.err"; echo $? >"$tmp/p5-run.rc"
# Missing ledger path is an error, not a default.
"$bin" tasks db shadow read -db "$db" -json >"$tmp/p5-nopath.json" 2>"$tmp/p5-nopath.err"; echo $? >"$tmp/p5-nopath.rc"
# Phase 6: purge only after a clean exit receipt and the delete date.
pnow="$(date -u +%s)"
pdb="$tmp/purge.db"
pshadow="$tmp/purge-shadow.db"
"$bin" tasks db shadow run -db "$db" -shadow "$pshadow" -owner lane-r4 -cutover-at "$(rfc3339 $((pnow + 5)))" -delete-at "$(rfc3339 $((pnow + 15)))" -json >"$tmp/p6-run.json" 2>"$tmp/p6-run.err"
echo $? >"$tmp/p6-run.rc"
"$bin" tasks db shadow purge -db "$db" -shadow "$pshadow" -json >"$tmp/p6-purge-early.json" 2>"$tmp/p6-purge-early.err"
echo $? >"$tmp/p6-purge-early.rc"
sleep 16
"$bin" tasks db shadow purge -db "$db" -shadow "$pshadow" -json >"$tmp/p6-purge.json" 2>"$tmp/p6-purge.err"
echo $? >"$tmp/p6-purge.rc"
if [ -e "$pshadow" ]; then echo present >"$tmp/p6-file"; else echo gone >"$tmp/p6-file"; fi
# Purge is idempotent: an absent ledger is reported, not recreated.
"$bin" tasks db shadow purge -db "$db" -shadow "$pshadow" -json >"$tmp/p6-purge-again.json" 2>"$tmp/p6-purge-again.err"
echo $? >"$tmp/p6-purge-again.rc"
if [ -e "$pshadow" ]; then echo present >"$tmp/p6-file-again"; else echo gone >"$tmp/p6-file-again"; fi

# Final authority digest from a fresh read against the first run.
"$bin" tasks db shadow read -db "$db" -shadow "$shadow" -json >"$tmp/final-read.json" 2>"$tmp/final-read.err"
echo $? >"$tmp/final-read.rc"

python3 - "$tmp" <<'PY'
import json, os, sqlite3, sys
d = sys.argv[1]
ok = fail = 0
def check(name, cond, detail=""):
    global ok, fail
    if cond:
        ok += 1
        print("PASS %s%s" % (name, (" " + detail) if detail else ""))
    else:
        fail += 1
        print("FAIL %s%s" % (name, (" " + detail) if detail else ""))
def load(name):
    with open(os.path.join(d, name)) as f:
        return json.load(f)
def rc(name):
    with open(os.path.join(d, name)) as f:
        return int(f.read().strip())

# Phase 0: fail-first, no observations -> not a zero diff.
p0 = load("p0-read.json")
check("fail_first.no_observations_is_red", rc("p0-read.rc") == 1 and p0["diff"]["only_in_plan"] == 2 and not p0["exit"]["can_exit"],
      "rc=%d only_in_plan=%d can_exit=%s" % (rc("p0-read.rc"), p0["diff"]["only_in_plan"], p0["exit"]["can_exit"]))

# Phase 1: writer wrote real rows, reader found diff=0, exit declared.
p1 = load("p1-run.json")
check("shadow.run_rc0", rc("p1-run.rc") == 0)
check("shadow.writer_real_rows", p1.get("written") == 2, "written=%s" % p1.get("written"))
check("shadow.reader_diff_zero", p1["diff"]["ok"] and p1["diff"]["match"] == 2 and p1["diff"]["unknown"] == 0 and p1["diff"]["stale"] == 0,
      "match=%d unknown=%d stale=%d" % (p1["diff"]["match"], p1["diff"]["unknown"], p1["diff"]["stale"]))
check("shadow.exit_declared", p1["exit"]["can_exit"] and p1["exit"]["reason"] == "")
check("shadow.exit_within_24h", 0 < p1["exit"]["cutover_at"] - p1["exit"]["decided_at"] <= 86400000 and
      0 < p1["exit"]["delete_at"] - p1["exit"]["decided_at"] <= 86400000,
      "cutover_at=%d delete_at=%d decided_at=%d" % (p1["exit"]["cutover_at"], p1["exit"]["delete_at"], p1["exit"]["decided_at"]))
check("shadow.plan_owner_and_dates", p1["plan"]["owner"] == "lane-r4" and p1["plan"]["delete_at"] >= p1["plan"]["cutover_at"])
check("shadow.authority_unchanged", p1["authority_unchanged"] and p1["authority_digest_before"] == p1["authority_digest_after"])
check("shadow.receipt_recorded", p1.get("receipt_id", 0) > 0)
p1b = load("p1b-run.json")
check("shadow.plan_restated_not_changed", rc("p1b-run.rc") == 0 and p1b["plan"]["created_at"] == p1["plan"]["created_at"])

# Phase 2: divergence blocks, reconcile repairs.
p2 = load("p2-read.json")
check("negative.divergence_blocks", rc("p2-read.rc") == 1 and p2["diff"]["state_mismatch"] == 1 and "DIFF:1" in p2["exit"]["reason"],
      "reason=%r" % p2["exit"]["reason"])
p2r = load("p2-reconcile.json")
check("reconcile.repairs_divergence", rc("p2-reconcile.rc") == 0 and p2r["reconcile"]["repaired"] == 1 and p2r["diff"]["ok"],
      "repaired=%d ok=%s" % (p2r["reconcile"]["repaired"], p2r["diff"]["ok"]))

# Phase 3: orphan is explicit and blocks; retraction is append-only.
p3 = load("p3-read.json")
check("negative.orphan_explicit", rc("p3-read.rc") == 1 and p3["diff"]["only_in_db"] == 1)
p3r = load("p3-reconcile.json")
check("reconcile.retracts_orphan", rc("p3-reconcile.rc") == 0 and p3r["reconcile"]["retracted"] == ["ghost"])
p3b = load("p3b-read.json")
check("negative.orphan_cleared", rc("p3b-read.rc") == 0 and p3b["diff"]["ok"])
con = sqlite3.connect(os.path.join(d, "shadow.db"))
raw = con.execute("SELECT COUNT(*) FROM task_observations").fetchone()[0]
ret = con.execute("SELECT COUNT(*) FROM task_observation_retractions").fetchone()[0]
con.close()
check("append_only.raw_kept_after_retract", raw >= 5 and ret == 1, "raw=%d retractions=%d" % (raw, ret))

# Phase 4: stale blocks, reconcile refreshes.
p4 = load("p4-read.json")
check("negative.stale_blocks", rc("p4-read.rc") == 1 and p4["diff"]["stale"] == 1)
p4r = load("p4-reconcile.json")
check("reconcile.refreshes_stale", rc("p4-reconcile.rc") == 0 and p4r["reconcile"]["stale"] == 1 and p4r["diff"]["ok"])

# Phase 5: window and path are enforced.
p5 = load("p5-read.json")
check("window.read_blocks_over_24h", rc("p5-read.rc") == 1 and "CUTOVER_WINDOW" in p5["exit"]["reason"], "reason=%r" % p5["exit"]["reason"])
check("window.declare_rejected_over_24h", rc("p5-run.rc") == 1)
check("path.missing_shadow_is_error", rc("p5-nopath.rc") == 1)

# Phase 6: purge is gated by the clean receipt and the delete date.
check("purge.run_clean", rc("p6-run.rc") == 0)
early = load("p6-purge-early.json")
check("purge.not_before_delete", rc("p6-purge-early.rc") == 0 and early.get("purged", False) is False)
purged = load("p6-purge.json")
with open(os.path.join(d, "p6-file")) as f:
    fstate = f.read().strip()
check("purge.after_delete", rc("p6-purge.rc") == 0 and purged.get("purged") is True and fstate == "gone", "file=%s" % fstate)
again = load("p6-purge-again.json")
with open(os.path.join(d, "p6-file-again")) as f:
    fstate2 = f.read().strip()
check("purge.idempotent_when_absent", rc("p6-purge-again.rc") == 0 and again.get("purged", False) is False and fstate2 == "gone",
      "file=%s" % fstate2)

# No secret material in any shadow output.
secret = False
for name in os.listdir(d):
    if not ((name.startswith("p") and name.endswith(".json")) or name == "final-read.json"):
        continue
    text = open(os.path.join(d, name)).read()
    if "claim_token" in text or "claim_hash" in text:
        secret = True
check("secret.no_claim_material", not secret)

# Authority digest is stable across the whole scenario.
first = load("p1-run.json")["authority_digest_before"]
last = load("final-read.json")["authority_digest_before"]
check("authority.stable_digest", rc("final-read.rc") == 0 and first == last, "%s == %s" % (first[:12], last[:12]))

print("SUMMARY pass=%d fail=%d overall=%s" % (ok, fail, "PASS" if fail == 0 else "FAIL"))
sys.exit(0 if fail == 0 else 1)
PY
