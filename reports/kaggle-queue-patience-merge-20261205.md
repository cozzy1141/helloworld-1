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
- Full bilateral vs new main (9bddea9 code-identical to e9dcae8): DONE in this executor env, `--ignore=tests/test_snt2_hazard_estimator.py`: merge tree **25F/1283P** (422.6s), new main 9bddea9-tree **25F/1279P** (291.0s); FAILED sets sorted byte-identical, **symdiff=0**; passed +4 = new patience tests. Slow file tests/test_snt2_hazard_estimator.py re-run separately on merge side in background (see final addendum; SNT-4 lane already recorded it 9P/0F on both its sides and patience touches no snt2 code).
- Pre-push main check and merge push: see Status section below (filled at push time).

## Status

- SNT-4 landed head: 00dac16fef0beff0cc867d60f18b0db6550d16ef in main e9dcae8dd467193a6a75b0871bfa2dc51b677c54; main then 9bddea9356dba1130f109280782aa44fdf0a2118 (docs-only)
- New main head (ours): PENDING (merge push not yet done; bilateral first)
- Bilateral reconciliation: DONE vs new main 9bddea9 (25F both, symdiff 0, +4 passed)
- Directed tests: 88 passed post-rebase
- GH Actions run: PENDING
- Image rev: PENDING
- Controller pid / params readback: PENDING
- register semantics file:line: PENDING
- Old image deletion: PENDING

KAGGLE-QUEUE-PATIENCE-MERGE-PENDING (skeleton, not a final marker)
