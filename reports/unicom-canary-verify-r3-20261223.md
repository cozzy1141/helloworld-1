# Lane report: unicom canary verify r3 (2026-12-23)

- Lane: `fix/unicom-canary-verify-r3-20261223`
- Marker: `UNICOM-CANARY-VERIFY-R3-DONE`
- Repo: `colab-lab` (only this `fix/` branch pushed; never `main`/`beta`)
- Isolated checkout: `/work/colab-unicomr3` (lane-unique, cloned through the credential broker; no shared checkout used for writes)
- Session temp: `/tmp/unicom-r3-30d35d0a`
- Base: `7fd7cee` (`main` at lane start)
- Real target `unicom-win` / resident `:8150` / routing shadow `:8127`:
  **UNKNOWN / not reachable from this lease**. No PASS is claimed.

## Gate0 (positive checks, before any write)

```text
$ hostname
07b3821ddae3
$ ls -ld /work
drwxr-xr-x 14 root root 4096 Dec 22 22:08 /work
$ git -C /work/colab-lab rev-parse --show-toplevel
/work/colab-lab
$ git -C /work/colab-lab remote -v
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git (fetch)
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git (push)
$ git -C /work/colab-lab config --get-regexp 'url\..*\.insteadof'
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
$ df -h /work | tail -1
overlay  108G  1.9G  106G   2% /
$ git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git /work/colab-unicomr3
Cloning into '/work/colab-unicomr3'...
CLONE_RC=0
```

`/work` exists, `/work/colab-lab` is a real git checkout, origin is rewritten to
the `code.stickland.top` broker, and free disk is 106 GiB (>= 20 GiB).
**GATE0-OK.** The 12-hex hostname is only a hint, not sandbox proof; the positive
checks above are the evidence used.

## Scope: one slice of the real-machine lane-canary gate

`colab-lab` has no unicom code. The lane-canary package lives in `bridge`
(`deploy/canary/unicom-canary/`: `gate0.mjs`, `task.mjs`, `update-exe.mjs`,
`preflight-backends.mjs`). I verified one slice with three checks:

1. **aligned version** - canary exe version readback/rollback path.
2. **backend candidate set** - unicom appears once, aliases converge, control rejected.
3. **real-run evidence** - evidence that the canary actually ran on `unicom-win`.

Verdict per check: only local fixture evidence is PASS; every real-machine value
is **UNKNOWN**, not PASS.

### 1. Aligned version

- Real `unicom-win` exe / installed version / expected canary version: **UNKNOWN**.
  There is no `bridge.exe`, no `install.json`, no `backends.json` unicom entry and
  no relay in this lease, so no version can be read back or compared.
- Local `bridge` built from source reports `bridge dev` (rc=0). That is a version
  string but not a release version, so it cannot serve as an alignment reference.
- The canary's readback/rollback logic was exercised only with a fixture exe:
  `VERSION_READBACK rc=0 version="bridge v9.9.9-canary"` -> `UPDATE-OK`; bad
  version `VERSION_READBACK rc=1 version=""` -> `ERROR_CLASS=VERSION_READBACK_FAILED`
  -> `ROLLBACK-OK`, rc=2. This proves the script logic, not that the real unicom
  exe matches the expected version.

### 2. Backend candidate set

Local fixture (real `bridge sched why` CLI, stub loopback health server):

```text
$ bridge sched why sid:smoke -config backends-unicom.json -agent pi -pin agent
  would be:   remote / unicom-win
  reason:     pin:unicom-win
  backend unicom-win   ok=true sessions=0/4 ... kind=resident
  RC=0 candidate_lines=1
# same result for -pin unicom and -pin unicom-win
$ bridge sched why sid:smoke -config backends-unicom.json -agent pi -pin colab
  would be:   fail / colab
  reason:     pin backend unavailable or full
  RC=0 candidate_lines=1
```

All three unicom spellings (`agent`, `unicom`, `unicom-win`) resolve to the same
single resident candidate; `colab` is rejected. Real `backends.json` / `:8150`
state is absent from this lease, so the real candidate set is **UNKNOWN**.

