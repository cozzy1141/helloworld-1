# relay-keepersnap rebase onto beta（2026-12-22）

Lane: `fix/relay-keepersnap-rebase-beta-20261222`
Marker: `RELAY-KEEPERSNAP-REBASE-BETA-DONE`

- Beta baseline (start-of-work `ls-remote`): `ea2d3d7a0d556e9bfc79392f667b5f140f3518d0`
- Source (7766): `fix/relay-keepersnap-union-20261222@002e5463472d04343ab6924816176bdd726b3700`
- Worktree: `/work/wt-relay-keepersnap-rebase-beta-20261222`
- Scope: only this branch is pushed. `beta`/`main` are not merged and nothing is
  deployed. The beta baseline is fixed at the start-of-work head; later beta
  movement is deliberately not chased.

## 1. Gate0

| Check | Result |
|---|---|
| Hostname | `1b9f38729f53`, not control-plane `hcss-ecs-47d5` |
| `/work` | exists; target `/work/bridge` is a git repo |
| Remote | `code.stickland.top/.../stickland1101/bridge.git`; `url.*.insteadOf` rewrites GitHub -> broker |
| Disk | overlay 108G, 101G available (7% used) |
| Credentials | broker capability only; no credential value read, logged, or committed |

## 2. Rebase and conflict resolution

`git rebase ea2d3d7a0d556e9bfc79392f667b5f140f3518d0` replayed the 8 union
branch commits. The only conflict was `internal/keepersnap/keepersnap.go`
(relay-agents commit `c909025d`), in `Snapshot` fields and `Collect` around the
supply/relay block. Both sides were kept:

- Beta stale-supply check (`hasSupplyAlert` + `addErr`) remains at lines 268-276.
- Union `DiskAlertStatusPath` / `diskalert.ReadConfig` fallback-channel read
  remains at lines 50-55, 145-150, 250-259.
- Union `Snapshot.DiskAlert` + `Snapshot.RelayAgents` fields both remain.
- Shared `nowMS` feeds both `collectSupply` and `supplyread.ReadRelayAgents`
  (lines 263, 278-284).

Grep evidence:

```text
internal/keepersnap/keepersnap.go:116:	DiskAlert   diskalert.Status              `json:"disk_alert"`
internal/keepersnap/keepersnap.go:118:	RelayAgents supplyread.RelayAgentsSummary `json:"relay_agents"`
internal/keepersnap/keepersnap.go:263:	nowMS := cfg.Now().UnixMilli()
internal/keepersnap/keepersnap.go:268:	// A stale watermark with no open stale alert is the silent failure this
internal/keepersnap/keepersnap.go:279:	ra, raErr := supplyread.ReadRelayAgents(context.Background(), cfg.BridgeDBPath, nowMS, supplyread.DefaultRelayMaxAgeMS)
```

## 3. Lifecycle registry rows

Added two independent dual-write/exit rows to `docs/lifecycle-registry.md`:

- `disk-alert-lane-inbox` (owner `retention`, expires `2027-01-04`):
  lane-inbox `disk-watermark-alerts` is primary alert truth written by governor
  and disk-retention, read-only consumed by `internal/diskalert`; cutover/exit
  after one writer owns critical alerts and lane freshness is observed.
- `disk-alert-status-file-fallback` (owner `retention`, expires `2027-01-04`):
  status JSON fallback only on lane write failure (`alert_fallback` /
  `alert_recovery_fallback`), reconciled with lane where newer lane wins;
  cutover/exit after lane blocked/recovered covers the review window without
  fallback, otherwise remove the fallback path.

Validation:

```text
$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=95 cap=41 dead-code=7 dual-write=13 kill-switch=13 shadow=13 workaround=8
REGISTRY_RC=0
```

## 4. Build, vet, tests

Commands run in `/work/wt-relay-keepersnap-rebase-beta-20261222`:

