# provisioning not landing on e563ec0 — DONE (2026-12-18)

Branch: `fix/provisioning-not-landing-e563ec0-20261218`  
Marker: `PROVISIONING-NOT-LANDING-E563EC0-DONE`

## Root cause

Four-repo provisioning was only embedded in the one-shot lease bootstrap
(`harness/colab_templates.py:2329` renders
`workspace_provision_state = run_workspace_provision(work_root="/work")`).
Fresh leases call `build_bootstrap` from `executor_lease._bootstrap`
(`harness/executor_lease.py:6998`), but an already-active lease created before
`e563ec0` never re-runs bootstrap, and the monitor loop had no provisioning
maintenance path (`harness/executor_lease.py:7720-7760` pre-fix). Therefore
`/work/.colab-lab/workspace-provision.json` and repo `.git` checkouts were
never written on the existing e563ec0 runtime even though the code was merged.

Production evidence:

* `/work/.colab-lab` contained only `pi-acp-pkg.sha256` and
  `harness/okx_hygiene.py` (20:01:44 UTC); directory mtime stayed 20:02:18 UTC,
  with no `workspace-provision.json` or `provision-tmp`.
* `/work/{bridge,colab-lab,newapi,one-agent}` had only `.pi/`; `find` found no
  `.git`; canary lanes at 20:30–20:34 cloned under `/tmp/lane-canary-e563-*`.
* `e563ec0` commit time is 20:22:35 UTC, after the runtime lease was already
  active (`/work/.executor/state.json` 20:02:18, bridge serve pid 7764 started
  20:02:48 UTC).

Caller verification: `harness/executor_lease.py:7787` now calls
`self._maybe_workspace_provision(rec, now)` inside `_monitor_loop`, and
`harness/executor_lease.py:6718` checks
`if rec.get("workspace_provision_complete"): return False`; for existing active
leases without metadata (`last_workspace_provision_at` absent) the trigger is
satisfied on the first monitor tick and the worker executes
`workspace_provision_code(work_root=...)` (`harness/executor_lease.py:6798`).

## Fix summary

* `harness/colab_templates.py`: export
  `WORKSPACE_PROVISION_STATE_MARKER` and add `workspace_provision_code()` that
  reuses the exact embedded `_WORKSPACE_PROVISION_TEMPLATE` (single source of
  truth) and appends the state marker print.
* `harness/executor_lease.py`: persist bootstrap provisioning marker into lease
  metadata (`workspace_provision_complete/degraded/failed/ok`;
  `_bootstrap` marker parse at `harness/executor_lease.py:7029`), add monitor maintenance hook
  `_maybe_workspace_provision` + `_workspace_provision_worker` with single-flight
  `_provisioning`, complete=skip, degraded hourly retry, failed 300s retry, and
  sanitized error storage. New `LeaseConfig` fields default on.
* Tests: added maintenance/bootstrap-marker regression tests in
  `tests/test_executor_lease.py` and standalone maintenance-cell test in
  `tests/test_workspace_provision_4repo_20261217.py`.

## Verification

* `python3 -m pytest -q tests/test_workspace_provision_4repo_20261217.py tests/test_executor_lease.py` → **204 passed, 23 subtests passed**.
* `python3 -m pytest -q tests/test_gitcred_capability.py tests/test_rotation_controller.py tests/test_plug_provider_bootstrap.py tests/test_lease_staging_bundle_20261215.py tests/test_rotation.py tests/test_rotation_dual_lease.py` → **415 passed, 8 subtests passed**.

## 冒烟

Changed module: `harness/colab_templates.py` (`workspace_provision_code`), the
caller-form cell used by `executor_lease._workspace_provision_worker`.
Production-shaped env: `HOME=/tmp`, `cwd=/work/colab-lab`, real `/work`, one
round.

Exact command:

```bash
cd /work/colab-lab && HOME=/tmp PYTHONPATH=/tmp/lane-provisioning-e563ec0/colab-lab/harness timeout 180 python3 - <<'PY'
import colab_templates as ct
code = ct.workspace_provision_code(work_root="/work")
ns = {"__name__": "workspace_provision_smoke"}
exec(compile(code, "<workspace-provision-smoke>", "exec"), ns)
PY
```

Raw result (redacted; rc=0):

