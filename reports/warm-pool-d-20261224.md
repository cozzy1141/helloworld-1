# Settlement report — warm pool normalization (D)

- Marker: WARM-POOL-DONE
- Branch: fix/warm-pool-20261224
- Base: origin/beta
- Workdir: /work/colab-lab

## Gate0

- rg for min_serving|warm|successor|bringup_backoff|lease_retired located rotation controller and lease storage.
- Old branch fix/lease-warm-pool-v2-20261216 (1d2830f) not present in this repo; no reusable commit found locally. Reuse existing rotation.py/rotation_controller.py and LeaseManager storage; no parallel controller/state file created.
- Conclusion: warm was role/log word + draining bool; this lane normalizes constants/fields and keeps existing tests green.

## Scope (core face only)

- State constants + entered_at/reason_code fields.
- Serviceable excludes non-active warm status; placement only active (bridge side separate branch).
- Fail-first tests in tests/test_warm_pool_d_core_20261224.py.


## Fail-first

- Red: tests/test_warm_pool_d_core_20261224.py (before constants) -> 1 failed (constants missing)
- Green: pytest tests/test_warm_pool_d_core_20261224.py -> 6 passed (rc=0)
- Pass-to-pass: pytest tests/test_rotation.py tests/test_rotation_controller.py -> 335 passed (rc=0)

## Successor checklist

- Bridge consumer face (provider-status/dash/collect warm split, placement only active): fix/warm-pool-status-20261224 after merge.
- Kaggle pool same state machine: follow-up.
- Shadow flag + lead-time distribution: follow-up.

## Smoke

Command: python manual smoke (RotationController.tick synthetic state)
Result: reason=create successor, remaining=100s; actions=['CreateLease']; rc=0

## Branch head

e3946e247594146eebe8381fe8f3056154c49ab4