```text
$ go build ./...
BUILD_RC=0
$ go vet ./...
VET_RC=0
```

```text
$ go test ./internal/keepersnap ./internal/diskalert ./internal/supplyread ./internal/bridgedb
ok  	github.com/stickland1101/bridge/internal/keepersnap	0.570s
ok  	github.com/stickland1101/bridge/internal/diskalert	0.061s
ok  	github.com/stickland1101/bridge/internal/supplyread	0.627s
ok  	github.com/stickland1101/bridge/internal/bridgedb	18.013s
TEST_CORE_RC=0
```

```text
$ go test ./cmd/bridge ./internal/dash ./internal/laneinbox
ok  	github.com/stickland1101/bridge/cmd/bridge	72.521s
ok  	github.com/stickland1101/bridge/internal/dash	36.741s
ok  	github.com/stickland1101/bridge/internal/laneinbox	0.027s
TEST_UI_RC=0
```

## 5. Cold-start smoke (real CLI / key path / real call)

### relay_agents real rows

Module: `bridge db collect-dash` -> unified DB `relay_agents` rows ->
`bridge snapshot` -> `keepersnap.Collect` -> `supplyread.ReadRelayAgents`.

Command: `bash scripts/relay-agents-realrows-coldstart-smoke.sh`

```text
fixture_work=/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW
db_before=ABSENT
collect_round_1_rc=0
target=/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/state/bridge.db components=0 leases=0 sessions=0 events=0 telemetry=0 skipped=components:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-backends.json,leases:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-leases.json,colab-leases:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-colab-lease.json,kaggle-leases:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-kaggle-lease.json,modelscope-leases:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-modelscope-lease.json,modelscope-ai-leases:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-modelscope-ai-lease.json,sessions:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-sessions.jsonl,events:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-sessions.jsonl
count relay_groups=3
count relay_agents=5
count pool_watermark=3
row relay_agents=('colab-a', 'online', 1797902908000, '{"pool":"colab","by_pool":"colab","observed_at_ms":1797902908000,"freshness":"fresh"}')
row relay_agents=('colab-b', 'online', 1797902908000, '{"pool":"colab","by_pool":"colab","observed_at_ms":1797902908000,"freshness":"fresh"}')
row relay_agents=('kaggle-a', 'online', 1797902908000, '{"pool":"kaggle","by_pool":"kaggle","observed_at_ms":1797902908000,"freshness":"fresh"}')
row relay_agents=('local-a', 'online', 1797902908000, '{"pool":"resident","by_pool":"resident","observed_at_ms":1797902908000,"freshness":"fresh"}')
row relay_agents=('local-b', 'online', 1797902908000, '{"pool":"resident","by_pool":"resident","observed_at_ms":1797902908000,"freshness":"fresh"}')
relay_agents_by_pool={"colab": 2, "kaggle": 1, "resident": 2}
reader relay_agents={"age_s": 1, "by_pool": {"colab": 2, "kaggle": 1, "resident": 2}, "observed_at_ms": 1797902908000, "pools": {"colab": {"age_s": 1, "count": 2, "observed_at_ms": 1797902908000, "status": "ok"}, "kaggle": {"age_s": 1, "count": 1, "observed_at_ms": 1797902908000, "status": "ok"}, "resident": {"age_s": 1, "count": 2, "observed_at_ms": 1797902908000, "status": "ok"}}, "status": "ok", "total": 5}
collect_round_2_rc=0
target=/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/state/bridge.db components=0 leases=0 sessions=0 events=0 telemetry=0 skipped=components:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-backends.json,leases:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-leases.json,colab-leases:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-colab-lease.json,kaggle-leases:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-kaggle-lease.json,modelscope-leases:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-modelscope-lease.json,modelscope-ai-leases:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-modelscope-ai-lease.json,sessions:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-sessions.jsonl,events:/tmp/.pi/agent/sessions/tmp/relay-agents-realrows.gsQZeW/missing-sessions.jsonl
count_after_restart relay_groups=3
count_after_restart relay_agents=5
count_after_restart pool_watermark=6
stale_reader relay_agents={"age_s": 1800, "observed_at_ms": 1797901109000, "pools": {"colab": {"age_s": 1800, "observed_at_ms": 1797901109000, "status": "stale"}, "kaggle": {"age_s": 1800, "observed_at_ms": 1797901109000, "status": "stale"}, "resident": {"age_s": 1800, "observed_at_ms": 1797901109000, "status": "stale"}}, "status": "stale"}
prune_dry={"cutoff_ms": 1797902609476, "deleted": 5, "dry_run": true, "matched": 5, "max_age_ms": 300000, "remaining": 5}
prune_real={"cutoff_ms": 1797902609537, "deleted": 5, "matched": 5, "max_age_ms": 300000, "remaining": 0}
post_prune_reader={"status": "no_data"}
missing_prune_db=true
RESULT=PASS relay_agents_realrows_coldstart
relay_smoke_rc=0
```

