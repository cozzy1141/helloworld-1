# Lease pong-timeout / abnormal-disconnect retirement audit — 2026-12-15

Lane: `fix/lease-pong-timeout-retire-20261215`
Baseline: beta `d29ca344eb00bcf023efdf08a5b62ee7e9a8a375` (batch-merge 5083 included)

## 1. Question

The 10:46 control-plane log showed `colab-e` / `colab-g` executor abnormal
disconnects (tunnel pong timeout 22s, `probe_failures` 0→3, "lost on next
failure"). The already-merged `lease-heartbeat-404` work retires leases on
consecutive kernel-404 evidence, but does the **pong-timeout / abnormal
disconnect** path retire promptly and request a successor with the same
contract?

## 2. Path determination

**The end-to-end retirement path already exists; one contract gap was found
and fixed minimally.**

Trace for a relay pong-timeout death event:

1. Relay appends a JSONL line to the bridge state-dir event stream, e.g.
   `reason = "abnormal: read/write timeout (tunnel: pong timeout: no pong for 22s)"`.
2. `harness/rotation_controller.py:_consume_executor_events` (line 2363) reads
   the file, calls `_death_event_is_abnormal` (line 2315), which only filters
   planned markers (`planned/stop/shutdown/graceful/intentional/rotation/drain/
   normal/unassign`, line 254). The pong-timeout reason is **not** filtered
   (whole-word matching also avoids the `abnormal`/`normal` bug).
3. It calls `LeaseManager.note_abnormal_disconnect`
   (`harness/executor_lease.py:3089`), which raises `probe_failures` to
   `probe_fail_limit - 1` (default 4 → 3), records `death_event_at/reason`, and
   resets `last_probe_at = 0` so the next probe runs immediately. It does
   **not** mark lost on the event alone, protecting healthy leases from a
   false/transient relay report.
4. The controller calls `LeaseManager.request_probe()` (line 6474), waking the
   monitor wait (seconds-level instead of the 30s/60s cycle).
5. `LeaseManager._probe_active` (line 7457) runs one probe. A failure bumps
   `probe_failures` to 4 (`fail_limit`), which triggers
   `_recover(rec, lost_reason="probe_failed_4x")` (line 7600). A successful
   probe resets failures to 0 and leaves the lease healthy.
6. `_recover` (line 6330) only does read-only liveness confirmation
   (`allocate_existing` + probe); if the runtime is gone or the probe fails it
   moves ACTIVE → LOST via `_update_if`. This is the same confirmation path
   used after the relay event; no new runtime is created.
7. Terminal updates pass through `_with_reclaim_fields` (line 2498), so
   `reclaimed_at` / `reclaim_reason` are stamped on every terminal transition.
   The rotation plan treats LOST active leases as dead and schedules the
   successor (warm/pool takeover or emergency bring-up, `harness/rotation.py`
   `active_lost` at line 2198); lease default remains no proactive reclaim
   (`proactive_reclaim: bool = False`, rotation.py line 500 / 1172).

### Gap fixed

`_recover`'s failure branch previously wrote `lost_reason` but did **not**
record the explicit successor request fields (`successor_needed`,
`successor_since`) used by the kernel-dead retirement contract, and logged no
WARNING line for the lost transition. Rotation still reacted to `status=lost`,
but observability/巡检 fields diverged between death paths.

Minimal change in `harness/executor_lease.py:_recover`:
- record `reclaimed_at` and `reclaim_reason` explicitly alongside the existing
  wrapper behavior;
- set `successor_needed=True`, `successor_since=now`, `draining=False` on the
  ACTIVE → LOST transition (same contract as `_retire_kernel_dead`, line 5304);
- emit `lease_lost ... successor_needed=1` warning when the transition wins.

No threshold behavior or healthy-lease semantics changed: pong-timeout events
still require one failed probe before retirement, and `proactive_reclaim`
remains off by default.

## 3. Tests

Added/updated tests:
- `tests/test_rotation_executor_events.py::DeathEventToOneProbeLostTest::test_pong_timeout_death_event_retires_with_successor`
  — feeds the exact pong-timeout reason line, verifies event is consumed,
  `probe_failures` goes to limit-1, one probe failure transitions to LOST with
  `lost_reason=probe_failed_4x`, `reclaimed_at/reclaim_reason`,
  `successor_needed/successor_since`, slot released for the backend, and no
  new runtime allocated by retirement.
- `tests/test_rotation_executor_events.py::DeathEventToOneProbeLostTest::test_one_probe_after_death_event_marks_lost`
  — asserts the same reclaim/successor contract on the 1006 path.
- `tests/test_rotation_executor_events.py::EventParsingTest::test_abnormal_1006_is_not_planned`
  — pong-timeout reason classified as abnormal.
- `tests/test_executor_lease.py::LeaseManagerTest::test_probe_failures_recover_then_mark_lost`
  — asserts reclaim/successor fields in the probe-failure retirement path.

### Baseline vs post-fix

Same four suites, baseline extracted from `d29ca34` under
`/tmp/lane-lease-pong-1046/baseline`:

| Run | Command | Result |
|---|---|---|
| Baseline `d29ca34` | `pytest -q tests/test_executor_lease.py tests/test_rotation_executor_events.py tests/test_rotation.py tests/test_rotation_controller.py` | 536 passed, 31 subtests passed |
| Branch post-fix | same command | 537 passed, 31 subtests passed |

The +1 is the new pong-timeout regression test; no regressions in the related
lease/rotation suites.

## 4. Constraints honored

- No merge to beta/main, no deploy, no credential value accessed or printed.
- Branch only: `fix/lease-pong-timeout-retire-20261215` from beta `d29ca34`.
- Lease no-reclaim default unchanged; healthy leases are never retired by an
  event alone.
