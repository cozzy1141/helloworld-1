# Merge bridge next 1103 (20261223)

- Marker: `MERGE-BRIDGE-NEXT-1103-DONE`
- Lane: `fix/merge-bridge-next-1103-20261223`
- Repo: `bridge`; target: `beta` only (`main` never pushed)
- Isolated checkout: `/tmp/lane-1103-d23fd13a` (fresh clone through the broker rewrite)
- Beta at lane start: `a76d2d86593108e47b72959028858d3b84d410e5` (keeper 11:06 value, re-checked by own `ls-remote`)
- Main at lane start: `02af4fc3906491071951aaa20bddd9a6ffafc338` (recorded, untouched)
- Merge-batch 8230 had already advanced beta to `a76d2d8`, so this batch is based on that head.

## Gate0

| Check | Evidence | Verdict |
| --- | --- | --- |
| Control-plane host | hostname `d8301bfe7991` (executor container, not `hcss-ecs-47d5`) | PASS (not BLOCKED) |
| `/work` | `/work` exists; `/work/bridge` is the control-plane checkout | PASS |
| Disk | `df -h /work /tmp` -> overlay 108G total, 107G available | PASS (>= 20G) |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` | PASS |
| insteadOf | rewrites present for `https://github.com/`, `git@github.com:`, `https://cnb.cool/`, `git@cnb.cool:` | PASS |
| Credential helper | `credential.helper=!cred-git-helper` | PASS |
| Isolation | fresh clone `/tmp/lane-1103-d23fd13a`; no writes to `/work/bridge` | PASS |
| Credentials | broker rewrite + helper only; no token printed in this report, logs or commits | PASS |

## Source branch verification

Heads were read with `git ls-remote` before fetching. Beta was `a76d2d86`; all three heads differ from beta and each has unique commits. Marker and smoke section were checked in each branch's own settlement report.

| Source branch | ls-remote head | Head != beta | Unique commits vs beta | Marker / smoke section | Conflict prediction | Decision |
| --- | --- | --- | --- | --- | --- | --- |
| `fix/tempkey-s3-verify-next-0948-20261223` (8228) | `abe1d5cee06f53e1a70b2fba15efcc614573fcf9` | yes | 17 | `TEMPKEY-S3-VERIFY-NEXT-0948-DONE`; smoke section present | **CONFLICT** `internal/bridgedb/schema_verify.go` (`merge-tree` rc=1; rechecked against merged HEAD, still rc=1) | **SKIPPED**, branch preserved, no hard resolution |
| `fix/cred-max-next-1003-20261223` (8231) | `36cc15020f14b063f147a4ea93367c830f94cc0b` | yes | 4 | `CRED-MAX-NEXT-1003-DONE`; smoke section present | clean (`merge-tree` rc=0) | **MERGED** as `4f181027` |
| `fix/disk-p0-next-1018-20261223` (8235) | `df1c0f1dca9aaa94beab2971101592bd61862f08` | yes | 7 | `DISK-P0-NEXT-1018-DONE`; smoke section present | clean (`merge-tree` rc=0; multiple merge bases handled by ort) | **MERGED** as `f837d7dc` |

Both merged branches were merged sequentially with `--no-ff`; the second merge was clean after the first. No semantic conflict was observed in the merged tree. The skipped tempkey branch was not merged, so its code and smoke are not part of this tree.

Merged tree head before the settlement report commit: `f837d7dc`.

## Whole-tree gate

| Command | rc | Result |
| --- | --- | --- |
| `go build ./...` | 0 | PASS |
| `go vet ./...` | 0 | PASS |
| `go test -count=1 ./...` (GOMAXPROCS=2) | 0 | PASS; every package `ok`, no `FAIL` in `/tmp/lane-1103-gotest.log` |
| `git diff --check origin/beta..HEAD` | 0 | PASS |
| `gofmt -l internal cmd` | 0 | 5 pre-existing files listed (`internal/executorlink/*`, `internal/sessionclient/*`, `cmd/bridge/executorlink.go`); all unchanged versus beta, not introduced here |

