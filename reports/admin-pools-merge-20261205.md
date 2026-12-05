# Admin leased pools merge report — 2026-12-05

## Scope

- Remote: `https://github.com/stickland1101/colab-lab.git`
- Main dispatch head: `7d76c25e9b0fb0e68ee01c5037bb50127dd689bd`
- Candidate: `fix/admin-pools-probe-20261205` at `455711d59baef5958e3c9f8650ffc173eb667d53`
- Merge branch: `merge/admin-pools-20261205`
- Enable gate: `floor.include_leased_pools` remains disabled.

## Rebase conflict disposition

- Candidate `455711d` rebased onto main `7d76c25` as `6cc58d4`.
- Git reported 36 replayed commits and zero conflicts.
- Changed paths are limited to `harness/admin_app.py`, `harness/admin_pools.py`, `harness/admin_ui.html`, the pool tests/evidence scripts, and pool reports.
- `harness/sentinel.py` and `harness/kaggle_lease.py` have zero candidate diff; SNT-3 and Kaggle foldback remain from main unchanged.

## Bilateral pytest accounting

- Main: 1,197 passed, 25 failed, 1,222 collected.
- Candidate: 1,197 passed, 25 failed, 1,222 collected.
- Failure-set symmetric difference: 0; all 25 failures are the pre-existing missing `mcp_server_colab_exec` environment dependency.
- Candidate pool-directed run: `tests/test_admin_leased_pools.py` passed (22); `tests/test_admin_app.py` had 49 passed and 1 environment-only optional-dependency assertion failure.
- The missing dependency is `mcp_server_colab_exec`; the same failure is present on main and candidate.

## Image and smoke evidence

Pending.

## Prior evidence

- Conv 3215 V2/V3/V4 passed; expected 422 resource logs are Chromium behavior and are not product console errors.

ADMIN-POOLS-MERGE-PARTIAL (in progress)

## Resume completion checkpoint

Gate0 passed; resumed from deployed main `5982daa`.
