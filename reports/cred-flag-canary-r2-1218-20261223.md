# cred direct-fetch flag canary R2 (lane 1218): acceptance fixture + downlink caliber settlement

- Branch: `fix/cred-flag-canary-r2-1218-20261223`
- Marker: `CRED-FLAG-CANARY-R2-1218-DONE`
- Base: `origin/beta@75851e6` (`settle(merge-bridge-next-1133): merge 8238 into beta`)
- Status: **settled pending merge**; the production canary is **UNKNOWN**, not PASS.
- Production flag/config change: **none**. The flag stays off and the nft
  throttle table is untouched.
- Credential MAX truth at preparation time: `2026-12-23T09:17:54Z`
  (`17:17:54` CST). This is a lease expiry, not a secret.

## 1. Gate0 / isolation

- Host has `/work` and the repo is `/work/bridge`; the hostname is not treated
  as sandbox proof by itself. `/work` exists, so Gate0 does not block.
- `df -h /work /tmp`: about `106G` available (`>=20G`), no disk refusal.
- Isolated worktree with a unique suffix:
  `/work/bridge-credflag-r2-1218-045459-5642`, local branch
  `fix/cred-flag-canary-r2-1218-20261223`, based on the current `origin/beta`.
- Session temp directory: `/tmp/credflag-r2-1218-045459-5642`.
- Clone/rewrite recipe is the live one: `origin` is the broker URL
  `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`,
  with `credential.helper=!cred-git-helper` and GitHub/CNB `insteadOf`
  rewrites present in global gitconfig. No manual rewrite detour was needed.
- No `--no-filter`, `--unshallow`, `--find-object` or bulk blob comparison was
  used. Only the fix branch is pushed.

## 2. Delivered

| Path | Purpose |
|---|---|
| `scripts/cred-flag-canary-r2-1218-acceptance.py` | Fail-first single-repo fetch acceptance + real escape-switch fixture (40 checks). |
| `scripts/acceptance/cred-flag-canary-r2-1218-20261223/installer/main.go` | Disposable entrypoint for the real `credtools.RunInstall` path. |
| `docs/cred-flag-canary-r2-1218-20261223.md` | Git downlink `-90%` metric caliber, escape order, non-claims. |
| `reports/cred-flag-canary-r2-1218-20261223.md` | This settlement. |

The acceptance fixture is disposable: it builds the small cred CLIs from this
worktree, starts the real `cred-broker` with a temp config, an ephemeral fake
RSA key and a loopback fake GitHub API, and drives the real `cred-git-helper`
and `credtools.RunInstall` paths. It uses an allowlisted child environment and
never inherits production `BRIDGE_CRED_*`/`GIT_*`.

## 3. Fail-first evidence

- The single-repo mint checks run against the real broker: exact
  `repository_ids:[1463997650]` plus
  `permissions:{contents:read,metadata:read}`, JWT bearer auth, one upstream
  mint, cache hit on the second call, and no new mint for cross-repo,
  malformed, non-443 or non-GitHub requests.
- The escape checker is sensitive by construction: a negative control runs it
  against the flag-on state and requires it to report failures
  (`escape.negative_control_detects_on_state`, expected failures >=2). The
  same checker reports none after the flag-off install.
- Metric evidence is fail-first too: a 5-pair log and a counter-reset log both
  evaluate to **UNKNOWN** (`EVIDENCE_RC=2`), never PASS; a 20 MiB/min log
  evaluates FAIL; only the 9 MiB/min log evaluates PASS.

## 4. Smoke / verification section

All commands ran from
`/work/bridge-credflag-r2-1218-045459-5642`. Output is verbatim except that no
credential value is reproduced.

| Module | Exact command | Verbatim result | rc |
|---|---|---|---|
| credbroker direct-fetch | `go test ./internal/credbroker -run 'TestDirectFetch' -count=1 -timeout 300s` | `ok  github.com/stickland1101/bridge/internal/credbroker  2.989s` | 0 |
| credtools helper/install | `go test ./internal/credtools -run 'DirectFetch|RollbackRemovesDirectOnlyKeys|BrokerRemoteRewrite' -count=1 -timeout 300s` | `ok  github.com/stickland1101/bridge/internal/credtools  3.821s` | 0 |
| credgate refresh | `go test ./internal/credgate -run 'DirectFetch' -count=1 -timeout 300s` | `ok  github.com/stickland1101/bridge/internal/credgate  0.357s` | 0 |
| traffic evidence contract | `python3 scripts/test-cred-direct-traffic-evidence.py` | `TRAFFIC_TEST_PASS cases=8` | 0 |
| traffic sampler contract | `python3 scripts/test-cred-direct-traffic-sample.py` | `TRAFFIC_SAMPLE_TEST_PASS cases=5` | 0 |
| real acceptance + escape fixture | `TMPDIR=/tmp/credflag-r2-1218-045459-5642 python3 scripts/cred-flag-canary-r2-1218-acceptance.py` | 40x `CHECK ... PASS`, final `ACCEPTANCE PASS checks=40 failed=0` | 0 |
| fixture installer build/vet | `go vet ./scripts/acceptance/cred-flag-canary-r2-1218-20261223/installer` | no output | 0 |
| script syntax | `python3 -m py_compile scripts/cred-flag-canary-r2-1218-acceptance.py` | no output | 0 |
| whitespace | `git diff --check` | no output | 0 |

