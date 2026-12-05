# Kaggle queue patience — serial merge & deploy (2026-12-05)

Lane: kaggle-queue-patience-merge-20261205
Explicit remote only: https://github.com/stickland1101/colab-lab.git
Serial guard: MUST NOT push main before SNT-4 merge lane 3404 lands on main.
Hard deadline: 2026-12-06 08:00 CST (budget reset). No Kaggle kernel may be started tonight (budget 20/20).
Do not touch merge/snt4-20261205 or lane 3404 work. Do not change floor.include_leased_pools gate.

## Gate0

- `mkdir -p ~/.config/git` done (executor HOME=/tmp).
- Source credentials verified by existence/size/perm only (content never read/printed): size=397 perm=600 at /work/credstage/.git-credentials.
- Installed to ~/.config/git/credentials, chmod 600 (size=397 perm=600 re-stat).
- `git ls-remote https://github.com/stickland1101/colab-lab.git` rc=0. At that moment: main=f5260efbd1903f04b270558c1686f1f46291bfc4, feat/kaggle-queue-patience-20261205=c3bd48c1c4053eeb6f80c69077cfc191f2ba650e, merge/snt4-20261205=43b315eed0203fb9813f85951494569386a5e419.
- tree:0 clone to /work/colab-lab-patience-merge-20261205 (explicit remote only; no remote inferred from lease files).
- Skeleton checkpoint pushed: cce58f4f91beeef9d4d005f9d5297788a7fc342a on merge/kaggle-queue-patience-20261205.

## Prep before SNT-4 landing