## Smoke (real module start / real key path, not unit/build/vet only)

### Cred MAX truth and lease renewal (8231)

- Module: `scripts/smoke-cred-lease-renew.sh` (real `cred-broker` + real `cred-lease watcher` on a loopback admin socket; synthetic upstream token, no production secret).
- Command: `bash scripts/smoke-cred-lease-renew.sh`
- rc: `0`
- Key output (verbatim):

```
smoke bootstrap expires=2026-12-23T03:25:24Z max_expires=2026-12-23T03:38:54Z
smoke renewed expires=2026-12-23T03:25:54Z max_expires=2026-12-23T03:38:54Z (MAX unchanged)
smoke broker_audit cap_renew_rows=1
SMOKE_RC=0
```

- Supporting real tests: `python3 deploy/test_cred_max_truth.py` rc=0 (`Ran 4 tests ... OK`); `python3 deploy/test_cred_lease_autostart.py` rc=0 (`Ran 2 tests ... OK`).

### Disk retention watermark projection (8235)

- Module: `deploy/disk-retention.py` (real module run against an isolated temp tree with 6 x 4096B session backups; policy keeps 3).
- Command: the report's exact temp-tree recipe, then:

```
python3 deploy/disk-retention.py --root "$D/tree" --index "$D/idx.jsonl" \
  --lock "$D/lock" --state "$D/state.json" --heartbeat "$D/hb.json" \
  --shadow-records "$D/shadow.json" --lane-inbox-root "$D/inbox" \
  --disk-free-gib 5.0 --now "$(date +%s)"
```

- rc: `0`
- Key output (verbatim projection line):

```
{"blockers": ["insufficient-reclaimable", "missing-roots", "apply-not-requested"], "cap_bytes": 2147483648, "deficit_to_low_bytes": 4831838208, "event": "watermark_projection", "free_bytes": 5368709120, "next_round_required": true, "planned_reclaim_bytes": 12288, "projected_free_bytes": 5368721408, "reclaimable_this_round_bytes": 12288, "rounds_to_low": 3, "state": "deficit"}
```

  Summary fields (verbatim fragments): `"actions": 3`, `"event": "summary"`, `"mode": "dry-run"`, `"reclaimed_bytes": 12288`, `"watermark_projection": {... "planned_reclaim_bytes": 12288 ... "rounds_to_low": 3 ...}`. Three `item` rows were `delete-backup` at 4096B each and three were protected/skipped.

- Supporting real tests, all rc=0:
  - `python3 deploy/test_disk_retention.py` -> `Ran 23 tests ... OK`
  - `python3 deploy/test_disk_retention_apply_gate.py` -> `Ran 5 tests ... OK`
  - `python3 deploy/test_disk_retention_cron_install.py` -> `Ran 13 tests ... OK`
  - `python3 deploy/test_disk_retention_apply_r2.py` -> `Ran 6 tests ... OK`
  - `python3 deploy/test_retention_apply_prod.py` -> `Ran 8 tests ... OK`
  - `python3 deploy/test_session_git_prune_acceptance.py` -> `Ran 1 test ... OK`
- Registry validator: `python3 scripts/validate-lifecycle-registry.py` rc=0 -> `GREEN registry=docs/lifecycle-registry.md rows=111 cap=42 dead-code=7 dual-write=15 kill-switch=24 shadow=15 workaround=8`

## Registration surface

