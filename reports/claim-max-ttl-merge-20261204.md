# Claim MAX_TTL_S merge report (conv2992)

## Premise

- Explicit remote: `https://github.com/stickland1101/colab-lab.git`.
- Gate0 verified the baseline `main` at `dfedcd985d6a050c93fc23e12160209b9496398c`, the fix TIP at `bf5cc587b5d66f9179106b57aabc146020ea79ca`, and the checkpoint branch before finalization at `69733979f5cb9bd2f07a998e8b54e9d8c7429368`.
- The fix TIP is rooted at code pin `c7c18fb50f19b0ddbadbc46a7388f75091468591`; the only path between that pin and the TIP is the report under `reports/`, so the verified code pin remained unchanged.
- Credentials staging was verified as 397 bytes with mode 0600, and Git used `store --file=/work/credstage/.git-credentials`.

## Merge

- Merge commit: `cfe5973e8c8f54742daaceea605bf0ca0cc59390`.
- Parents: baseline `dfedcd985d6a050c93fc23e12160209b9496398c` and TIP `bf5cc587b5d66f9179106b57aabc146020ea79ca`.
- The merge used the `ort` strategy and completed without conflicts. `git diff --name-only cfe5973e8c8f54742daaceea605bf0ca0cc59390 bf5cc587b5d66f9179106b57aabc146020ea79ca` was empty.

## Targeted and TTL validation

- Python 3.13.18, pytest 8.4.2, and Kaggle CLI 2.2.5 were installed in a fresh venv; the venv `bin` directory was first on PATH and `shutil.which("kaggle")` resolved to that venv.
- `tests/test_claim.py tests/test_kaggle_lease.py tests/test_modelscope_lease.py`: **129 passed**.
- TTL probe assertions passed: `MAX_TTL_S == 7200`, requested 5400 produced effective 5400, and requested 7201 produced effective 7200. The probe did not print nonce or token values.

## Full test comparison

- Merge tree `cfe5973e8c8f54742daaceea605bf0ca0cc59390`: **1199 total / 1190 passed / 9 failed**.
- Baseline `dfedcd985d6a050c93fc23e12160209b9496398c`: **1193 total / 1184 passed / 9 failed**. The baseline venv explicitly installed `kaggle==2.2.5` and `six==1.17.0`, matching the verification environment.
- The failure-set symmetric difference was **0**. The nine failures were common to both sides:
  - `tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status`
  - `tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env`
  - `tests/test_env_report.py::CollectHostTest::test_keys_present`
  - `tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys`
  - `tests/test_run_remote.py::MainTest::test_main_artifact_written`
  - `tests/test_run_remote.py::MainTest::test_main_remote_failure_rc`
  - `tests/test_run_remote.py::MainTest::test_main_returns_remote_rc`
  - `tests/test_run_remote.py::MainTest::test_no_args_returns_2`
  - `tests/test_run_remote.py::MainTest::test_template_executes_locally`
- The FullA and FullB runs were complete; no cpu_runner re-run was needed because both independently observed the same nine IDs.

## Remote verification

- Before the final push, `main` remained at `dfedcd985d6a050c93fc23e12160209b9496398c` and the checkpoint branch contained all validation records.
- After pushing this report with the merge tree, remote verification confirmed that `main` contains merge commit `cfe5973e8c8f54742daaceea605bf0ca0cc59390`, TIP `bf5cc587b5d66f9179106b57aabc146020ea79ca`, and code pin `c7c18fb50f19b0ddbadbc46a7388f75091468591` as ancestors, and that this report exists on `main`.
- The checkpoint branch was synchronized to the same final commit after the `main` push.

No deployment, local packaging, Kaggle kernel push, or enable-gate change was performed.
