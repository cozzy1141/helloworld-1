# Merge batch 1648 settlement

- Task branch: `fix/merge-bridge-batch-20261222-1648`
- Marker: `MERGE-BRIDGE-BATCH-1648-DONE`
- Repo: `stickland1101/bridge`
- Baseline beta: `d025e6931cb0417875e9d58c4816406b8a29214b`
- Canary reference: main `5cdc51b` already deployed canary true-row 2586 (context; no main merge/deploy in this task)
- Final pre-report task head: `9a2079731238442fd6d25e08ca5458264ddad63c` (the settlement report commit is the next commit on the task branch)
- Policy: single writer for beta; all work done in isolated linked worktree `/work/merge1648-work`; no main merge, no deploy, beta pushed once at the end.

## Gate0 positive checks

Observed on the final execution lease (hostname changed across two gateway session migrations; neither observation was used as sole sandbox proof):

| Check | Result |
| --- | --- |
| hostname != control-plane `hcss-ecs-47d5` | PASS — final lease hostname `a02a14d80924`; earlier leases `33ee565762f4`, `c86c260e6661` |
| `/work` exists and target is git repo | PASS — `/work` exists; `/work/bridge` is git worktree/repo |
| remote via `insteadOf` -> broker | PASS — `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`; `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadOf` has `https://github.com/` and `git@github.com:` |
| df sufficient | PASS — `/work` overlay about 102G+ available (2-6% used across leases) |
| credentials | PASS — broker helper only; no credential value written to logs/report/commit; no anonymous private GitHub access |
| shallow restrictions | PASS — no `--no-filter`, `--unshallow`, `--find-object`, or bulk blob comparison performed |

No BLOCKED condition triggered.

## Per-branch verification and merge result

Merge order was 7868 → 7871 → 7878. All source tips are ancestors of the final head.

| PR / branch | Source head | Merge-base with beta | Unique commits over beta | Source marker found | Merge commit |
| --- | --- | --- | ---: | --- | --- |
| #7868 `fix/unicom-backend-align-20261222` | `e5a1c65bd1d3d1e5e045992394e50f1d477a55c3` | `7b63ea2e804f7cd33510cf14e390472ca5de5f3f` | 3 | `UNICOM-BACKEND-ALIGN-DONE` | `8997958e91663aabe05d4a020c5561fcb802f4a7` |
| #7871 `fix/branch-naming-sla-r2-20261222` | `27036243a5cadd99585476a28592d11ab324fedc` | `7b63ea2e804f7cd33510cf14e390472ca5de5f3f` | 3 | `BRANCH-SLA-R2-DONE` | `9e89ae6a90a57dd856e8e2aea9c5cd54bfe43e34` |
| #7878 `fix/trunk-queue-gate2-20261222` | `aaac21eff47bcd21c8ddfc17b666feca6cbd58b9` | `7b63ea2e804f7cd33510cf14e390472ca5de5f3f` | 4 | `TRUNK-QUEUE-GATE2-DONE` | `9a2079731238442fd6d25e08ca5458264ddad63c` |

Notes:

- #7878's 4 unique commits are `e40d3733` (design/schema checkpoint), `0d0b24d7` (fixtures/store checkpoint), `101fb1a5` (implementation checkpoint), `aaac21ef` (settlement). Reported honestly as 4, not forced to 3.
- #7871 had textual conflicts with beta's schema/store changes and was semantically resolved; #7878 had conflicts with both beta and #7871 and was semantically rebased/resolved, not force-merged.
- `git merge-base --is-ancestor <source-head> HEAD` returned rc=0 for all three source tips.
- #7868 merged clean (no conflicts).

## Conflict resolution semantics

### #7871 conflict resolution (merged first)

Conflicts: `internal/bridgedb/schema.go`, `schema_v13_test.go`, `schema_v9_test.go`, `schema_verify.go`, `store.go`.