- **Registry**: `docs/lifecycle-registry.md` adds two rows from 8231: `BRIDGE_CRED_WINDOW_SOURCE` (auto) and `BRIDGE_CRED_LEASE_AUTOSTART` (unset/on). Validator is GREEN with 111 rows (above).
- **Env**: the same two variables; `deploy/systemd/deploy-agent.env.example` documents them (`auto|env|broker`, `0` restores first-enable opt-in). No other new environment contract in the merged branches.
- **Dual-write surface**: none added. `deploy/disk-retention.py` remains the sole destructive retention writer, writing its own state/heartbeat/shadow records in-process; the cred changes only gate/auto-start the lease watcher and do not write the credential store.
- **Conflict surface**: 8228 skipped on `internal/bridgedb/schema_verify.go` (content conflict, also auto-merging `schema_v9_test.go`); 8231 and 8235 merged cleanly in sequence. No unresolved conflict is present in the merged tree.
- **Schema**: none. No migration, table, index or column change in the merged branches (`git diff --name-only origin/beta..HEAD | rg -i 'schema|migrat|\.sql'` -> none). The skipped 8228 branch did touch schema files, but was not merged.

## Full process section

- **Resources**: broker remote + `credential.helper`/insteadOf (present), Go 1.27.5 toolchain, Python 3, >=20G disk (107G available), reachable `beta` and three source refs, and push capability for the lane's own fix branch.
- **If a resource is missing**: stop with BLOCKED/UNKNOWN, make zero writes, and `lane_notify`; never clone GitHub anonymously or forge/force a ref. Deletion capability is missing by policy (403), so the branches are kept and handed off instead of forced.
- **Whole-tree gate**: `go build ./...` rc=0, `go vet ./...` rc=0, `go test -count=1 ./...` rc=0 (see table). Python module tests and the two real smokes are listed above.
- **Scope**: no control-plane file write, no production apply, no `main` push. The only production-tree write is the one-time beta fast-forward described below.

## Branch deletion attempt

Attempted with the supported path after pushing the lane fix branch (never forced):

```
bridge branch cleanup -dir . -source <branch> \
  -merged-into refs/heads/fix/merge-bridge-next-1103-20261223 -json
```

| Source branch | merged | Result | Tip before/after |
| --- | --- | --- | --- |
| `fix/cred-max-next-1003-20261223` | true | `pending-delete-denied`, HTTP 403, rc=4, branch remains | `36cc1502` / `36cc1502` |
| `fix/disk-p0-next-1018-20261223` | true | `pending-delete-denied`, HTTP 403, rc=4, branch remains | `df1c0f1d` / `df1c0f1d` |

Both returned `denial_code=delete-denied` with `error: RPC failed; HTTP 403 ... send-pack: unexpected disconnect ... Everything up-to-date`. Markers `BRANCH-DELETE-PENDING refs/heads/<branch> code=delete-denied` are handed off to control-plane cleanup. The skipped `fix/tempkey-s3-verify-next-0948-20261223` was not merged and was not proposed for deletion.

## New issues

1. **8228 conflicts with beta** in `internal/bridgedb/schema_verify.go`; it was skipped, not force-resolved. It needs a rebase/conflict-resolution lane before it can join beta.
2. **Source-branch deletion is unavailable** (HTTP 403, `delete-denied`); both merged branches remain and need control-plane cleanup.
3. **Production continuity remains UNKNOWN, not PASS**: 8231's live renewal continuity and 8235's production disk apply/reclaim are not proven by this merge. Their own reports keep those as UNKNOWN.
4. **`/tmp` lane pointer collision**: another process replaced `/tmp/lane-1103-dir` with a `colab-lab` clone while this lane was running. The bridge clone `/tmp/lane-1103-d23fd13a` was intact; this lane switched to `/tmp/lane-1103-bridge-dir`. No repo writes were lost, but shared `/tmp` naming should be lane-unique.
5. **Pre-existing gofmt drift** in 5 files (unchanged versus beta); recorded, not fixed in a merge lane.

## Beta push

After the settlement report commit, this lane pushes its fix branch and, once, fast-forwards `beta` from `a76d2d8` to that same commit. Beta is re-checked with `git ls-remote` immediately before the push; if it has moved, the push is abandoned instead of forced. `main` is not touched. The pushed heads are verified with `git ls-remote --heads origin beta fix/merge-bridge-next-1103-20261223` and recorded in `lane_notify` done.

MERGE-BRIDGE-NEXT-1103-DONE
