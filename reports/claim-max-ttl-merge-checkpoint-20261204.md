# Claim MAX_TTL_S merge checkpoint (conv2992)

## Premise

- Explicit remote: `https://github.com/stickland1101/colab-lab.git`.
- `ls-remote` verified baseline `main` = `dfedcd985d6a050c93fc23e12160209b9496398c`, TIP = `bf5cc587b5d66f9179106b57aabc146020ea79ca`.
- `c7c18fb50f19b0ddbadbc46a7388f75091468591` is an ancestor of TIP; the only changed path between pin and TIP is `reports/claim-max-ttl-20261204.md`.
- Credentials staging verified: 397 bytes, mode 0600, explicit store helper. Initial push created the checkpoint branch at the baseline and demonstrated remote write access. This commit records the premise.

## Merge

- Local `main`: `cfe5973e8c8f54742daaceea605bf0ca0cc59390`, an `ort` merge with no conflicts. Parents: baseline `dfedcd9` and TIP `bf5cc58`. This merge is already reachable from the checkpoint branch; remote `main` has not been pushed.

## Targeted

- Python 3.13.18, pytest 8.4.2, Kaggle CLI 2.2.5 resolved from the new venv via PATH.
- `tests/test_claim.py tests/test_kaggle_lease.py tests/test_modelscope_lease.py`: **129 passed** in 16.40 s.
- TTL probe: `MAX_TTL_S == 7200`, 5400 → 5400 and 7201 → 7200. No nonce/token values printed.

## FullA

- Test tree: `cfe5973e8c8f54742daaceea605bf0ca0cc59390`; clean checkout, Python 3.13.18, pytest 8.4.2, Kaggle CLI 2.2.5 from `/work/claim2992-fulla-venv/bin`, with the venv `bin` first on PATH. HOME and TMPDIR were isolated.
- Targeted confirmation immediately before the full run: `tests/test_claim.py tests/test_kaggle_lease.py tests/test_modelscope_lease.py` — **129 passed** in 17.67 s.
- Full command: `pytest -q --tb=short --junitxml=/work/claim2992-fulla-results/full.xml`.
- Full result: **1199 total / 1190 passed / 9 failed**, completed in 176.03 s. The pytest process returned 1 because the nine expected shared failures were present. JUnit was written before process exit.
- Failure IDs (all nine, matching the verification report):
  - `tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status`
  - `tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env`
  - `tests/test_env_report.py::CollectHostTest::test_keys_present`
  - `tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys`
  - `tests/test_run_remote.py::MainTest::test_main_artifact_written`
  - `tests/test_run_remote.py::MainTest::test_main_remote_failure_rc`
  - `tests/test_run_remote.py::MainTest::test_main_returns_remote_rc`
  - `tests/test_run_remote.py::MainTest::test_no_args_returns_2`
  - `tests/test_run_remote.py::MainTest::test_template_executes_locally`
- FullA conclusion: the observed failure set contains exactly the expected nine IDs; no additional failure was observed. Baseline-side re-run and main push are deferred to the next segment as instructed.

## FullB

- Test tree: baseline `dfedcd985d6a050c93fc23e12160209b9496398c`; clean checkout, Python 3.13.18, pytest 8.4.2, Kaggle CLI 2.2.5 from `/work/claim2992-fullb-venv/bin`, with the venv `bin` first on PATH. Baseline requirements were installed with explicit `kaggle==2.2.5` and `six==1.17.0`; HOME and TMPDIR were isolated.
- Full command: `pytest -q --tb=short --junitxml=/work/claim2992-fullb-results/full.xml`.
- Full result: **1193 total / 1184 passed / 9 failed**, completed in 180.69 s. The pytest process returned 1 because the nine expected shared failures were present; JUnit was written.
- Failure ID comparison against FullA: **9 baseline failures, 9 merge-tree failures, symmetric difference 0**. All nine IDs are the shared list recorded in FullA: `test_check_optional_deps_reports_status`, `test_defaults_with_clean_env`, `test_keys_present`, `test_runtime_quirks_keys`, `test_main_artifact_written`, `test_main_remote_failure_rc`, `test_main_returns_remote_rc`, `test_no_args_returns_2`, and `test_template_executes_locally` under their recorded test classes and files.
- FullB conclusion: the baseline and merge-tree failure sets match exactly; no cpu_runner re-run was needed. The checkpoint is ready for the final report and main push.
