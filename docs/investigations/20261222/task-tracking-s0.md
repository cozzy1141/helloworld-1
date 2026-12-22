# Task tracking integration S0 (acceptance-first)

Date: 2026-12-22
Branch: `fix/task-tracking-s0-20261222`
Marker: `TASK-TRACKING-S0-DONE`
Status: **已结算待合 (settled, pending merge)**

## Scope

PLAN69 task-tracking integration S0 during the freeze period: acceptance
contract only. No production code changed, no new design, no shadow state
machine, no migration implemented. The frozen task book is the source of the
contract.

Deliverable: `scripts/acceptance/task-tracking-s0-20261222/` (fail-first
acceptance script, real spawn/lane_notify probes, target-shape fixture for the
self-test, README with the PASS_TO_PASS and registration-surface sections).

## Contract asserted (FAIL_TO_PASS)

- `tasks.state` DB-enforced over
  `queued → claimed → running → settled → merged → deployed → canary → done`.
- Append-only `task_events` journal (UPDATE/DELETE blocked).
- Claim token + owner + expiry + epoch, UNIQUE active claim, running-requires-
  claim guard (double-run protection).
- Indexed long-stop SLA deadline.
- Task migration registered above the legacy high-water (no version reuse).

## Verification (raw rc)

Current production shape, read-only DB (`/tmp/tt-s0-probe/bridge.db`, built by
the real `bridge db migrate`):

```
./scripts/acceptance/task-tracking-s0-20261222/run.sh \
  --db /tmp/tt-s0-probe/bridge.db --bin /tmp/tt-s0-probe/bridge
# SUMMARY pass=3 fail=8 skip=0 overall=FAIL rc=1
```

The 8 FAILs are exactly the FAIL_TO_PASS set; all PASS_TO_PASS checks pass. The
existing `tasks` table is legacy/unused (only DDL in `internal/bridgedb/schema.go`);
real task records are `tasks.jsonl` from `internal/tasklog`.

Fixture self-test (proves the failures are not vacuous):

```
./scripts/acceptance/task-tracking-s0-20261222/run.sh --self-test
# current shape: SUMMARY pass=7 fail=8 skip=0 overall=FAIL rc=1
# target fixture: SUMMARY pass=8 fail=0 skip=0 overall=PASS rc=0
# SELF-TEST ... RESULT=PASS rc=0
```

PASS_TO_PASS kept green: `bridge db health` (15==15), second migrate
idempotent, exact row counts for 10 existing tables, legacy `tasks` row
preserved, real `acp-remote` startup, real `internal/laneinbox` writer, keeper
read-only scan, DB/WAL unchanged in read-only mode.

## Registration surface

1. **New tables**: `task_events` (absent, append-only). `tasks` exists with a
   conflicting state CHECK; a rebuild must preserve legacy rows.
2. **7895 / schema-v14 @ ac4df1d7**: current high-water 15, v14 is
   `20261221214736_pipeline_tables`. Do not reuse v14 and do not hand-write the
   next number; derive the identity from the unified registry. Precedent:
   `reports/schema-v14-unify-20261222.md`.
3. **7866 queue surface**: `lane_queue` already has `claim_token_hash`,
   `lease_expires_at`, `epoch`, `authority`; `ClaimLane` is the claim precedent
   (`internal/bridgedb/store.go:1021`, `ErrStaleEpoch`). Task claim must be a
   separate namespace and must not mutate `lane_queue`. Numeric branch mapping
   is UNKNOWN in accessible artifacts.
4. **7908 interrupt S0**: precedent branch `fix/lane-interrupt-s0-acceptance-20261222`,
   `docs/investigations/20261222/lane-interrupt-rootfix.md`, marker
   `LANE-INTERRUPT-S0-DONE`, claim 200/409 and `lane_events` disposition
   journal. Task tracking reuses epoch fencing/journal semantics with its own
   `task_events`; it must not overload `lane_events`.

OPEN, registered but not designed in S0: keeper read-only metrics (static
no-write check only), executor demotion to background/attachment, PLAN as DB
export, five-phase migration mechanics.

## New problems

无 (none). No blocker was found; no production DB was written.

## Self-check

Only `fix/task-tracking-s0-20261222` was pushed. Remote head was verified with
`git ls-remote origin refs/heads/fix/task-tracking-s0-20261222` after the push.
No merge to `main`/`beta`, no branch deletion, no deploy.

TASK-TRACKING-S0-DONE