The acceptance row is a real integration run, not only unit/build: it starts
the real broker, issues and revokes a capability over the admin socket,
exchanges it over HTTP, runs the real helper and installer paths, and checks
the upstream mint/DELETE callbacks and audit hygiene.

## 5. Git downlink `-90%` caliber

Acceptance metric is control-plane `eth0` `rx_bytes` (GitHub -> control plane
git downlink); `tx_bytes` is recorded but not the acceptance metric. For each
60 s pair, `delta_MiB_per_min = (rx1-rx0)/1048576 * 60/dt_s`. Against the
rate-limited 96 MiB/min baseline the target is `<=9.6`; against the unlimited
483 baseline it is `<=48.3`. PASS needs at least 10 pairs, at least 8/10 at or
below the target, and every remaining pair `<96`. Short, malformed or
counter-reset evidence is **UNKNOWN**, never PASS. The full definition is in
`docs/cred-flag-canary-r2-1218-20261223.md`; the executable evaluator is
`scripts/cred-direct-traffic-evidence.py` (exit 0/1/2).

No production traffic was captured, so the production reduction remains
**UNKNOWN**.

## 6. Registration surface checklist

| Surface | Change | Evidence / reason |
|---|---|---|
| registry | **None** | No new runtime surface. The fixture reuses existing `git/bridge-cred-direct`, `/v1/capability/direct-fetch` and `BRIDGE_CRED_DIRECT_FETCH`; only lane-local acceptance artifacts are added. |
| env | **None new** | `BRIDGE_CRED_DIRECT_FETCH` is set only in disposable child environments (`1` to construct the temp flag-on gitconfig, then `0`/unset to exercise the escape). No production env is read or written. |
| dual-write | **None** | No production DB, keystore, broker config, audit or gitconfig write. The fixture uses a temp keys_json store, temp audit, temp broker config and temp gitconfig; the ephemeral RSA key is generated for the run. |
| conflict | No path overlap | In flight / settled-unmerged at settlement: `fix/cred-direct-canary-r2-20261223@db6646cd` (r2 enable-gate harness; touches `scripts/cred-direct-canary-r2-gate.py`, its test, `scripts/acceptance/cred-direct-canary-r2-20261223/installer/main.go`, `reports/cred-direct-canary-r2-20261223.md`, broker directfetch), `fix/cred-direct-canary-gate-20261223@091330af` (`scripts/cred-direct-canary-final-gate.py` + test + report), `fix/cred-direct-flag-rollback-drill-20261223@2c759042` (`scripts/cred-direct-flag-rollback-drill-20261223*` + its installer/report). Already merged into beta: `fix/cred-flag-next-1048-20261223@a102a06d` (eth0 sampler) and `fix/cred-max-next-1003-20261223@36cc1502`. This branch touches only the four paths in section 2, so there is no overlap. |
| schema / table | **None** | No DB migration, table, config schema or protocol field change; scripts and docs only. |

## 7. Full-flow resources and lifecycle

| Resource | Created by | Lifecycle |
|---|---|---|
| Ephemeral RSA key + temp keystore entry | Fixture, in the session temp dir | Removed with the temp dir; never the production key entry. |
| Temp `cred-broker` process (direct on, then off) | Fixture | Started for the run, terminated in `finally`; route 404 checked after the off restart. |
| Loopback fake GitHub HTTP server | Fixture | Started on an ephemeral port, shut down in `finally`; only fake tokens are minted. |
| Temp gitconfig / shims / push probe | Fixture | Written under the session temp dir, removed with it. |
| Capability token | Fixture via the temp admin socket | Revoked during the run; settles upstream `DELETE`; never printed. |
| Production keystore/config/gitconfig/nft | Not touched | No read of production secrets, no write, no nft command executed (`hygiene.nft_throttle_untouched`). |

The session temp dir is `/tmp/credflag-r2-1218-045459-5642`; the fixture removes
its own tree by default (`--keep` retains it).

## 8. New issues / 新问题

**None.** This slice found no new product or configuration defect. The known
open item remains that the production single-repo canary and the 10x60 s
`eth0` evidence have not run (`UNKNOWN`); the throttle table must stay until
real PASS evidence exists.

## 9. Boundary / self-check

- No production flag, config, nft rule, keystore or gitconfig was changed; no
  token, capability, PEM or private key appears in this report or command
  output.
- `main`/`beta` were not pushed and no branch was deleted. Only
  `fix/cred-flag-canary-r2-1218-20261223` is pushed.
- The remote head is self-checked with
  `git ls-remote origin refs/heads/fix/cred-flag-canary-r2-1218-20261223`
  after the final push. Merge, deployment and a real canary run are still
  required for completion.
