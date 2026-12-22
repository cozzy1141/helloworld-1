# lifecycle-registry-audit-fix: 7753 return closure (2026-12-22)

- Lane/branch: `fix/lifecycle-registry-audit-fix-20261222`
- Marker: `LIFECYCLE-REGISTRY-AUDIT-FIX-DONE`
- Repo: `bridge`
- Input: audit return `fix/audit-next-train4-7741-7742-20261222@10be8c84`
  (`reports/audit-next-train4-7741-7742-20261222.md`).

## Baseline choice

Continued from **7742 `fix/lifecycle-registry-env-b-20261222@0ef76698`**
(option 1), not a redraw from `beta@176a35c`. Rationale: 7742 already carries
the F1/F2 rows and passed the validator + cold-start smokes; only its factual
registry errors were returned. Redrawing from beta would discard those green
rows and repeat the same work. This branch is docs-only (registry + report):
no runtime code is changed, and no beta/main merge or deploy is done.

## Fixes mapped to the 7753 return items

| Return item | Fix in this branch |
|---|---|
| 7741 `BRIDGE_OWNER_PIPELINE` and `changes`/`trains`/`pipeline_events` not registered | `reconciler-owner-shadow-tick` Status/Exit now list the three pipeline tables and the `BRIDGE_OWNER_PIPELINE` switch; Evidence adds `cmd/bridge/reconciler_owner.go:103`, `deploy/docker/entrypoint-reconciler-owner.sh:43`, `deploy/docker/healthcheck-reconciler-owner.sh:22`, `deploy/docker/compose.control.yml:544`, `deploy/systemd/bridge-reconciler-owner.service:13` |
| No pipeline kill-switch row | Added `owner-pipeline-off`: Owner `reconciler`, default ON, `0/false/no/off` disables only pipeline materialization, Exit = unset/1 and restart, Evidence points at the code lines above |
| `registry:33` dynconc list dropped `dynconc_metrics` | Status now lists `dynconc_ticks/dynconc_state/dynconc_metrics` (owner tick really writes all three; smoke prints `count dynconc_metrics=4`) |
| Shadow-row Signal claimed status `lane_queue`/`lane_bindings` counts that do not exist | Signal now separates what `reconciler-owner status -json` actually returns from `lane_queue`/`lane_bindings`/`dynconc_metrics`, which are observed by `sqlite3` counts or cold-start smoke output |
| `owner-materialize-queue-bindings-off` Signal had the same nonexistent status counts | Signal now uses cold-start smoke / `sqlite3` row counts instead of `status lane_queue/lane_bindings` |

`rows=95 -> 96` (one new kill-switch row).

## Verification (raw rc)

Registry validator and self-test:

```text
$ python3 scripts/validate-lifecycle-registry.py docs/lifecycle-registry.md
GREEN registry=docs/lifecycle-registry.md rows=96 cap=41 dead-code=7 dual-write=10 kill-switch=17 shadow=13 workaround=8
validator_rc=0

$ python3 scripts/validate-lifecycle-registry.py --self-test
RED  missing-field: line 4: expected 9 fields, got 8
RED  expired-over-14d: mini-cap: Expires 2027-01-05 is 15d after 2026-12-21, max for cap is 14d
RED  no-owner: mini-cap: missing Owner (use keeper when unowned)
RED  cap-no-source: mini-cap: Evidence missing source=<estimate|external|measured|none|taskbook|user>
GREEN positive fixture: 3 rows valid
selftest_rc=0
```

Owner cold start (real entrypoint + real binary + absent DB):

```text
$ bash scripts/reconciler-owner-coldstart-smoke.sh
owner_smoke_rc=0
db_before=ABSENT
resident_alive_after_tick=YES
healthcheck_rc=0
entrypoint_terminated_rc=0
count lanes=1
count lane_events=1
count dynconc_ticks=1
count dynconc_state=1
count dynconc_metrics=4
rows dynconc_metrics=[('control', 1, 'proc'), ('demand', 1, 'ledger'), ('inflight', 1, 'lanes'), ('supply', 0, 'unknown')]
```