Resolution:
- Kept beta's pipeline high-water `pipelineTablesSchemaVersion = 14` and `trainChangesSchemaVersion = 15` (beta DBs already applied train_changes).
- Added `branchEventsSchemaVersion = 16`, migration identity `20261222071242_branch_events_sla`.
- `CurrentSchemaVersion` became 16 at that point.
- `schema_verify.go` required both `train_changes` and the new `branch_events` / `branch_sla_metrics` tables and indexes.
- `schema_v13_test.go` updated to assert 14/15/16; `schema_v9_test.go` rollback order gained drops of `branch_sla_metrics`, `branch_events` and deletion of the branch_events migration ledger row.

### #7878 conflict resolution (merged second)

Conflicts: same five files (`schema.go`, `schema_v13_test.go`, `schema_v9_test.go`, `schema_verify.go`, `store.go`).

Resolution:
- `pipelineTablesSchemaVersion = 14`, `trainChangesSchemaVersion = 15`, `branchEventsSchemaVersion = 16`, `trunkQueueGateSchemaVersion = 17`.
- `CurrentSchemaVersion = trunkQueueGateSchemaVersion` (17).
- `schema_verify.go` requires `train_changes`, `branch_events`, `branch_sla_metrics`, `gate_runs`, `branch_refs` and all their indexes.
- `schema_v13_test.go` asserts 14/15, 16/17, and `CurrentSchemaVersion == trunkQueueGateSchemaVersion`.
- `schema_v9_test.go` drops `branch_sla_metrics`, `branch_events`, `train_changes`, `gate_runs`, `branch_refs` and deletes their timestamp migration ledger rows by immutable migration name (including `20261222000000_trunk_queue_gate`), preserving beta's applied versions 14/15.
- `internal/bridgedb/branch_events_test.go` assertion was changed from hard-pinned `== branchEventsSchemaVersion` (16) to `== CurrentSchemaVersion && >= branchEventsSchemaVersion`.

Failure-first evidence (before final resolution):
- `TestBranchEventsAndSLAMetricsShadowStore`: `schema=17 want 16` after #7878 bumped CurrentSchemaVersion.
- `TestINFRA2MigrationNumberingAndNewTables`: `CurrentSchemaVersion=16, expected legacy+timestamp high-water=17` before CurrentSchemaVersion was aligned to the highest migration.
- #7878's own source report records earlier fail-first `undefined: TrunkGateRun` / `st.RecordTrunkGateRun undefined` before its store implementation landed.

## Verification commands and exact results

### Whole-tree build/vet gate

Command:
```text
cd /work/merge1648-work && MERGE_GATE_CACHE_DIR="$(go env GOCACHE)" MERGE_GATE_TIMEOUT=15m scripts/merge-gate.sh -C /work/merge1648-work
```
Observed (rc verbatim):
```text
MERGE_GATE_TREE=/work/merge1648-work
MERGE_GATE_BUILD_RC=0
MERGE_GATE_BUILD_CLASS=PASS
MERGE_GATE_VET_RC=0
MERGE_GATE_VET_CLASS=PASS
MERGE_GATE_RED_PACKETS:
(none)
--- go build ./... rc=0 class=PASS lines=0 (tail 40) ---
--- go vet ./... rc=0 class=PASS lines=0 (tail 40) ---
MERGE_GATE=PASS
MERGE_GATE_SCRIPT_RC=0
```
Also `go build -o /work/merge1648-smoke/bridge ./cmd/bridge` -> `BUILD_BIN_RC=0` (binary 30,689,321 bytes).

Test evidence on the same final tree content before the report commit:
```text
go test ./internal/bridgedb -count=1
ok  	github.com/stickland1101/bridge/internal/bridgedb	49.955s
BRIDGEDB_TEST_RC=0
```
Earlier in the same merge sequence, related package tests `internal/trunk`, `internal/branchpolicy`, `internal/branchsla`, `internal/backendname`, `internal/branchcleanup` passed (`ok`) and `go build ./...` rc=0. The full `go test ./...` and a later combined targeted `go test` run were not completed on the final head because gateway session migrations interrupted the leases; not claimed as PASS.

### Module smoke 7868: unicom backend alias / sched why (real binary + local health interface)