A real gap was found in the preflight (see New problems #1): with both `unicom`
and `unicom-win` entries, `preflight-backends.mjs` prints `PREFLIGHT-OK` (rc=0)
while the scheduler lists two candidates (rc=0, `candidate_lines=2`).

### 3. Real-run evidence

**UNKNOWN.** No real unicom lane run is evidenced in this lease:

- No unicom lane inbox entries, transcript, serve log, or health samples before
  this lane (the only inbox entries are this lane's own start/milestone).
- Nothing listens on `:8150` or `:8127` (connection refused; no `/proc/net/tcp`
  rows).
- Prior bridge report `reports/unicom-backend-align-20261222.md` states unicom
  has never really run a lane.
- The r2 "settled but smoke tail missing" state is dispatch metadata; no r2
  artifact exists here to verify or backfill it.

The fixture canary task did produce a pushed `fix/` branch with matching
`ls-remote` head and `start/milestone/done` events in a fixture inbox. That is
fixture evidence only, not a real-machine run.

## Smoke: module, exact command, raw result

Module: `deploy/canary/unicom-canary` (bridge) + `cmd/bridge` scheduler CLI.
The canary package was copied unmodified from `/work/bridge` into the session
temp; the bridge binary was built from `/work/bridge` source. No shared checkout
was written.

```bash
# 1) full local-fixture acceptance (real subprocesses)
$ cd /tmp/unicom-r3-30d35d0a/ref-bridge
$ BRIDGE_SESSION_TMP=/tmp/unicom-r3-30d35d0a bash scripts/acceptance-unicom-canary-prep-20261221.sh
...
ACCEPTANCE SUMMARY pass=62 fail=0
ACCEPTANCE_RC=0
# raw shell rc
$ echo $?
0

# 2) committed slice smoke (real CLI, stub health servers)
$ cd /work/colab-unicomr3
$ python3 reports/unicom-canary-verify-r3-20261223/smoke_canary_slice.py \
    --bridge-bin /tmp/unicom-r3-30d35d0a/bridge-smoke \
    --canary-dir /tmp/unicom-r3-30d35d0a/ref-bridge/deploy/canary/unicom-canary \
    --work-dir /tmp/unicom-r3-30d35d0a/smoke
...
ASSERT-OK A pin=agent rc=0
ASSERT-OK A pin=agent exactly-one-candidate n=1
ASSERT-OK A pin=agent resolves-unicom-win
ASSERT-OK A pin=unicom rc=0
ASSERT-OK A pin=unicom exactly-one-candidate n=1
ASSERT-OK A pin=unicom resolves-unicom-win
ASSERT-OK A pin=unicom-win rc=0
ASSERT-OK A pin=unicom-win exactly-one-candidate n=1
ASSERT-OK A pin=unicom-win resolves-unicom-win
ASSERT-OK A control pin=colab rejected
ASSERT-OK B preflight accepts duplicate aliases (gap reproduced)
ASSERT-OK B scheduler lists both aliases n=2
SMOKE-SUMMARY failures=0
# raw shell rc
$ echo $?
0
```

Raw rc is 0 for both. The acceptance run is real subprocess execution (git
clone/push, task stop/start, version readback, preflight), not unit/build-only.
Real `unicom-win` execution remains UNKNOWN.

## New problems

1. **`preflight-backends.mjs` accepts duplicate alias entries.**
   - Phenomenon: `backends.json` with both `unicom` and `unicom-win` (same
     canonical identity) passes preflight, but the scheduler lists two candidates.
     With a compliant token file (mode 600) and clean `sched.json`:
     `PREFLIGHT-OK backend=unicom ...` rc=0, while
     `bridge sched why ... -pin unicom` prints `backend unicom` and
     `backend unicom-win`, rc=0, `candidate_lines=2`.
   - Evidence: reproduced by
     `reports/unicom-canary-verify-r3-20261223/smoke_canary_slice.py` scenario B
     (raw lines in the smoke section above).
   - Impact: preflight can green-light a config that double-counts one resident
     backend; possible slot overcommit / double dispatch.
   - Suggestion: canonicalize names in the preflight (mirror
     `internal/backendname.Equal`), require exactly one entry across
     `unicom`/`agent`/`unicom-win`, and add the duplicate-alias case to the
     fixture acceptance.
2. **Real unicom state is unreachable from this lease.** Metadata says resident
   `:8150` and routing shadow `:8127`, but both ports are closed here and there is
   no unicom `backends.json`, token, exe, transcript, or lane inbox. Impact: no
   real canary PASS is possible from this lease; r2's missing smoke tail cannot be
   backfilled here. Suggestion: run the canary from a lease that can reach the
   unicom relay (or provide a broker capability), and until then keep it UNKNOWN.
3. **No r2 artifact for continuity.** The dispatch says r2 settled with a missing
   smoke tail, but no r2 branch/report/inbox data is present in this workspace.
   Impact: r3 cannot prove version alignment against r2 evidence. Suggestion:
   keep r2/r3 evidence in one lane-readable location.

## Registration surface

| Surface | Change | Reason |
|---|---|---|
| registry | none | Pure report in `colab-lab`. No bridge lifecycle-registry row was added or changed. Read-only reference: `docs/lifecycle-registry.md` row `backend-name-unicom-alias` (owner=router, expires 2027-01-04). |
| env | none | No env var or credential added. Smoke uses a fixture `HOME` and a dummy token file only. |
| dual-write surface | none | No production config written; `backends.json`/`sched.json` were not edited. |
| conflict surface | none | Isolated clone plus session temp only; no concurrent writer or shared checkout. |
| schema | none | No JSON schema, DB migration, or wire-format change; report and one smoke script only. |

## Full process

### Resources touched

- Created: `/work/colab-unicomr3` clone, branch
  `fix/unicom-canary-verify-r3-20261223`, this report, and the smoke script.
- Session temp: `/tmp/unicom-r3-30d35d0a` (bridge binary, unmodified canary copy,
  fixture configs, logs).
- Control-plane lane inbox: this lane's start/milestone/done events.
- Read-only: `/work/colab-lab` (Gate0), `/work/bridge` (source/canary copy and
  reports). No production unicom file, token, `backends.json`, `sched.json`, or
  branch was modified.

### Credentials and git

- Clone/push went through the broker URL; no token was printed, logged, or
  committed. No anonymous `github.com` access was used.
- Only the `fix/` branch was pushed. No `main`/`beta` push and no branch
  deletion was attempted.
- The first checkpoint push got a transient broker `502`; a retry succeeded.
  Remote head was self-checked with `ls-remote` (the final head is whatever
  `ls-remote` reports for this branch; no self-referential hash is written here).

### What if missing / blocked

- Host `hcss-ecs-47d5` or missing `/work`: Gate0 blocks and nothing is written.
- Missing checkout with no broker rewrite: add the GitHub->broker rewrite, clone
  in isolation, verify, or stop with a blocked event.
- Direct `github.com` origin: refuse, do not clone.
- Real unicom relay/exe/evidence missing: report UNKNOWN, never PASS.

### PLAN debts

- Real `unicom-win` canary (exe update/version alignment, 30-minute observation,
  backends restore) remains unexecuted.
- The preflight alias-duplicate gap needs a fix in `bridge`.
- r2 smoke-tail evidence is still missing.