Queue/binding cold start:

```text
$ bash scripts/queue-bindings-realrows-coldstart-smoke.sh
queue_smoke_rc=0
owner_round_1_rc=0
count lanes=1
count lane_events=1
count dynconc_ticks=1
count lane_queue=1
count lane_bindings=1
owner_round_2_rc=0
count lane_queue=1
count lane_bindings=1
row lane_bindings_after_restart=('lane-queue-realrows-20261222', 'reconciler-owner:lane-queue-realrows-20261222', 1, '')
RESULT=PASS queue_bindings_realrows_coldstart
```

Pipeline cold start, run in an isolated worktree of the 7741 payload
(`/work/wt-pipeline-verify @1db40fb3`, removed afterwards) because this
docs-only branch does not contain the pipeline code:

```text
$ bash scripts/pipeline-tables-realrows-coldstart-smoke.sh
pipeline_smoke_rc=0
round2_count_trains=1
round2_count_pipeline_events=2
read_status_counts={'changes': 1, 'dynconc_state': 1, 'dynconc_ticks': 2, 'lane_events': 1, 'lanes': 1, 'pipeline_events': 2, 'trains': 1}
healthcheck_rc=0
escape_command=deploy/docker/entrypoint-reconciler-owner.sh with BRIDGE_OWNER_PIPELINE=0
escape_rc=0
reconciler-owner shadow tick: ... lanes=1 lane_events=1 changes=0 trains=0 pipeline_events=0 ... errors=0 mode=shadow
escape_count_lanes=1
escape_count_changes=0
escape_count_trains=0
escape_count_pipeline_events=0
escape_switch=PASS
escape_healthcheck_rc=0
RESULT=PASS pipeline_tables_realrows_coldstart
```

The status JSON above confirms why the old Signal was wrong: it returns
`lanes/lane_events/dynconc_ticks/dynconc_state/changes/trains/pipeline_events`,
never `lane_queue`/`lane_bindings`.

Whole-tree gate:

```text
$ go build ./...
build_rc=0

$ go vet ./...
vet_rc=0
```

## Full flow: resources touched / if absent / PLAN debts

| Resource | Touched by | If absent | Debt -> PLAN |
|---|---|---|---|
| `/work/bridge` clone + broker remote | fetch refs, commit, push | repair `insteadOf`, isolated clone; if broker unreachable, BLOCKED zero-write | none |
| `docs/lifecycle-registry.md` | registry row fixes | validator rc=2 RED | none; rows updated |
| `reports/lifecycle-registry-audit-fix-20261222.md` | this settlement | n/a | none |
| 7742 baseline `0ef76698` | branch base | fetch via broker; do not guess | none |
| 7741 payload `1db40fb3` | isolated worktree for pipeline smoke | fetch via broker; if absent, report UNKNOWN instead of claiming the smoke | none |
| Go toolchain + module cache | build/vet/smokes | blocked if unavailable | none |
| Python 3 + sqlite3 | validator, smoke row queries | blocked if unavailable | none |
| Docker/podman | container-level cold start | not present | PLAN: container cold start UNKNOWN |
| Whole-tree `go test` | not run in this lane (gate is build/vet) | known acp-remote/server flakiness from the audit | PLAN: keep the existing flakiness debt |

No credentials were read, logged, or committed. No `--no-filter`,
`--unshallow`, `--find-object` or bulk blob comparison was used. beta/main and
the deployment were not touched.

## New problems

None found in this fix lane. Dependency to keep in view: the pipeline Evidence
lines live in the 7741 payload until it is promoted; if 7741 is dropped, the
pipeline rows must be removed with it.

## UNKNOWN (not PASS)

- Docker/podman container-level cold start: UNKNOWN (no docker binary in the
  sandbox); the entrypoint+binary+SQLite path was exercised for real.
- Whole-tree test stability: UNKNOWN (not run here; the audit's known
  acp-remote/server flakiness remains a debt). Build/vet are green.

LIFECYCLE-REGISTRY-AUDIT-FIX-DONE
