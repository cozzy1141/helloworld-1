# Kaggle nonce merge verification — 2026-12-04

## Scope

- Explicit remote: https://github.com/stickland1101/colab-lab.git
- Source `main`: `af7ed1fd38e8136d395349cb790e1d5b05d846c3`
- Source fix: `7a6313e4a4dc40238b35d5dd8468dfa03102da4`
- Verification branch: `verify/kaggle-nonce-20261204`
- Verification report: [`reports/kaggle-nonce-verify-20261204.md`](https://github.com/stickland1101/colab-lab/blob/436efba114142b7134fbdd3425903d5ab2cef4f2/reports/kaggle-nonce-verify-20261204.md)
- Pre-merge verification recorded there: segment 1 targeted `71 passed`, static scan zero hits, four-field probe `15/15`; segment 2 symmetric full-suite failure sets, new failures `0`.

## Merge

- Merge method: `--no-ff`
- Merge commit: `484ff170a84876923fe85f7db8422ad053bf7c6a`
- Merge parents: `af7ed1fd38e8136d395349cb790e1d5b05d846c3`, `7a6313e4a4dc40238b35d5dd8468dfa03102da4`
- Working checkpoint branch: `kaggle-merge-20261204`

## Targeted tests

Command:

```text
python -m pytest -q tests/test_claim.py tests/test_kaggle_lease.py
```

Result: `71 passed in 14.56s`.

## Full-suite comparison

Both runs used the same container and the same pytest invocation with JUnit output:

```text
python -m pytest -q --junitxml=<result.xml>
```

| Tree | Testcases | Passed | Failed | Failure nodeid set |
|---|---:|---:|---:|---|
| Merge tree `484ff17` | 1151 | 1126 | 25 | identical to baseline |
| Pre-merge `main` `af7ed1f` | 1141 | 1116 | 25 | identical to merge tree |

Failure-set comparison:

- `main-only` failure nodes: `0`
- `merge-only` failure nodes: `0`
- Symmetric difference: empty
- New failures: `0`
- Single-sided failures to re-run qualitatively: none, because the failure sets are identical.

The 10 additional testcases present after the merge all passed. The shared 25 failures are environment and optional-dependency assumptions already present on both sides; they are not new merge failures.

## Final checks

- No deployment performed.
- No local package build performed.
- No enablement gate changed.
- No Kaggle kernel was pushed or executed.
- No secret, token, or nonce plaintext was printed.