Command:
```text
HOME=/work/merge1648-smoke/home BRIDGE_CONFIG="" BRIDGE_AFFINITY=... BRIDGE_SCHED=... \
  /work/merge1648-smoke/bridge sched why sid:smoke \
  -config /work/merge1648-smoke/unicom-backends.json -agent pi -pin agent
```
Config had one backend named `unicom-win` on a real localhost HTTP health server; `-pin agent` is the legacy alias. Result verbatim (excerpt):
```text
key:        sid:smoke
agent:      pi (class=pi)
pin:        "agent"
would be:   remote / unicom-win
reason:     pin:unicom-win
backend unicom-win   ok=true sessions=0/4 mem_avail=6000MB ... can_pi=true
        resident ready：健康探活通过，槽位 0/4，load1 0.10，可用内存 6000MB
UNICOM_SMOKE_RC=0
```
This is a real CLI launch plus real router/sched health/placement path; unicom relay probe was UNKNOWN in the source settlement and is not claimed as PASS.

### Module smoke 7871: branch naming classify + SLA shadow DB (real binary + SQLite write)

Commands and rc verbatim:
```text
/work/merge1648-smoke/bridge branch classify fix/topic-20261222 feat/x-20261222-r2
fix/topic-20261222: type=fix slug=topic date=20261222 valid=true legacy=false reason=ok
feat/x-20261222-r2: type=feat slug=x date=20261222 valid=true legacy=false reason=ok
BRANCH_CLASSIFY_RC=0

/work/merge1648-smoke/bridge branch classify investigate/x-20261222
investigate/x-20261222: type=investigate slug=x date=20261222 valid=false legacy=true reason=legacy-deprecated
BRANCH_CLASSIFY_LEGACY_RC=3

/work/merge1648-smoke/bridge branch sla -branch fix/topic-20261222 \
  -events /work/merge1648-smoke/branch/merged.jsonl \
  -now 2026-12-22T03:00:01Z -record -db /work/merge1648-smoke/branch/shadow.db
recorded: db=/work/merge1648-smoke/branch/shadow.db events=2 inserted=2 metric_inserted=true
branch: fix/topic-20261222
state: overdue
reason: merged-not-deleted-over-2h
anchor: merged at 2026-12-22T01:00:00Z (source fixture)
age: 2h0m1s
events: 2
BRANCH_SLA_RECORD1_RC=12

# same command repeated
recorded: db=/work/merge1648-smoke/branch/shadow.db events=2 inserted=0 metric_inserted=false
branch: fix/topic-20261222
state: overdue
reason: merged-not-deleted-over-2h
anchor: merged at 2026-12-22T01:00:00Z (source fixture)
age: 2h0m1s
events: 2
BRANCH_SLA_RECORD2_RC=12
```
Shows closed-set classify, legacy detection, real JSONL event-time SLA, real SQLite migration/table write, and append-only idempotency on second write.

### Module smoke 7878: trunk gate / train form / shadow lander (real binary + real gate script)

Fixture repo with executable `gate.sh` producing PASS/RED/UNKNOWN; commands and rc verbatim:
```text
/work/merge1648-smoke/bridge trunk gate -repo /work/merge1648-smoke/trunk-repo \
  -main-ref refs/heads/main -name smoke/repo \
  -change a=fix/a -change b=fix/b -gate ./gate.sh -db /work/merge1648-smoke/trunk-gate.db
TRUNK_GATE=GREEN
TRUNK_RUNNER=merge-gate
TRUNK_DECISION=denied
TRUNK_DECISION_MODE=shadow
TRUNK_DECISION_CODE=land-disabled
TRUNK_PUSHED=false
TRUNK_GREEN_RC=0

... -change bad=fix/bad ...
TRUNK_GATE=RED
TRUNK_RED_RC=1

... -change unk=fix/unknown ...
TRUNK_GATE=UNKNOWN
TRUNK_UNKNOWN_RC=2

TRUNK_LAND_ENABLED=1 ... -change a=fix/a -change b=fix/b ...
TRUNK_GATE=GREEN
TRUNK_RUNNER=cache
TRUNK_DECISION=would-land
TRUNK_DECISION_MODE=shadow
TRUNK_PUSHED=false
TRUNK_CACHE_RC=0
```
Real merged tree gate via real binary + real `scripts/merge-gate.sh` on an isolated local clone of the merged head:
```text
MERGE_GATE_CACHE_DIR="$(go env GOCACHE)" MERGE_GATE_TIMEOUT=15m TRUNK_LAND_ENABLED=1 \
  /work/merge1648-smoke/bridge trunk gate \
  -repo /work/merge1648-smoke/realrepo -main-ref refs/heads/main \
  -name stickland1101/bridge -change smoke=fix/smoke \
  -gate scripts/merge-gate.sh -db /work/merge1648-smoke/trunk-real.db
TRUNK_GATE=GREEN
TRUNK_RUNNER=merge-gate
TRUNK_TREE=52a55058cb958e0b6f00a7f968ba49561469d550
TRUNK_PARENT=9a2079731238442fd6d25e08ca5458264ddad63c
TRUNK_DECISION=would-land
TRUNK_DECISION_MODE=shadow
TRUNK_PUSHED=false
TRUNK_REAL_GATE_RC=0
```
No push to main/beta was performed by the lander; `TRUNK_PUSHED=false` and shadow mode are explicit.

