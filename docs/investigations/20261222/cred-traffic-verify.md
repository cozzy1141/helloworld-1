# Cred traffic fail-first verification (2026-12-22)

- Lane: `fix/cred-traffic-verify-20261222`
- Marker: `CRED-TRAFFIC-VERIFY-DONE`
- Repo: `bridge`
- Base: `origin/beta` at `358e4f79`
- Emergency scope: bring git traffic under control; this lane delivers the
  fail-first verification script and its real smoke evidence only. It does not
  withdraw the active rate limit and does not claim a PASS while required
  observations are unavailable.

## Baselines and PASS contract

User-provided baselines: before rate limit = **483 MiB/min**, with rate limit =
**96 MiB/min**. After the single-lane fetch direct-connect canary is deployed
and compared, git downlink must drop by **>=90%** versus the pre-limit
baseline; then the limit must be withdrawn and a re-test must show no rebound.
Only then is the overall result `PASS`.

The verifier is fail-closed:

- exit `0` = `PASS` (all required checks PASS)
- exit `1` = `FAIL` (measured threshold violated or configured check failed)
- exit `2` = `UNKNOWN` (missing dependency/metric such as `nft`, canary, or
  cred DB; never reported as PASS)
- exit `3` = `BLOCKED` (Gate0 failed)

`cred_events` byte comparison requires `8001`'s byte-column change. It is not
merged on this base, so the check explicitly reports `SKIP`/`UNKNOWN`, never
PASS. All output is passed through redaction (env secret values, private keys,
bearer/auth headers, URL userinfo, common token prefixes); raw evidence files
are written with `0600`.

## Deliverables

- `scripts/verify-cred-traffic-20261222.py` (executable):
  - `snapshot`: read-only live collection of `/proc/net/dev`, `ss -tin`,
    `nft -j list ruleset`, optional cred DB read-only URI, optional canary
    command (captures rc/duration only; output suppressed), plus Gate0.
  - `verify`: compares `post_deploy` and `post_limit_removed` snapshots and
    emits `CHECK <id>=<STATUS>` plus `RESULT=<PASS|FAIL|UNKNOWN> rc=<n>`.
  - checks: `eth0`, `broker` byte counters, `nft.post_deploy`,
    `nft.post_remove`, `canary.fetch`, `cred_events`,
    `downstream.post_deploy` (>=90% drop), `downstream.post_remove`,
    `downstream.no_rebound`.
- `scripts/test_verify_cred_traffic_20261222.py`: fail-first fixture suite
  (netdev, `ss -tin`, nft JSON, temp SQLite cred_events, canary rc, redaction).

## Fail-first evidence

Before implementation, the suite failed because the verifier did not exist
(`No such file or directory`). After implementation:

```
$ python3 -m py_compile scripts/verify-cred-traffic-20261222.py scripts/test_verify_cred_traffic_20261222.py
$ python3 scripts/test_verify_cred_traffic_20261222.py -v
Ran 10 tests in 11.696s
OK
rc=0
```

## Real smoke run (live container, redacted)

Gate0 positive before collection/writes: host `0ab610f9c115`, `/work/bridge`
is a git work tree, `origin` is the broker URL via `url.*.insteadOf` rewrites
and `credential.helper=!cred-git-helper`, disk free >= 20 GiB (observed
~103 GiB). Effective origin in the redacted snapshot is:

`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`

### Snapshot commands

```
$ python3 scripts/verify-cred-traffic-20261222.py snapshot \
    --stage post_deploy \
    --out /tmp/cred-traffic-verify-20261222-1797950246/live-post.json \
    --iface eth0 --sample-seconds 2 --repo-root /work/bridge
SNAPSHOT stage=post_deploy result=UNKNOWN rc=2 out=/tmp/cred-traffic-verify-20261222-1797950246/live-post.json eth0=ok broker=ok nft=unknown cred_events=skipped canary=unknown gate0=ok
rc=2

$ python3 scripts/verify-cred-traffic-20261222.py snapshot \
    --stage post_limit_removed \
    --out /tmp/cred-traffic-verify-20261222-1797950246/live-remove.json \
    --iface eth0 --sample-seconds 2 --repo-root /work/bridge
SNAPSHOT stage=post_limit_removed result=UNKNOWN rc=2 out=/tmp/cred-traffic-verify-20261222-1797950246/live-remove.json eth0=ok broker=ok nft=unknown cred_events=skipped canary=unknown gate0=ok
rc=2
```

### Verify command

```
$ python3 scripts/verify-cred-traffic-20261222.py verify \
    --post-deploy /tmp/cred-traffic-verify-20261222-1797950246/live-post.json \
    --post-remove /tmp/cred-traffic-verify-20261222-1797950246/live-remove.json
CHECK eth0=PASS both snapshots ok
CHECK broker=PASS both snapshots ok
CHECK nft.post_deploy=UNKNOWN state=unknown
CHECK nft.post_remove=UNKNOWN state=unknown
CHECK canary.fetch=UNKNOWN state=unknown reason=not_configured
CHECK cred_events=SKIP 8001 byte columns not merged
CHECK downstream.post_deploy=PASS value=0.000MiB/min metric=broker_rx pre_limit_ref=483.0 drop=100.00% need>=90.0% threshold=48.300 limited_drop_reference=100.00%
CHECK downstream.post_remove=PASS value=0.000MiB/min threshold=48.300 metric=broker_rx
CHECK downstream.no_rebound=PASS remove=0.000 post_deploy=0.000 limit=0.500 tol=10.0%+0.50MiB/min
RESULT=UNKNOWN rc=2 baseline_pre_limit=483.0 baseline_limited=96.0 metric=broker_rx
rc=2
```