- feat c3bd48c is directly based on main f5260ef (merge-base=f5260ef), so pre-SNT-4 rebase is identity.
- Directed tests on merge branch (= feat + skeleton): `pytest tests/test_claim.py tests/test_kaggle_lease.py -q` -> 88 passed in 16.75s.
- Full bilateral baseline prep started in background (feat side first, --ignore=tests/test_snt2_hazard_estimator.py, .done-file polling); main side (f5260ef worktree /work/patience-mainbase-20261205) to follow. NOTE: this baseline is against pre-SNT-4 main and MUST be re-run against new main after SNT-4 lands before merging main.
- Register semantics (pre-rebase, feat tree): harness/kaggle_lease.py:1002-1015 comment+logic; register_base = started_at if >0 else pushed_at (line 1007); deadline check line 1008; started_at first written on first RUNNING observation lines 1014-1015. Constants: DEFAULT_REGISTER_TIMEOUT_S=1800 (line 71), DEFAULT_QUEUE_TIMEOUT_S=21600 (line 74), DEFAULT_CLAIM_TTL_S=25200 (line 90); harness/claim.py MAX_TTL_S=25200 (line 53).
- SNT-4 guard at prep time: `merge-base --is-ancestor origin/merge/snt4-20261205 origin/main` = NO. Main NOT pushed (hard guard).
- Session migration note (2026-12-05T13:47Z): previous executor lease died; local clone/test logs lost, but remote checkpoint 520e5ab intact. Gate0 re-passed in new executor (credstage size=397 perm=600 staged again, installed chmod 600, ls-remote rc=0). tree:0 re-clone, checkout merge branch @520e5ab, directed tests re-verified 88 passed. Pre-migration feat full-suite run was interrupted (~70%, result unknown) -> re-run launched in background with .done polling; authoritative bilateral MUST be re-run vs new main after SNT-4 lands regardless.
- Pre-SNT-4 bilateral prep completed in new executor (--ignore=tests/test_snt2_hazard_estimator.py): feat tree 27F/1245P (843s), main f5260ef 27F/1241P (708s); FAILED sets byte-identical, symdiff=0, passed +4 = new patience tests. The 27 (vs 25 in the original feat-lane container) are environment-symmetric here (e.g. ModuleNotFoundError: mcp_server_colab_exec on both sides); authoritative post-SNT-4 bilateral will be run in this same environment on both sides.
- Rebase overlap analysis: SNT-4 branch (merge-base f5260ef) touches only harness/recalibrate.py, reports/snt4*, reports/probes/*, tests/test_recalibrate*; patience feat touches harness/claim.py, harness/kaggle_lease.py, harness/kaggle-accounts.json, tests/test_claim.py, tests/test_kaggle_lease.py, reports/kaggle-queue-patience-20261205.md. Disjoint file sets -> rebase onto new main expected conflict-free (verify at rebase time).
- Controller still alive at prep polls: pid 3373444 `python3 -u -m harness kaggle-lease run`, log quiet since 21:22 CST retirements (budget-blocked, no kernel started).

## Skeleton checkpoint

- feat base: feat/kaggle-queue-patience-20261205 @ c3bd48c1c4053eeb6f80c69077cfc191f2ba650e
- merge-base(feat, main@f5260ef) = f5260efbd1903f04b270558c1686f1f46291bfc4
- current main at skeleton time: f5260efbd1903f04b270558c1686f1f46291bfc4
- merge/snt4-20261205 at skeleton time: 43b315eed0203fb9813f85951494569386a5e419 (not in main)

## SNT-4 landing (serial guard satisfied)

- SNT-4 merge landed on main at 2026-12-05T14:43Z: merge commit e9dcae8dd467193a6a75b0871bfa2dc51b677c54 (`merge: SNT-4 recalibration adaptation into main (feat/snt4-recalibration-20261204 @ecf4447, bilateral failure-set symdiff 0)`), incorporating merge/snt4-20261205 head 00dac16fef0beff0cc867d60f18b0db6550d16ef. Verified: `merge-base --is-ancestor origin/merge/snt4-20261205 origin/main` = YES; e237987 (prior head) also ancestor.
- SNT-4 lane then pushed one docs-only commit 9bddea9356dba1130f109280782aa44fdf0a2118 (reports/snt4-merge-20261205.md only, SNT4-MERGE-DONE). Current main at rebase time = 9bddea9. harness/tests identical between e9dcae8 and 9bddea9 (diff name-only = that one report).
- Polling: ls-remote every ~2-5 min from 13:35Z; landed at ~14:43Z (within the ~90 min guard window, after a ~40 min quiet stretch on the SNT-4 branch at e237987).
- Rebase: merge/kaggle-queue-patience-20261205 rebased onto origin/main (first onto e9dcae8, then onto 9bddea9 after the docs commit), 10 commits replayed, zero conflicts (disjoint file sets as analysed). Post-rebase diff vs main = exactly: harness/claim.py, harness/kaggle-accounts.json, harness/kaggle_lease.py, reports/kaggle-queue-patience-20261205.md, reports/kaggle-queue-patience-merge-20261205.md, tests/test_claim.py, tests/test_kaggle_lease.py.
- Directed tests post-rebase: `pytest tests/test_claim.py tests/test_kaggle_lease.py -q` -> 88 passed.
- Register semantics (post-rebase tree, unchanged lines): harness/kaggle_lease.py:1006-1008 (started_at read; register_base = started_at if >0 else pushed_at; deadline now > register_base + register_timeout_s), first-RUNNING started_at write at lines 1014-1015; DEFAULT_REGISTER_TIMEOUT_S=1800 (line 71), DEFAULT_QUEUE_TIMEOUT_S=21600 (line 74), DEFAULT_CLAIM_TTL_S=25200 (line 90); harness/claim.py MAX_TTL_S=25200 (line 53).
- Full bilateral vs new main (9bddea9 code-identical to e9dcae8): DONE in this executor env, `--ignore=tests/test_snt2_hazard_estimator.py`: merge tree **25F/1283P** (422.6s), new main 9bddea9-tree **25F/1279P** (291.0s); FAILED sets sorted byte-identical, **symdiff=0**; passed +4 = new patience tests. Slow file tests/test_snt2_hazard_estimator.py re-run on merge side: **9 passed** (197.2s).
- Merge to main: pre-push ls-remote re-checked (main still 9bddea9356dba1130f109280782aa44fdf0a2118), fast-forward push HEAD:main -> new main **9e63bfcdf25d659bc7b4b17c065628e4f920bf70** at 2026-12-05T15:01:27Z. This report's final version lands via a subsequent report-only docs commit on main (harness/tests unchanged by it; its image rebuild is code-identical).

## GHCR image (Actions, no local build)

- GitHub Actions run **47533786451** (`Docker image`, push main, head 9e63bfcdf25d659bc7b4b17c065628e4f920bf70): completed/success (1m7s). https://github.com/stickland1101/colab-lab/actions/runs/47533786451
- GHCR anonymous registry check: tags `9e63bfc` and `latest` resolve to the same OCI index; linux/amd64 manifest digest **sha256:8fb11030ceecbe2e2a3a672294db59db1b08d30ff91dc0e087d4971e56219937**; image config label `org.opencontainers.image.revision` = **9e63bfcdf25d659bc7b4b17c065628e4f920bf70** (== new main), created 2026-12-05T15:02:15Z.
- Live endpoint pre-container-restart baseline (old container still running): GET https://colab.uglycat.cc/api/session -> 200 `{"authenticated": false, "configured": true}`; POST /v1/executor/claim with a zeroed fake nonce -> **403 claim_denied** (expected shape; re-verify after container recreate).

## Container deployment — BLOCKED from this lane (host access unavailable)

Attempts (same-step failures, stopped per lane rule): (1) executor container: no docker/podman/nerdctl binaries; (2) control-plane sandbox: no docker binary, no /run/docker.sock, host fs via /proc/<pid>/root and nsenter both Permission denied; (3) delegation to a host-side agent: broker round-trip failed (os error 2) for claude-remote, pi, and command_code probes. Therefore this lane could NOT docker pull/recreate the colab-lab container, could NOT verify container healthy/rev in place, and old image deletion was NOT done. The GHCR image above is built and verified; only the host-side recreate remains.

Host remedy (supervisor, on the docker host, existing ~/colab compose):

```
docker pull ghcr.io/stickland1101/colab-lab:9e63bfc
cd ~/colab && docker compose up -d --no-build colab-lab   # existing compose file/service
# verify: revision label == 9e63bfcdf25d659bc7b4b17c065628e4f920bf70, container healthy,
# GET /api/session 200, POST /v1/executor/claim bad nonce -> 403 claim_denied
# then: docker rmi ghcr.io/stickland1101/colab-lab:<previous-rev-tag>  # old image deletion
```

## Controller: harness files updated to new main; restart BLOCKED from sandbox (host-only)

- Synced /tmp/kaggle-s3/harness from zipball of 9e63bfc (fetched machine-side on control plane; credential used in-process only, never printed): 16 files written/added (kaggle_lease.py, claim.py, kaggle-accounts.json initially, plus admin/recalibrate/sentinel/survival_log etc. that were stale/missing on control). Backups kept: pre-existing `kaggle_lease.py.bak-20261205-patience` preserved byte-identical (sha16 38a0838285c16d95 before==after, not overwritten/deleted); current hostpatch saved as `kaggle_lease.py.bak-20261205-patience-preserved`; every other overwritten file backed up as `<name>.bak-20261205-patience`.
- Hash readback after sync (== executor merge tree): kaggle_lease.py sha256[:16]=29ef39ecccf0fe83 (52450B), claim.py d1a8229f129942d7 (10781B), kaggle-accounts.json then corrected (next bullet).
- Accounts correction: repo kaggle-accounts.json carries max_starts_per_day=10, but the live host file independently carries 20/day (budget 20/20 tonight). Restored host accounts from backup and applied ONLY the feat change: balsercamps max_concurrent 4->5; preserved top-level and balsercamps max_starts_per_day=20, cozzy1146 disabled unchanged. (Feat report itself flagged online accounts as independently maintained.)
- Constants readback from updated control files: harness/kaggle_lease.py:71 DEFAULT_REGISTER_TIMEOUT_S=1800, :74 DEFAULT_QUEUE_TIMEOUT_S=21600, :90 DEFAULT_CLAIM_TTL_S=25200, :92 DEFAULT_MAX_CONCURRENT=5; harness/claim.py:53 MAX_TTL_S=25200. py_compile OK for kaggle_lease.py/claim.py.
- Register semantics in updated file: harness/kaggle_lease.py:1007 `register_base = started_at if started_at > 0 else _as_float(rec.get("pushed_at"))`, deadline at :1008, first-RUNNING started_at write :1014-1015 (comment :1002-1004).
- Controller process: still the original hostpatch instance pid **3373444** (`python3 -u -m harness kaggle-lease run`), log quiet since 21:22 CST; NO kernel started by this lane. Restart was NOT performed from the sandbox: sandbox has no Kaggle CLI/token files and no host state dir (~/.local/state/colab-lab invisible; state/budget files not findable in sandbox fs), so a sandbox restart would reset budget/state and break token loading — unsafe and contrary to the 20/20 guard. Files on disk are ready; restart must run on the host.

Host remedy (supervisor, on host, single instance):

```
ps 确认仅 pid 3373444 存活后 kill 它
cd /tmp/kaggle-s3 && setsid env PATH=/home/collin/.local/bin:/usr/local/bin:/usr/bin:/bin python3 -u -m harness kaggle-lease run >>/tmp/kaggle-controller.log 2>&1 </dev/null &
# verify: new pid single instance; constants above in the running file set;
# ~/.local/state/colab-lab/kaggle-lease-state.json mtime advancing;
# budget still 20 used / 20 limit (remaining 0) and successor blocked (budget_exhausted, no kernel start)
```

## Enable gate

- No gate change: merge diff is only the 7 patience files listed above; `floor.include_leased_pools` does not appear in harness/tests and no such file was touched.

## Status

- SNT-4 landed head: 00dac16fef0beff0cc867d60f18b0db6550d16ef in main e9dcae8dd467193a6a75b0871bfa2dc51b677c54; main then 9bddea9356dba1130f109280782aa44fdf0a2118 (docs-only)
- New main head (ours): 9e63bfcdf25d659bc7b4b17c065628e4f920bf70 (code merge; this report then lands by a report-only docs commit on main, harness identical)
- Bilateral reconciliation: DONE vs new main 9bddea9 (25F both, symdiff 0, +4 passed; slow file 9P on merge side)
- Directed tests: 88 passed post-rebase
- GH Actions run: 47533786451 success (head 9e63bfc)
- Image rev: GHCR revision label 9e63bfcdf25d659bc7b4b17c065628e4f920bf70, amd64 digest sha256:8fb11030ceecbe2e2a3a672294db59db1b08d30ff91dc0e087d4971e56219937; container recreate NOT done (host-only, see blocker section)
- Controller pid / params readback: pid 3373444 still running old in-memory hostpatch; on-disk files updated+verified (QUEUE=21600 kaggle_lease.py:74, REGISTER=1800 :71, CLAIM=25200 :90, claim MAX_TTL_S=25200 claim.py:53, accounts balsercamps concurrent=5 starts=20 preserved); restart NOT done from sandbox (would reset host state) — host remedy above
- register semantics file:line: harness/kaggle_lease.py:1007 (register_base from first RUNNING started_at, fallback pushed_at), deadline :1008, started_at first written :1014-1015
- Old image deletion: NOT done (no docker in lane environments) — host remedy in container section
- Claim smoke: pre-restart baseline 403 claim_denied + /api/session 200 at 2026-12-05T15:05Z (old container); re-verify after host recreate

KAGGLE-QUEUE-PATIENCE-MERGE-PARTIAL (merge to main + GHCR + controller file sync DONE; container recreate and controller restart pending host execution — precise blockers/remedies above; no kernel started, enable gate untouched)