## Registration surface item-by-item

| Surface | #7868 unicom alias | #7871 branch naming/SLA | #7878 trunk queue gate |
| --- | --- | --- | --- |
| registry | `docs/lifecycle-registry.md` row `backend-name-unicom-alias` (dual-write, owner=router, expires=2027-01-04) | migration registered via `internal/bridgedb` `init()` timestamp id `20261222071242_branch_events_sla`; no external registry | no new external registry; uses additive `gate_runs`/`branch_refs` migration `20261222000000_trunk_queue_gate` |
| env / config | no new env; alias constants in `internal/backendname`; `backends.json` accepts old spellings, new writes canonical | no new env; existing `BRIDGE_*` behavior unchanged | reads new `TRUNK_LAND_ENABLED` and `TRUNK_LAND_REAL`; both default off; no existing env default changed |
| schema / DB | `relay_agents` columns unchanged, no migration; unique key canonicalized before write | `branch_events` + `branch_sla_metrics` + 6 indexes; `branchEventsSchemaVersion=16`, `CurrentSchemaVersion=17` after merge; registered in `requiredSchemaTables`/`requiredSchemaIndexes`, `schema_v13_test`, `schema_v9_test` | `gate_runs` + `branch_refs` + indexes; `trunkQueueGateSchemaVersion=17`, `CurrentSchemaVersion=17`; registered in verify list/tests; single source of truth, no JSON/legacy mirror |
| CLI / entrypoint | alias-aware sched/router/preflight/dash/acp-remote/DB consumers; existing `sched why` key path | `bridge branch classify`, `bridge branch sla [-record -db]`; exit codes 0/3 and 0/10/11/12/13/14/1/2 | `bridge trunk gate`, `bridge trunk form`; exit codes 0 GREEN / 1 RED / 2 UNKNOWN / 3 usage/config |
| double-write / shadow | only canonical writable; old names read-only; `BACKEND-NAME-CONFLICT action=keep-all exit=2027-01-04` | shadow only; `-record` appends events/metrics; no production producer/writer and no deletion path | shadow land only; `TRUNK_LAND_ENABLED`/`TRUNK_LAND_REAL` off by default; `TRUNK_DECISION_MODE=shadow`, `TRUNK_PUSHED=false` |
| deployment / switch | no deploy; no production `backends.json` change | no deploy; no broker/keeper/dash cutover | no deploy; no online switch flip; no main push |
| conflict surface | lifecycle row + conflict log; keeps all spellings until exit date | documented 7856 `branch_events` and 7857 `branch_metrics` reconciliation needs | documented 7860/7861 path non-overlap; gate evidence only in DB |

## Conflict cross-check with 7860/7861/7866/7870/7873/7874/7876/7877/7886/7891

Checked remote branch names and local/git history at merge time:
- `git ls-remote origin 'refs/heads/*'` had no branch names matching PR IDs 7860/7861/7866/7870/7873/7874/7876/7877/7886/7891 (only incidental hex-digit matches inside unrelated branch commit hashes; not these branches).
- Commit history contains pre-existing commit `7877cd6d fix(credtools): install broker git rewrite during cred install` (memory/cred-install rewrite), not an open branch overlapping this batch's paths.
- Actual overlapping in-repo surfaces were cross-checked explicitly:
  - #7880 `train_changes` (beta already has `trainChangesSchemaVersion=15`): preserved at 15; new branches take 16/17.
  - #7859 trunk gate schema checkpoint (`gate_runs`/`branch_refs`): integrated as `trunkQueueGateSchemaVersion=17`; no DDL/checksum rewrite of source identity.
  - #7856 `branch_events` naming and #7857 `branch_metrics`: noted as PLAN reconciliation debt; no duplicate table created in this batch.