Raw snapshot metrics (redacted JSON):

- eth0: `state=ok`, rx `0.035178 MiB/min`, tx `0.11413 MiB/min`.
- broker: `state=ok`, rx `0.0 MiB/min`, tx `0.0 MiB/min` over the sample
  window (no new broker socket traffic during the 2s post-limit sample).
- nft: `state=unknown`, `reason=nft_command_not_found` (`nft` binary is absent
  in this container).
- cred_events: `state=skipped`, `reason=8001_not_merged_no_byte_columns`
  (schema on `beta` has no byte columns).
- canary: `state=unknown`, `reason=not_configured`.
- gate0: `state=ok`, `host=0ab610f9c115`, `reasons=[]`.

Secret scan of both snapshot files (`cbt_...`, `Bearer ...`, private key
markers) returned `secret_scan=clean`.

## Smoke section

| Module | Exact command | Raw result text | Redacted rc |
|---|---|---|---|
| verifier syntax/tests | `python3 -m py_compile scripts/verify-cred-traffic-20261222.py scripts/test_verify_cred_traffic_20261222.py && python3 scripts/test_verify_cred_traffic_20261222.py -v` | `Ran 10 tests in 11.696s` / `OK` | `rc=0` |
| live snapshot post_deploy | `python3 scripts/verify-cred-traffic-20261222.py snapshot --stage post_deploy --out /tmp/cred-traffic-verify-20261222-1797950246/live-post.json --iface eth0 --sample-seconds 2 --repo-root /work/bridge` | `SNAPSHOT stage=post_deploy result=UNKNOWN rc=2 ... eth0=ok broker=ok nft=unknown cred_events=skipped canary=unknown gate0=ok` | `rc=2` |
| live snapshot post_limit_removed | `python3 scripts/verify-cred-traffic-20261222.py snapshot --stage post_limit_removed --out /tmp/cred-traffic-verify-20261222-1797950246/live-remove.json --iface eth0 --sample-seconds 2 --repo-root /work/bridge` | `SNAPSHOT stage=post_limit_removed result=UNKNOWN rc=2 ... eth0=ok broker=ok nft=unknown cred_events=skipped canary=unknown gate0=ok` | `rc=2` |
| live verify | `python3 scripts/verify-cred-traffic-20261222.py verify --post-deploy /tmp/cred-traffic-verify-20261222-1797950246/live-post.json --post-remove /tmp/cred-traffic-verify-20261222-1797950246/live-remove.json` | `CHECK ...` lines above; `RESULT=UNKNOWN rc=2 baseline_pre_limit=483.0 baseline_limited=96.0 metric=broker_rx` | `rc=2` |
| registry validator | `python3 scripts/validate-lifecycle-registry.py` | `GREEN registry=docs/lifecycle-registry.md rows=108 cap=42 dead-code=7 dual-write=14 kill-switch=22 shadow=15 workaround=8` | `rc=0` |
| registry consumers | `python3 -m unittest deploy/test_pipeline_enabled_wiring.py deploy/test_disk_retention_apply_gate.py deploy/test_disk_retention_cron_install.py` | `Ran 21 tests in 10.025s` / `OK` | `rc=0` |

The live verify result is intentionally **UNKNOWN**, not PASS: `nft` is not
installed in the container and no canary command is configured. This is the
required fail-closed behavior, not a passing verification of the traffic
reduction.

## Registry registration

Added section `## Cred traffic verification (registered 2026-12-22)` in
`docs/lifecycle-registry.md` with row `cred-traffic-verify-20261222`,
documenting the emergency verification gate, its expiry/cleanup path, and the
invocation signal. Validation:

```
$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=108 cap=42 dead-code=7 dual-write=14 kill-switch=22 shadow=15 workaround=8
rc=0

$ python3 -m unittest deploy/test_pipeline_enabled_wiring.py deploy/test_disk_retention_apply_gate.py deploy/test_disk_retention_cron_install.py
Ran 21 tests in 10.025s
OK
rc=0
```

## New issues

1. **Live nft state UNKNOWN (blocker for PASS):** `nft` is not installed in
   the executor container (`nft -j list ruleset` cannot run). The script
   degrades to `nft=unknown`, so overall result stays `UNKNOWN rc=2`. To reach
   a real PASS, run the verifier where `nft` is available (or supply a
   `nft -j` fixture with `--nft-file` only for hermetic checks, never as live
   proof of limit withdrawal).
2. **Canary command not configured:** no direct-connect single-lane fetch
   canary command was supplied to the smoke run, so `canary.fetch=UNKNOWN
   reason=not_configured`. Configure `--canary-cmd` to exercise the real fetch
   path before PASS.
3. **`cred_events` byte columns not merged (8001):** the table on `beta` has no
   byte columns, so the verifier reports `SKIP`/UNKNOWN for that comparison.
   It cannot contribute a PASS until the 8001 schema change lands.

## Self-check

Only `fix/cred-traffic-verify-20261222` is pushed. No push to `main`/`beta`,
no branch deletion, no rate-limit change performed by this lane.

CRED-TRAFFIC-VERIFY-DONE
