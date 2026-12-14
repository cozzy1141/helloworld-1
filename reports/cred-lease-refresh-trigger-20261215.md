# Credential existing-lease refresh trigger fix (2026-12-15)

## Root causes
The existing-lease refresh chain (`ensure_lease_staging` /
`prepare_lane_dispatch` / `refresh_active_leases`) had several silent
short-circuits that left old bridge lanes (e.g. `30bf976`) reported as
current or skipped with no audit trail:

1. **Ensure loop never started without `--ensure-lease`.** `start_worker`
   only launched `_ensure_loop` when `self.ensure_leases` was non-empty,
   so `refresh_active_leases` was never scheduled for existing leases on a
   deployment that only did dispatch-driven work.
2. **Expected version was derived from the local (possibly old) bridge
   binary and cached once.** `_detect_required_bridge_version` parsed the
   local `/usr/local/bin/bridge`, so an old local binary made old lanes
   compare equal and look current. The expected version also was not
   refreshed when the managed bridge binary changed at runtime.
   `BRIDGE_CRED_REQUIRED_VERSION` was overridden by config, preventing a
   control-plane pin from taking precedence.
3. **Empty/unknown expected version was treated as "nothing to check".**
   Without an authoritative version, a lane reporting any version was
   considered present/current; old bridges passed the stale check.
4. **Refresh script hardcoded `ok=true`.** Even when `bridge cred install`
   degraded (old bridge lacks `cred`) or the installed binary version did
   not match the expected version, the refresh report claimed success.
   The post-refresh serve health was also not re-validated for
   version/cred-plane/helper/lease fields.
5. **Silent skips.** `serve_surface_unavailable`, `serve_unreachable`,
   `serve_not_ok`, and `serve_surface_unwired` were not audited, and
   dispatch `prepare_lane_dispatch` injected without any refresh check if
   health was unavailable. Disabled capability returned an empty result
   with no reason.
6. **`ensure_lease_staging` bypassed refresh when serve surface was
   unwired** and left no explicit audit reason.

## Fix
- `harness/admin_app.py`:
  - Start the ensure loop whenever `LeaseManager.refresh_active_leases`
    exists, even without configured `ensure_leases`.
  - Refresh bridge SHA/URL **and** required bridge version from the
    managed binary on each refresh tick and on stat failure.
- `harness/executor_lease.py`:
  - `BRIDGE_CRED_REQUIRED_VERSION` env now takes precedence over the
    configured version.
  - Requires an authoritative expected version; if unknown, the lane is
    not accepted as current and is refreshed/reconciled (post-refresh
    health must agree with the refreshed binary and report cred plane,
    helper, and lease present).
  - Post-refresh serve health is re-checked; stale/degraded/unreachable
    states mark the refresh `failed` with `post_refresh_*` reasons and are
    audited, never `ok`.
  - Health unavailable/unreachable/not-ok skips are audited; dispatch
    gate fails closed with `GitCredCapabilityMissing` and audits
    `dispatch_gate` failures. Unwired serve surface emits an explicit
    `serve_surface_unwired` audit reason.
  - `refresh_active_leases` returns an explicit `capability_disabled`
    skip item instead of an empty list, and list failures return an
    explicit failed item.
- `harness/gitcred_capability.py`:
  - `refresh_code` computes `reason` and `ok = not reason`, failing on
    bridge update failure, degraded shim install (old bridge lacking
    `cred`), missing helper/lease, or version mismatch. No silent staged
    PAT fallback is added; capability mode remains fail-closed.

## Tests (offline, injected serve surfaces)
- `tests/test_cred_existing_lease_refresh_20261215.py`: added cases for
  env override precedence, unknown expected version refresh, post-refresh
  still-stale fail-closed, degraded old-bridge report fail-closed,
  dispatch fail-closed on unreachable/bad health and unavailable surface,
  disabled capability explicit reason, and refresh script not hardcoding
  `ok=true`.
- `tests/test_admin_lease_routes.py`: managed bridge replacement updates
  required version.
- `tests/test_admin_ensure_rotation_gate.py`: ensure thread starts for
  refresh even without `ensure_leases`.

Passed suites:
- `test_cred_existing_lease_refresh_20261215.py`
- `test_gitcred_capability.py`
- `test_colab_cred_helper_install_20261215.py`
- `test_admin_ensure_rotation_gate.py`
- `test_admin_lease_routes.py`
- `test_admin_app.py` (1 environmental optional-dep test deselected)
- `test_admin_extended.py`, `test_gpu.py`
- `test_executor_lease.py`, `test_rotation_controller.py` (379 passed, 23 subtests)
- `test_bootstrap_credstage.py`, `test_bootstrap_sha_hardfail.py`,
  `test_rotation_executor_events.py`, `test_rotation_reachability.py`

## Constraints
- No credential values printed or committed.
- No fallback to staged PAT in capability mode.
- Branch only; main/beta untouched.