- `#7868` conflict surface with other backend-name lanes is the alias table/lifecycle exit row, not a file collision in this batch.

## Shadow exit item-by-item

| Shadow / compatibility surface | Exit condition / owner | Current state |
| --- | --- | --- |
| unicom aliases `agent` / `unicom-win` -> `unicom` | owner=router; expires `2027-01-04`; delete alias table + conflict warning after `backends.json`/routing/dash/DB all read `unicom` | Shadow/dual-read compatibility active; canonical is only writable identity; lifecycle row evidence present; no production config changed |
| `relay_agents` DB mirror vs relay-status JSON | dual-write until alias exit `2027-01-04`; relay-status JSON remains raw authoritative source | No schema change; canonical write path in place |
| branch SLA/naming shadow (`branch_events`, `branch_sla_metrics`, CLI verdicts) | shadow-only; no deletion authority. Exit requires separate production event producer + deletion capability + keeper rules | No production producer; `-record` explicit CLI shadow write only; missing events => UNKNOWN (rc 14), not PASS |
| `branch_events` vs #7856 / `branch_sla_metrics` vs #7857 | reconcile unique table/view and kind vocabulary before any dual-write; track in PLAN | Recorded as debt; no automatic deletion or production write |
| trunk gate cache / shadow lander (`gate_runs`, `branch_refs`, `TRUNK_LAND_ENABLED`, `TRUNK_LAND_REAL`) | both switches default off; real fast-forward requires dual switch + ops runbook + bad-image rollback drill + credbroker land route; RED/UNKNOWN never cached as GREEN | `TRUNK_DECISION_MODE=shadow`, `TRUNK_PUSHED=false` verified in smokes; GREEN cache only for exact tree; lock released after command |
| source branch deletion / merge cleanup | delete source branches only after merge verified; broker may refuse | Attempt result recorded in final operations section below |

## 全流程 (all-process)

### Resources touched

- Git object store and worktree `/work/merge1648-work` (isolated linked worktree; `/work/bridge` polluted state from other lanes not committed).
- Remote refs: task branch `refs/heads/fix/merge-bridge-batch-20261222-1648` (checkpoints + settlement), source refs for 7868/7871/7878, final one-time `refs/heads/beta`.
- Local SQLite smoke DBs `/work/merge1648-smoke/branch/shadow.db`, `/work/merge1648-smoke/trunk-gate.db`, `/work/merge1648-smoke/trunk-real.db`; schema ledger `schema_migrations`, tables `branch_events`, `branch_sla_metrics`, `gate_runs`, `branch_refs`.
- Real binary `/work/merge1648-smoke/bridge` and real gate script `scripts/merge-gate.sh` (plus fixture localhost health server for `sched why`).
- Reports/docs/lifecycle registry entry from merged branches; this settlement report.
- Control-plane lane inbox via `lane_notify` lane id `merge-bridge-batch-20261222-1648`, trace `5263eb24`.
- Credential capability broker only for git fetch/push; no credential value copied or logged.

### If a resource is missing / failure behavior

- Gate0 hostname wrong or `/work` missing: BLOCKED + `lane_notify` blocked + zero writes (not triggered; both checked each lease).
- Worktree missing (session migration): re-fetch checkpoint from remote task branch and `git worktree add --detach` (done twice; no pushed commit lost).
- Source ref missing: fetch explicit ref from broker remote; fail MERGE if head differs/missing (all three fetched and verified).
- DB missing: bridgedb creates/migrates; DB unwritable -> CLI error; branch SLA missing events -> UNKNOWN rc 14; trunk gate missing/invalid repo/ref/gate script -> UNKNOWN/config rc 2/3, never PASS.
- Branch lock held by another train: trunk gate returns UNKNOWN/rc 3 with zero write; no force unlock.
- Source branch deletion refused: record broker refusal honestly, do not force-delete.
- Main/beta remote push capability: broker-only; beta push exactly once after branch/marker verification.