```text
rc=0
__BRIDGE_WORKSPACE_PROVISION__ {"complete": false, "degraded": true, "depth": 1, "existing": [], "failed": ["bridge", "newapi", "one-agent"], "ok": ["colab-lab"], "provisioned": ["colab-lab"], "repos": {"bridge": {"depth": 1, "error": "Cloning into '/work/.colab-lab/provision-tmp/.bridge.5uet7bxs/checkout'...\nfatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git/': The requested URL returned error: 403", "grafted": false, "head": "", "name": "bridge", "origin": "", "reason": "auth_or_403", "status": "failed", "target": "/work/bridge", "url": "https://github.com/stickland1101/bridge.git"}, "colab-lab": {"depth": 1, "error": "", "grafted": true, "head": "e563ec03ad4df600bb663e386ea4035d8faa5f65", "name": "colab-lab", "origin": "https://github.com/stickland1101/colab-lab.git", "reason": "grafted", "status": "provisioned", "target": "/work/colab-lab", "url": "https://github.com/stickland1101/colab-lab.git"}, "newapi": {"depth": 1, "error": "Cloning into '/work/.colab-lab/provision-tmp/.newapi.0_0l4fl5/checkout'...\nfatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/newapi.git/': The requested URL returned error: 403", "grafted": false, "head": "", "name": "newapi", "origin": "", "reason": "auth_or_403", "status": "failed", "target": "/work/newapi", "url": "https://github.com/stickland1101/newapi.git"}, "one-agent": {"depth": 1, "error": "Cloning into '/work/.colab-lab/provision-tmp/.one-agent.lz7qlgj5/checkout'...\nfatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git/': The requested URL returned error: 403", "grafted": false, "head": "", "name": "one-agent", "origin": "", "reason": "auth_or_403", "status": "failed", "target": "/work/one-agent", "url": "https://github.com/stickland1101/one-agent.git"}}, "timestamp": 1797541358, "work_root": "/work"}
workspace-provision degraded failed=bridge,newapi,one-agent (non-fatal; bootstrap continues)
__BRIDGE_WORKSPACE_PROVISION_STATE__ {"complete": false, "degraded": true, "depth": 1, "existing": [], "failed": ["bridge", "newapi", "one-agent"], "ok": ["colab-lab"], "provisioned": ["colab-lab"], "repos": {"bridge": {"depth": 1, "error": "Cloning into '/work/.colab-lab/provision-tmp/.bridge.5uet7bxs/checkout'...\nfatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git/': The requested URL returned error: 403", "grafted": false, "head": "", "name": "bridge", "origin": "", "reason": "auth_or_403", "status": "failed", "target": "/work/bridge", "url": "https://github.com/stickland1101/bridge.git"}, "colab-lab": {"depth": 1, "error": "", "grafted": true, "head": "e563ec03ad4df600bb663e386ea4035d8faa5f65", "name": "colab-lab", "origin": "https://github.com/stickland1101/colab-lab.git", "reason": "grafted", "status": "provisioned", "target": "/work/colab-lab", "url": "https://github.com/stickland1101/colab-lab.git"}, "newapi": {"depth": 1, "error": "Cloning into '/work/.colab-lab/provision-tmp/.newapi.0_0l4fl5/checkout'...\nfatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/newapi.git/': The requested URL returned error: 403", "grafted": false, "head": "", "name": "newapi", "origin": "", "reason": "auth_or_403", "status": "failed", "target": "/work/newapi", "url": "https://github.com/stickland1101/newapi.git"}, "one-agent": {"depth": 1, "error": "Cloning into '/work/.colab-lab/provision-tmp/.one-agent.lz7qlgj5/checkout'...\nfatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git/': The requested URL returned error: 403", "grafted": false, "head": "", "name": "one-agent", "origin": "", "reason": "auth_or_403", "status": "failed", "target": "/work/one-agent", "url": "https://github.com/stickland1101/one-agent.git"}}, "timestamp": 1797541358, "work_root": "/work"}
```

On-disk verification after smoke:

```text
-rw-r--r-- 1 root root 1889 /work/.colab-lab/workspace-provision.json
colab-lab .git=yes head=e563ec03ad4df600bb663e386ea4035d8faa5f65
bridge .git=no
newapi .git=no
one-agent .git=no
```

Note: `bridge/newapi/one-agent` return HTTP 403 because this lane's broker
capability is scoped to `colab-lab` only (documented capability boundary;
per-repo degrade expected, fix does not assume four-repo success). Landing
evidence `workspace-provision.json` + `colab-lab/.git` is present.

## 新问题

无。
