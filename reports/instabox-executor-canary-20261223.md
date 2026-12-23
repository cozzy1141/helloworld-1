# InstaBox executor canary: true-lane registration criterion

- Branch: `fix/instabox-executor-canary-20261223`
- Marker: `INSTABOX-EXECUTOR-CANARY-DONE`
- Repo: `colab-lab` (base `origin/beta` = `b703e63`)
- Scope: one slice only - executor registration / true-lane criterion; shadow
  evidence must not be counted as a real lane. No traffic switch, no production
  config change, no executor `apply`/`relay`, no paid plan or card binding.
- Settlement: **settled pending merge**.

## Gate0

| Check | Evidence | Result |
| --- | --- | --- |
| lease host | `hostname` = `53873d5bd4f2`; control host `hcss-ecs-47d5`; `/work` is the leased executor root | PASS |
| git repo | `/work/colab-lab` is a git work tree; isolated clone `/work/colab-instaboxcanary-20261222T234447-37404` used for this lane | PASS |
| broker remote | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`; global `insteadOf` rewrites `https://github.com/` and `git@github.com` to the broker | PASS |
| disk | `df -h /work` -> 108G overlay, >= 100G free (min 20G) | PASS |

The 12-hex hostname alone was not treated as proof; the broker remote and
`insteadOf` rewrite were verified directly.

## Prior-lane cross-check (no double-fix)

- 8182 `fix/instabox-true-lane-check-20261223`: still at `30bdd74`, already
  settled (report + laneq smoke), not merged. Verified, not touched.
- 8186 `fix/colab-supply-r6-20261223`: still at `5d776d3`, in flight
  (`fix(rotation): tolerate corrupt account cooldown fields`). Avoided; no
  overlapping file or test was changed.

## Slice: true-lane registration criterion

Module: `harness/executor_canary.py` (+ `tests/test_executor_canary_20261223.py`).

Previously `registration` only proved that a `bridge serve` process existed,
had a `-connect` value and one established remote socket. A shadow/off-band
process could therefore feed `spawn` / `external` / `transcript_growth` PASS
evidence into the overall result.

Now:

1. `judge_registration` requires a **true lane**:
   - `-connect` scheme is `wss://` (plain `ws://` is shadow/off-band);
   - relay host is not `localhost` / loopback;
   - backend `-name` is declared by the executor policy set, when provided;
   - `-connect` tunnel is declared by the executor policy set, when provided.
2. `--executor-policy-dir DIR` loads `*.json` executor policies read-only and
   validates `name`, non-loopback `wss` `tunnel`, `listen.relay` /
   `listen.backend` ports, optional `roots`, `sessions.max` and
   `max_concurrent`. Duplicate names, malformed JSON and bad ports fail.
3. `require_true_lane` demotes a **PASS** from `spawn`, `external` or
   `transcript_growth` to `UNKNOWN` when registration is not PASS. FAIL and
   UNKNOWN evidence is preserved as-is, so the overall result can never claim a
   real-lane PASS from a shadow process. No routing or traffic is switched.

`reclaim` remains an independent cleanup check (orphan env / zombies / terminal
lease fields), not a lane-identity claim.

## Smoke (real CLI / real process, not only unit)

Session dirs: clone `/work/colab-instaboxcanary-20261222T234447-37404`,
`T=/tmp/instabox-executor-canary-20261222T234447-37404`. The temp HOME token is
a 47-byte dummy string, not a credential.

### 1. Unit path

Command:

```bash
python3 -m pytest -q tests/test_executor_canary_20261223.py
```

Verbatim result:

```text
...................                                                      [100%]
19 passed in 1.34s
```

`rc=0`.

### 2. Module CLI self-test

Command:

```bash
python3 harness/executor_canary.py --self-test
```

Verbatim tail:

```text
SELFTEST=PASS cases=34
```

`rc=0`. (Before this slice: 20 cases.)

### 3. Real registration CLI (`bridge executor ls`)

Command:

```bash
HOME=$T/home-live bridge executor ls -json -dir $T/policy-live
```

`$T/policy-live` contains `colab.json` + `colab-a..f.json` copied from
`harness/`; the temp HOME has only a dummy `colab.token`.

Verbatim sanitized result (JSON parsed, paths omitted):