### PLAN debts

1. Reconcile #7856 `branch_events` shape/kind vocabulary and #7857 `branch_metrics` vs `branch_sla_metrics`; decide single metric table or view before production dual-write.
2. Wire production branch event producers (broker/keeper/dash) with auditable event timestamps; sync keeper-instructions patch; add separate deletion authority/capability before any automatic cleanup.
3. Wire credbroker `POST /v1/land` route/auth fixture; wire reconciler-driven train/gate triggers, RED branch kick, and shadow-vs-beta reconciliation metrics.
4. Enable real trunk fast-forward only after dual-switch runbook, bad-image rollback drill, and branch_refs periodic refresh.
5. Unicom: probe real codeg/unicom relay and installed-cache before changing `-backend`/restoring `backends.json`; keep relay_agents dual-write until 2027-01-04 then delete alias table/conflict warning.
6. Session migration resilience: snapshot/restore should cover non-main linked worktrees and `/work/merge1648-smoke` evidence; until then continue frequent remote checkpoints.
7. Complete full `go test ./...` on a stable long-lived lease (only targeted packages + whole-tree gate + real-binary smokes completed across migrations).

## 新问题

1. **Gateway session migration occurred twice** and each time removed the isolated linked worktree and `/tmp`/local smoke artifacts; recovered both times from the remote checkpoint (`9e89ae6a` first, `9a207973` second). No pushed commit lost; smoke evidence above is from the exact merged tree before the report-only commit.
2. **#7878 unique commit count is 4**, not 3: `e40d3733`, `0d0b24d7`, `101fb1a5`, `aaac21ef`. Reported honestly; source tip still matched `aaac21ef`.
3. **Schema high-water renumbering after merge**: `train_changes=15` retained from beta, `branch_events=16`, `trunk_queue_gate=17`, `CurrentSchemaVersion=17`. Required semantic updates to `schema_v13_test.go`, `schema_v9_test.go`, `schema_verify.go`, `store.go`, and the hard-pinned branch_events test assertion (failure-first `schema=17 want 16`).
4. **Concurrent pollution in `/work/bridge`**: other lanes left modified/untracked files and `.bridge-preserve/`; avoided by doing all work in `/work/merge1648-work`; did not touch/commit `.bridge-preserve/`.
5. **`lane_notify` rejected a slash-containing lane id** earlier (uses `merge-bridge-batch-20261222-1648` without slashes); subsequent notifications succeeded.
6. **`go vet ./...` initially exceeded a 300s tool timeout on a cold cache**; resolved by using the warm Go build cache + `MERGE_GATE_TIMEOUT=15m` via `scripts/merge-gate.sh`, resulting in BUILD_RC=0/VET_RC=0/MERGE_GATE=PASS.
7. **Full `go test ./...` and combined cmd/bridge suite were interrupted by session migrations**; not claimed as PASS. `internal/bridgedb` full package rc=0 and related package tests passed on the merged content; whole-tree build/vet and all three real-binary smokes passed.

## Source branch deletion and final pushes

Source-branch deletion attempts (after all three source tips verified as ancestors of the merged task head):

```text
$ git push origin --delete fix/unicom-backend-align-20261222
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_unicom-backend-align-20261222_RC=1

$ git push origin --delete fix/branch-naming-sla-r2-20261222
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_branch-naming-sla-r2-20261222_RC=1

$ git push origin --delete fix/trunk-queue-gate2-20261222
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_trunk-queue-gate2-20261222_RC=1
```

Result: broker/push credential refused all three source-branch deletions with HTTP 403. Recorded honestly; no force deletion and no credential workaround attempted. Source branches remain for human/PR cleanup.

Task branch was pushed as checkpoint(s) during the batch and again with this settlement report. Beta push is the single final operation after this commit; its post-merge head is reported to the control plane/PR body via the final `lane_notify` and response, not embedded in this commit (which would require a second beta push to include its own hash).

MERGE-BRIDGE-BATCH-1648-DONE
