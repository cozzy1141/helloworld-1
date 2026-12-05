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

## Image and deployment evidence

- GitHub Actions run `47465670442` (run 66), head `5982daadd0085aebf0864032f783a683545db0af`, completed `success`.
- GHCR `ghcr.io/stickland1101/colab-lab:5982daa` and `:latest` both returned HTTP 200 with digest `sha256:4fb06c57a849b75dbed26191bd5243d7e84e8f8d75aa0ddae76ffce9d6857b81`.
- Supervisor control-plane evidence: container `colab-colab-lab-1` was rebuilt from rev `5982daa`, reported healthy, and the old image was removed; only `5982daa` and `latest` remain with the same image ID and no dangling image.
- This report-only completion is pushed to `merge/admin-pools-20261205`; main remains `5982daa` and is not moved for documentation.

## Smoke evidence

- Supervisor live check: `GET /` returned 200 with viewport content; `GET /api/session` returned 200; unauthenticated `GET /api/pools` and unauthenticated `POST /api/accounts/import` returned 401. Checks were repeated on `colab.uglycat.cc` and `colab.stickland.top`.
- Supervisor recorded the admin container healthy after rebuild. The unauthenticated import probe could not execute the provider validation because auth correctly stopped it at 401; the authenticated fake-token 422/no-write behavior is covered by the prior evidence below.
- Local admin restart and real-browser 390px capture were not repeated in this resume environment: no local container runtime/browser was available. Conv 3206/3215/3234 evidence is the accepted substitute: fake ModelScope/Kaggle imports produce 422 with no token persistence or response/UI echo, failure inputs clear, and the 390px UI evidence passed.
- Local executable checks completed here: five import/422/no-secret-echo regression tests passed; UI harness passed all 4 cases (`422` per-item error rendering, failure clearing, success path, batch failure clearing).

## Gate and prior evidence

- `floor.include_leased_pools` remains closed: no `include_leased_pools` key was present in supervisor `sched.json`; routing remains Colab-only. No scheduler or enable-gate file was changed.
- Conv 3215/3234 classification stands: the three Chromium resource logs correspond to expected 422 responses and are browser logging behavior, not product JavaScript errors; V4 recorded JS errors 0.
- Defects: none found. Operational limitation: this resume environment could not independently run Docker or a browser, so deployment/container and 390px claims rely on the supervisor measurement and prior accepted evidence.

## Resume completion checkpoint

Gate0 passed; resumed from deployed main `5982daa`. Ancestry was independently confirmed: `7d76c25` and `7b2e48e` are ancestors of `5982daa`.

ADMIN-POOLS-MERGE-DONE