```text
EXECUTOR_LS_RC=0
executor_ls_names= colab,colab-a,colab-b,colab-c,colab-d,colab-e,colab-f
executor_ls_tunnels= ['wss://colab.uglycat.cc/v1/tunnel/register']
executor_ls_drift= {'colab': False, 'colab-a': False, 'colab-b': False, 'colab-c': False, 'colab-d': False, 'colab-e': False, 'colab-f': False}
```

`rc=0`; read-only, no `apply`, no relay start.

### 4. Live witness against the host executor (positive)

Command:

```bash
PYTHONPATH=.:harness python3 harness/executor_canary.py \
  --repo "$PWD" --control-host hcss-ecs-47d5 --observe-s 3 \
  --executor-policy-dir "$T/policy-live"
```

Verbatim result:

```text
PASS    gate0.host                   hostname=53873d5bd4f2
PASS    gate0.repo                   /work/colab-instaboxcanary-20261222T234447-37404
PASS    gate0.broker                 origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
PASS    gate0.insteadof              broker rewrite present
PASS    gate0.disk                   free=102.84GiB min=20.00GiB
MODE host-executor-witness (no shadow substitution; UNKNOWN != PASS)
PASS    executor_policy              policies=7 names=colab,colab-a,colab-b,colab-c,colab-d,colab-e,colab-f tunnels=1
PASS    registration                 serve pid=4313 name=colab-b connect=wss://colab.uglycat.cc/v1/tunnel/register remote_sockets=1 children=47
PASS    spawn                        live_descendants=47 zombies=0 pids=4698,5785,17043,19786,21346,23632,31643,31687
UNKNOWN external                     acp_ids=11; dispatch ledger not provided
UNKNOWN transcript_growth            transcripts=13 changed=0 grew_bytes=0
UNKNOWN reclaim                      terminal lease records not provided; env_orphans=0; zombies=0
SUMMARY pass=3 fail=0 unknown=3 overall=UNKNOWN rc=2
```

`rc=2`: registration is confirmed as a true lane, but external dispatch,
transcript growth in this window and terminal lease reclaim are not provable
from this host, so they stay UNKNOWN (`UNKNOWN != PASS`).

### 5. Live witness negative control (shadow/off-band is not a lane)

Command: same as above, but `--executor-policy-dir "$T/policy-mismatch"` where
the only policy declares `name=other`.

Verbatim result:

```text
MODE host-executor-witness (no shadow substitution; UNKNOWN != PASS)
PASS    executor_policy              policies=1 names=other tunnels=1
FAIL    registration                 serve pid=4313 name=colab-b not in executor policy names=other
UNKNOWN spawn                        not a true lane (registration=FAIL); PASS demoted to UNKNOWN: live_descendants=44 zombies=0 pids=4698,5785,17043,19786,21346,23632,31643,31687
UNKNOWN external                     acp_ids=11; dispatch ledger not provided
UNKNOWN transcript_growth            not a true lane (registration=FAIL); PASS demoted to UNKNOWN: changed=1 grew_bytes=2153 semantic_files=1
UNKNOWN reclaim                      terminal lease records not provided; env_orphans=0; zombies=0
SUMMARY pass=1 fail=1 unknown=4 overall=FAIL rc=1
```

`rc=1`. This is a deliberate negative control: a live process with a real
socket but an undeclared identity is rejected, and its spawn/transcript PASSes
are demoted instead of being counted as a real lane. No traffic was switched.

## Registration-surface checklist

| Surface | Action / finding |
| --- | --- |
| registry | No executor registry entry was written or removed. Policy JSONs were read from a temp dir; the real registry was only read via `bridge executor ls`. |
| env | No production env var was set. Only `HOME`, `PYTHONPATH` and a session `T` dir were scoped to the smoke; the token file was a dummy, never a real credential. |
| double-write | None: no `bridge executor apply`, no `relay`, no `backends.json` / `sched.json` write, no second writer. The canary is read-only (`/proc`, policy JSON, transcript JSONL). |
| conflict | No port/name conflict was introduced. Policy validation rejects duplicate names and invalid relay/backend ports; observed live name `colab-b` is declared by `colab-b.json`. |
| schema | `name`, `tunnel` (non-loopback `wss`), `listen.relay`, `listen.backend`, `roots`, `sessions.max`, `max_concurrent` are validated. The real `bridge` CLI accepted all 7 policies (`rc=0`). |

## New issues

None new in this slice. No paid plan or card was bound; no production config
was changed; no branch other than this fix branch was pushed.
