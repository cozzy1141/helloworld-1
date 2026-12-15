# Executor units bootstrap evidence line (2026-12-15)

Lane: `executor-units-line-1046`
Branch: `fix/executor-units-line-20261215` (base live beta `d29ca344eb00bcf023efdf08a5b62ee7e9a8a375`)
Completion marker: `EXECUTOR-UNITS-LINE-DONE`

## Gate0

- host `55a79afdfda1` (lease host, not `hcss-ecs-47d5`), uid=0
- `/work` present; isolation repo `/work/colab-executor-units-line-1046`; temp only under
  `/tmp/lane-executor-units-line-1046/`
- disk `/` overlay 103G available (>=20G)
- staged credential helper `store --file=/work/gitcred-stage/.git-credentials` can read
  colab-lab beta; live beta head used as branch base (`d29ca344...`, ahead of 7837290);
  no credential values printed or modified

## Evidence chain from 5086

Read `investigate/executor-units-verify-20261215` @ `a56194f28f7a70b4d3e9795180e751b65c65a3f9`
and `reports/executor-units-verify-20261215.md`: `evidence.json` persistence and 42 targeted
tests passed, but the raw bootstrap stdout evidence line `__EXECUTOR_UNITS__` was missing and
the acceptance contract requires `__EXECUTOR_UNITS__=<units list>` including source
image/runtime and profile.

## Minimal change

- `harness/executor_loader.py`
  - add `EVIDENCE_LINE_FILE_NAME = "evidence.line"` next to `evidence.json`
  - add `units_evidence_payload()` producing profile + `source` / `source_kind` /
    `config_source` / `config_path` + units + unit names/count; fallback carries the
    `fallback` object and `source_kind="fallback"` (no credential values)
  - emit exactly one line `__EXECUTOR_UNITS__=<json>` after loading units; persist the
    same payload into `evidence.json` (`evidence_line`, `evidence_line_path`) and write
    the raw line to sibling `evidence.line`; record `evidence_line_path`/`evidence_line_ok`
    in `state.json` (non-fatal on write failure)
- `docs/EXECUTOR.md`: document `__EXECUTOR_UNITS__={...}` and `evidence.line`
- `tests/test_executor_units_line_20261215.py`: offline regression tests for default,
  runtime claude-enabled, and invalid-config fallback cases

## Test results

### Targeted

Command:

```
pytest -q tests/test_executor_runtime_config_20261214.py \
  tests/test_executor_evidence_persist_20261214.py \
  tests/test_executor_yaml_packaging_20261212.py \
  tests/test_executor_units_line_20261215.py
```

- baseline before change: **42 passed in 1.02s**
- after change: **45 passed in 1.05s** (42 existing + 3 new cases)

Additional executor-related subset after change:
`tests/test_executor_loader_phase1_20261212.py tests/test_executor_units_phase5_20261212.py
tests/test_foresight_mcp_executor_20261214.py tests/test_codex_bootstrap_install_20261209.py`
-> **43 passed in 7.53s**.

### Full-repo baseline comparison

Single-process full `pytest` on this lease host exceeds 600s due to pre-existing heavy/hanging
tests (`test_snt2_hazard_estimator.py` and others). To get a deterministic comparison, every
`tests/test_*.py` file was run with a per-file 45s timeout before and after the change:

| run | files | rc=0 | rc=1 (env/config failures) | rc=124 (45s timeout) |
|-----|-------|------|----------------------------|----------------------|
| baseline | 104 | 91 | 7 | 6 |
| after | 105 | 92 | 7 | 6 |

The +1 passing file is the new `tests/test_executor_units_line_20261215.py`. The same 7 files
fail in both runs (`test_colab_auth.py`, `test_config.py`, `test_env_report.py`,
`test_login_finish.py`, `test_login_start.py`, `test_remote_runner.py`, `test_run_remote.py`),
and timeouts are the same pre-existing slow files (with `kaggle_lease`/`admin_drive` swapping
under 3-way parallel load); no new failures were introduced. Collection baseline:
2235 tests collected.

## Three-case evidence-line samples

Each sample was produced offline in `/tmp/lane-executor-units-line-1046/samples` via
`executor_lease._executor_bundle()` + `ExecutorLoader.install()`. For all three:
`fatal=[]`, `evidence.json["evidence_line"] == line`, and sibling `evidence.line == line + "\n"`
are true.

### 1) Default (no runtime config -> image/default, units pi + pi-acp-pkg)

