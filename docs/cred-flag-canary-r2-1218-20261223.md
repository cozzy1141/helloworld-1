# cred direct-fetch flag canary R2 (lane 1218): acceptance fixture and git downlink caliber

- Branch: `fix/cred-flag-canary-r2-1218-20261223`
- Base: `origin/beta@75851e6` (sampler slice 8238 merged; flag still off)
- Production flag: **off**. This branch does not enable it, does not change
  production config, and does not touch the nft throttle table.
- Credential MAX truth at preparation time: `2026-12-23T09:17:54Z`
  (`17:17:54` CST) -- a lease expiry, not a secret.
- Canary verdict: **UNKNOWN**. No production single-repo canary or 10x60 s
  `eth0` evidence was captured here, so no `>=90%` reduction is claimed.

## 1. What is under canary

One canary lane and exactly one repository. With `BRIDGE_CRED_DIRECT_FETCH=1`
(and broker `direct_fetch: true` + the `git/bridge-cred-direct` keystore entry)
GitHub **fetch** traffic goes directly to `github.com`; **push** keeps the
broker rewrite so `ref_allow` stays in the path. Flag off/unset restores the
legacy `url.<broker>.insteadOf` contract and removes the direct-only keys.

The escape switch is therefore the ordinary off path, and it must be proven,
not assumed:

1. lane flag off/unset + `bridge cred install` / credgate refresh;
2. revoke canary capabilities **before** restarting the broker, so cached
   installation tokens settle through `DELETE /installation/token`;
3. broker restart with `direct_fetch: false`; the direct route must be 404;
4. keep the nft rate-limit table until real PASS evidence exists.

## 2. Git downlink `-90%` metric caliber

Acceptance metric: control-plane `eth0` **`rx_bytes`** (GitHub -> control
plane git downlink). `tx_bytes` is recorded but is not the acceptance metric.

Sampling: at least 11 consecutive raw counter reads 60 s apart (10 pairs) on
the control-plane interface carrying broker/git traffic. Raw counters are kept
verbatim; a collector may use
`python3 scripts/cred-direct-traffic-sample.py --samples 10 --interval 60 --out <log>`.

Per consecutive pair `(t0, rx0) -> (t1, rx1)`:

```
dt_s           = t1 - t0
delta_MiB/min  = (rx1 - rx0) / 1048576 * 60 / dt_s
```

The 60 s normalization is mandatory when an interval drifts; do not round the
raw counters first.

Baselines and the 90% target:

| Baseline | Unchanged git downlink | 90% target |
|---|---|---|
| broker proxy rate-limited (normal) | 96 MiB/min | **<= 9.6 MiB/min** |
| broker proxy unlimited (only if the limit was removed) | 483 MiB/min | **<= 48.3 MiB/min** |

Verdict rules (executable in `scripts/cred-direct-traffic-evidence.py`):

- **PASS**: at least 10 pairs and at least 8 of 10 pairs `<= target`, and
  every remaining pair `< 96 MiB/min`.
- **FAIL**: at least 10 pairs but the PASS rule is missed.
- **UNKNOWN**: fewer than 10 pairs, malformed lines, non-increasing
  timestamps, a counter reset, or no trustworthy evidence. Short/malformed
  evidence is **never** PASS.
- An idle control-plane baseline may be subtracted only when it was recorded
  in the same window; report both raw and subtracted values.
- Any fetch/auth failure on the canary lane, any unexpected push/ref_allow
  change, or any token/PEM leak signal is an immediate FAIL regardless of the
  byte numbers.

Evaluate a captured log:

```
python3 scripts/cred-direct-traffic-evidence.py --baseline rate-limited <log>
# exit 0 PASS, 1 FAIL, 2 UNKNOWN
```

Evidence bundle for a real run: raw log, interface name, baseline, exact
command, canary lane/repository, flag state, broker/git heads, and the
functional-check output. Byte numbers alone are not a canary.

## 3. Fail-first acceptance + escape-switch fixture

`python3 scripts/cred-flag-canary-r2-1218-acceptance.py` runs 40 disposable
checks against the real small cred CLIs from this worktree:

- real `cred-broker` with a temp config, an ephemeral fake RSA key (never the
  production key entry) and a loopback fake GitHub API;
- single-repo mint narrowing (`repository_ids:[1463997650]`,
  `contents:read,metadata:read`), cache reuse, cross-repo/malformed/non-443
  denial, non-GitHub host gets no credential, store/erase no-op;
- the **escape switch really executed**: flag-on temp gitconfig -> flag-off
  install -> legacy rewrite restored, direct-only `pushInsteadOf`/`--direct`
  helper/`useHttpPath` removed, unrelated values preserved, push still
  resolves to the broker; helper stops handing a capability to `github.com`;
  revoke settles upstream; broker route is 404 after a `direct_fetch=false`
  restart;
- the downlink caliber through the real evaluator: 9 MiB/min log PASS,
  20 MiB/min FAIL, 5-pair log UNKNOWN, counter-reset log UNKNOWN;
- secret hygiene over broker logs, audit, gitconfig and installer output.

A negative control first runs the escape checker against the flag-on state and
requires it to report failures; the same checker must report none after the
escape. This is the fail-first proof that the check is sensitive rather than a
tautology.

The fixture uses only temp paths and an allowlisted environment (it never
inherits production `BRIDGE_CRED_*`/`GIT_*`), invokes no `nft` command, and
prints no credential value.

## 4. Non-claims

- Production canary: **UNKNOWN**, not PASS.
- `>=90%` production reduction: **UNKNOWN**, not claimed.
- Throttle table: unchanged and still required.
- Merge/deploy: this branch is an acceptance artifact; completion still needs
  merge, deployment, wiring and a real canary run.