### disk alert multiwriter

Module: `bridge snapshot` -> `keepersnap.Collect` ->
`diskalert.ReadConfig` -> lane/status-file reconciliation.

Command: `bash scripts/acceptance/disk-alert-multiwriter-20261222/smoke.sh`

```text
build_rc=0
case=multiwriter-status-done snapshot_rc=0
case=multiwriter-status-done state=critical source=lane-inbox fallback=None reconciled=None latest_seq=2 marker=DISK-WATERMARK-CRITICAL-ALERT
assert_rc=0
case=multiwriter-status-done assert_rc=0
case=same-writer-recovery-fallback snapshot_rc=0
case=same-writer-recovery-fallback state=ok source=status-file-recovery fallback=None reconciled=True latest_seq=1 marker=DISK-WATERMARK-RECOVERED
assert_rc=0
case=same-writer-recovery-fallback assert_rc=0
SMOKE_RC=0
disk_smoke_rc=0
```

## 6. 全流程

| Resource | This round | If missing/unreadable |
|---|---|---|
| `/work/bridge` | Gate0 read-only checks; existing worktrees untouched | Do not overwrite another lane; use isolated worktree |
| `/work/wt-relay-keepersnap-rebase-beta-20261222` | isolated worktree for rebase and verification | recreate from named source head; still unreachable -> blocked zero-write |
| `origin/fix/relay-keepersnap-rebase-beta-20261222` | checkpoint and final report pushed from this branch only | check `insteadOf`; if broker still unreachable -> blocked zero-write |
| `internal/keepersnap/keepersnap.go` | semantic union of beta stale-supply check and union disk/relay additions | unresolved conflict -> no done marker |
| `docs/lifecycle-registry.md` | added independent disk-alert lane and status-file fallback rows | validator red -> fix before done |
| disk-watermark-alerts lane-inbox | read-only smoke/consumer evidence | missing -> `unknown`/`no_data`, never synthetic 0 |
| disk watermark status file | read-only fallback reconciliation | missing -> lane-only; corrupt -> error while retaining lane truth |
| unified DB relay tables | real-row cold-start smoke + stale/prune checks | missing/stale -> `no_data`/`stale`/UNKNOWN, no counts |
| production `beta`/`main`/deploy | untouched | out of scope; this lane only pushes its own branch |

PLAN: no standalone PLAN file exists in this repo; no new unpaid debt was added.
Residual fallback/cutover contracts are registered in `docs/lifecycle-registry.md`
with owner `retention` and expiry `2027-01-04`.

## 7. 新问题

No blocking new issue. The beta baseline used was the start-of-work `ls-remote`
head `ea2d3d7a0d556e9bfc79392f667b5f140f3518d0`; later beta movement was not
chased. No `--no-filter` / `--unshallow` / `--find-object` / bulk blob compare
was used, and no credential value was accessed, logged, or committed.