```text
__EXECUTOR_UNITS__={"config_path": "/work/colab-executor-units-line-1046/executor.yaml", "config_source": "image", "profile": "default", "source": "image", "source_kind": "image", "unit_count": 2, "unit_names": ["pi", "pi-acp-pkg"], "units": [{"cache": "miss", "detail": "installed:1.8.0", "installer": "npm", "kind": "agent", "marker_hit": false, "name": "pi", "required": true, "section": "agents", "sha256": "acc6226a22498b533b9d12c1bca2b4f6d91cd47b1c8e27f17e2d393870bad04a", "status": "ok", "version": "1.8.0"}, {"cache": "miss", "detail": "downloaded", "installer": "artifact", "kind": "artifact", "marker_hit": false, "name": "pi-acp-pkg", "required": true, "section": "artifacts", "sha256": "a353fd72d9fcefa7d20c3bfbe757c68c43015e2ae22b8c49bfbd80dffde959e8", "status": "ok", "version": "1"}]}
```

Persisted units: `pi, pi-acp-pkg`; origin `{'path': '/work/colab-executor-units-line-1046/executor.yaml', 'source': 'image'}`.

### 2) Runtime config with claude enabled (config-dir/runtime, units claude + pi + pi-acp-pkg)

```text
__EXECUTOR_UNITS__={"config_path": "/tmp/lane-executor-units-line-1046/samples/cfg/executor/executor.yaml", "config_source": "config-dir", "profile": "default", "source": "config-dir", "source_kind": "runtime", "unit_count": 3, "unit_names": ["claude", "pi", "pi-acp-pkg"], "units": [{"cache": "miss", "detail": "downloaded", "installer": "artifact", "kind": "agent", "marker_hit": false, "name": "claude", "required": false, "section": "agents", "sha256": "0a949053b3faa58866f4e0baf9b6806e6a22529bf450c9d027fbe27fa8458623", "status": "ok", "version": "0.109.1"}, {"cache": "miss", "detail": "installed:1.8.0", "installer": "npm", "kind": "agent", "marker_hit": false, "name": "pi", "required": true, "section": "agents", "sha256": "acc6226a22498b533b9d12c1bca2b4f6d91cd47b1c8e27f17e2d393870bad04a", "status": "ok", "version": "1.8.0"}, {"cache": "miss", "detail": "downloaded", "installer": "artifact", "kind": "artifact", "marker_hit": false, "name": "pi-acp-pkg", "required": true, "section": "artifacts", "sha256": "a353fd72d9fcefa7d20c3bfbe757c68c43015e2ae22b8c49bfbd80dffde959e8", "status": "ok", "version": "1"}]}
```

Persisted units: `claude, pi, pi-acp-pkg`; origin `{'path': '/tmp/lane-executor-units-line-1046/samples/cfg/executor/executor.yaml', 'source': 'config-dir'}`.

### 3) Invalid runtime config fallback (image-fallback, inline fallback, lease install unaffected)

```text
__EXECUTOR_UNITS__={"config_path": "/work/colab-executor-units-line-1046/executor.yaml", "config_source": "image-fallback", "fallback": {"path": "/tmp/lane-executor-units-line-1046/samples/cfg/executor/executor.yaml", "reason": "ConfigError: YAML/JSON \u89e3\u6790\u5931\u8d25: Expecting property name enclosed in double quotes: line 1 column 3 (char 2)", "source": "config-dir"}, "profile": "default", "source": "image-fallback", "source_kind": "fallback", "unit_count": 2, "unit_names": ["pi", "pi-acp-pkg"], "units": [{"cache": "miss", "detail": "installed:1.8.0", "installer": "npm", "kind": "agent", "marker_hit": false, "name": "pi", "required": true, "section": "agents", "sha256": "acc6226a22498b533b9d12c1bca2b4f6d91cd47b1c8e27f17e2d393870bad04a", "status": "ok", "version": "1.8.0"}, {"cache": "miss", "detail": "downloaded", "installer": "artifact", "kind": "artifact", "marker_hit": false, "name": "pi-acp-pkg", "required": true, "section": "artifacts", "sha256": "a353fd72d9fcefa7d20c3bfbe757c68c43015e2ae22b8c49bfbd80dffde959e8", "status": "ok", "version": "1"}]}
```

Persisted units: `pi, pi-acp-pkg`; origin `{'path': '/work/colab-executor-units-line-1046/executor.yaml', 'source': 'image-fallback', 'fallback': {'path': '/tmp/lane-executor-units-line-1046/samples/cfg/executor/executor.yaml', 'source': 'config-dir', 'reason': 'ConfigError: YAML/JSON 解析失败: Expecting property name enclosed in double quotes: line 1 column 3 (char 2)'}}`;
`fatal=[]` shows the fallback does not break the lease pool/bootstrap.
