#!/bin/bash
# storage db-blocked claim script (2026-12-25): stock aggregate migration +
# auto_vacuum=INCREMENTAL conversion for bridge.db.
#
# DEFAULT: does nothing. Each step needs its own explicit switch AND the
# maintenance-window acknowledgement; writers must be stopped first.
#
#   BRIDGE_STORAGE_CLAIM=aggregate  BRIDGE_MAINTENANCE_WINDOW=stopped-writers \
#     scripts/storage-db-blocked-claim-20261225.sh /path/to/bridge.db
#   BRIDGE_STORAGE_CLAIM=autovacuum BRIDGE_MAINTENANCE_WINDOW=stopped-writers \
#     scripts/storage-db-blocked-claim-20261225.sh /path/to/bridge.db
#
# aggregate: the collapse itself is timestamp migration
# 20261224110400_lane_events_aggregate, applied by bridge on next open.
# This script only takes the pre-migration backup and reports pre/post
# counts; it never rewrites lane_events itself.
# autovacuum: mirrors bridgedb.MigrateAutoVacuumIncremental (VACUUM INTO
# sibling -> PRAGMA auto_vacuum=INCREMENTAL -> VACUUM -> integrity_check
# -> swap, original kept as <db>.pre-autovacuum). Idempotent.
set -eu
DB="${1:-}"
CLAIM="${BRIDGE_STORAGE_CLAIM:-}"
if [ -z "$CLAIM" ]; then
  echo "SKIP: BRIDGE_STORAGE_CLAIM unset (default off); nothing executed"
  exit 0
fi
if [ -z "$DB" ] || [ ! -f "$DB" ]; then
  echo "ERROR: db path argument missing or not a file: '$DB'" >&2; exit 2
fi
if [ "${BRIDGE_MAINTENANCE_WINDOW:-}" != "stopped-writers" ]; then
  echo "ERROR: set BRIDGE_MAINTENANCE_WINDOW=stopped-writers after stopping bridge writers" >&2; exit 2
fi
python3 - "$DB" "$CLAIM" <<'PY'
import os, shutil, sqlite3, sys
db, claim = sys.argv[1], sys.argv[2]
def counts(path):
    c = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        total = c.execute("SELECT COUNT(*) FROM lane_events").fetchone()[0]
        agg = c.execute("SELECT COUNT(*) FROM lane_events WHERE kind IN "
                        "('illegal_transition','activity_after_terminal')").fetchone()[0]
        av = c.execute("PRAGMA auto_vacuum").fetchone()[0]
        return total, agg, av
    finally:
        c.close()
if claim == "aggregate":
    total, agg, av = counts(db)
    print(f"pre: lane_events={total} aggregate-kind rows={agg} auto_vacuum={av}")
    bak = db + ".pre-aggregate"
    if os.path.exists(bak):
        print(f"backup exists, keeping: {bak}")
    else:
        shutil.copy2(db, bak)
        print(f"backup written: {bak}")
    print("next: start bridge once; migration 20261224110400_lane_events_aggregate")
    print("      collapses duplicates on open. Re-run counts after to verify")
    print("      aggregate-kind rows ~= distinct (lane_id,kind,from_state,to_state).")
elif claim == "autovacuum":
    total, agg, av = counts(db)
    print(f"pre: lane_events={total} aggregate-kind rows={agg} auto_vacuum={av}")
    if av == 2:
        print("already INCREMENTAL; no-op")
        sys.exit(0)
    tmp = db + ".autovacuum-tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    c = sqlite3.connect(db)
    c.execute("VACUUM INTO ?", (tmp,))
    c.close()
    n = sqlite3.connect(tmp)
    n.execute("PRAGMA auto_vacuum=INCREMENTAL")
    n.execute("VACUUM")
    integrity = n.execute("PRAGMA integrity_check").fetchone()[0]
    n.close()
    if integrity != "ok":
        os.remove(tmp)
        print(f"ERROR: integrity_check={integrity}", file=sys.stderr); sys.exit(1)
    _, _, av2 = counts(tmp)
    if av2 != 2:
        os.remove(tmp)
        print(f"ERROR: converted auto_vacuum={av2}, want 2", file=sys.stderr); sys.exit(1)
    backup = db + ".pre-autovacuum"
    os.rename(db, backup)
    try:
        os.rename(tmp, db)
    except OSError:
        os.rename(backup, db)
        raise
    total, agg, av = counts(db)
    print(f"post: lane_events={total} aggregate-kind rows={agg} auto_vacuum={av}")
    print(f"original kept: {backup}")
else:
    print(f"ERROR: unknown BRIDGE_STORAGE_CLAIM={claim!r} (aggregate|autovacuum)", file=sys.stderr)
    sys.exit(2)
PY
