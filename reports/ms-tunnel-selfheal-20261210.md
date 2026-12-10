# MS tunnel self-heal + successor prewarm (2026-12-10, branch-only)

Branch: `fix/ms-tunnel-selfheal-20261210` (no main merge/deploy/spec/restart)
Remote: https://github.com/stickland1101/colab-lab.git
Baseline: main `e71cfa3451f117bb916ddcfbe9b9b27b3b690b70`
Diag: `diag/ms-unmount-recurrence-20261210` @b39464d,
reports/ms-unmount-recurrence-20261210.md (read in full).

Gate0: creds staged to ~/.config/git/credentials (600) from
/work/gitcred-stage/.git-credentials; `git ls-remote` that remote rc=0
(HEAD/main e71cfa3, diag b39464d) before code. No secrets printed.

Confirmed diagnosis (diag segments 3-4): tunnel frames stop first
(relay dead_at 09:52:25 CST, uptime ~1898s, cluster 1823-1899s),
controller mount_unmounted retire at +312s (300s detector + poll),
platform Running throughout; our ping 15s / read timeout 45s, no
own 1800s deadline. 300s mount mechanism is detector, not cause.

Plan:
- A serve-side: app.py supervisor stall-detect (45s silence) ->
  kill + respawn bridge serve (re-REGISTER), exponential backoff
  capped, per-episode attempt cap; success resets episode counters
  mirroring controller True-branch (mount_unmounted_since=0).
- B controller-side: parametrized prewarm at period lower bound
  minus lead on a free slot within max_concurrent + DeployBudget
  (consume/reserve reuse); adopt prewarmed lease at predecessor
  death with no extra deploy.
- Deterministic tests only (fake clock/proc/probe; no real sleep).

Status: skeleton checkpoint; implementation segments follow.
## Segment 2: implementation (commit 92a6b35)

Task A — serve-side tunnel self-heal (harness/modelscope_lease.py
APP_PY_TEMPLATE): old watchdog only reacted to process exit. New
BridgeSupervisor polls every 5s: bridge process exit OR tunnel
progress (ESTABLISHED TCP for bridge pid via /proc fd inode +
/proc/net/tcp state 01) silent for 45s (bridge read-timeout
口径, boundary >=) => terminate/kill proc, backoff
(reconnect_delay 5*2^(n-1) capped 60s), respawn serve in place
(same cfg relay_token => re-REGISTER, no controller 300s
mount_unmounted retire + full redeploy). Per-episode attempts
capped at max_tunnel_reconnects=5 (death or spawn failure both
count), then phase=bridge_dead claim=tunnel_reconnect_exhausted.
Progress True immediately refreshes stall timer (mirrors
controller _tick_mount_probe True clearing mount_unmounted_since
and recovery_exhausted); attempt budget resets only after
RECONNECT_STABLE_S=300s stable established life (anti-flap, same
window as controller 300s). /proc unreadable => progress None =>
fail-safe never kills (mirrors controller None semantics).
Parameters injected at build time from MsLeaseConfig
(tunnel_stall_timeout_s/reconnect_base_s/reconnect_max_s/
max_tunnel_reconnects/reconnect_stable_s). STATE gains
reconnects/reconnect_attempts/tunnel_last_progress_at/
tunnel_stall_timeout_s on /health status face.

Task B — successor prewarm (controller): pure prewarm_due()
(trigger age = tunnel_period_s - prewarm_lead_s, defaults
1823-480=1343s, anchor ready_at>started>deployed_at).
_maybe_prewarm_successor runs in _tick_lease only when active,
not draining, this-tick mount probe True; one attempt per
generation (prewarm_attempted_at); needs a free slot != current
within account.max_concurrent (stickland=2 => slot1) and
DeployBudget.remaining > prewarm_budget_reserve=1 (the prewarm
deploy itself goes through _start_lease consume). New lease
marked prewarm_for=current id; first True probe stamps
prewarm_ready_at. On predecessor retire,
_adopt_prewarmed_successor links it with zero extra deploy:
gap_s=0 iff ready_at <= successor_since else normal latency;
mount_unmounted recovery chain inherited only when
lost_reason==mount_unmounted. Builder template BACKEND now
follows slot (was always slot0: a slot1 prewarm would have
REGISTER-REPLACED slot0) — builder.build(..., slot=) fixed.

## Segment 3: deterministic tests (commit cb4f06f)

New tests/test_ms_tunnel_selfheal_20261210.py (12 tests, fake
clock/proc/API/probe, zero real sleep):
- stall boundary 44s no / 45s yes; stall => terminate +
  respawn at last_progress+45+backoff; STATE serving.
- reconnect_delay [0,5,10,20,40,60,60,60] template == module mirror.
- repeated death & repeated spawn failure: sleeps exactly
  [5,10,20,40,60], 5 respawn attempts max, then bridge_dead.
- progress None for 150s simulated: never killed (fail-safe).
- stable 60s (test-scaled): attempt budget resets, next delay
  back to base (7,7 not 7,14).
- prewarm_due per-second boundaries (1342 no / 1343 yes),
  deployed_at anchor fallback, lead>=period age 0.
- trigger integration: slot1 started, prewarm_for set,
  budget 1->2, slot1 app.py BACKEND=...-stickland-2 vs slot0,
  one attempt only; adoption after mount_unmounted retire:
  successor_id=prewarm, latency 0, no extra deploy/stop,
  mount_recoveries inherited; not-ready adoption gap=100 truthful.
- budget reserve boundary (remaining==reserve blocks,
  reserve+1 proceeds leaving reserve); max_concurrent=1 blocks.
Directed: new 12 + existing test_modelscope_lease 79 = 91 passed.

## Segment 4: bilateral reconciliation (main e71cfa3 vs branch)

Detached sequential driver (one side settles before the other):
branch full suite, then baseline full suite at
e71cfa3451f117bb916ddcfbe9b9b27b3b690b70, pytest -q tests/.
Verbatim rc and summaries:

    branch_rc=1
    baseline_rc=1
    branch:   25 failed, 1566 passed, 8 skipped, 2 warnings, 66 subtests passed in 443.20s
    baseline: 25 failed, 1554 passed, 8 skipped, 2 warnings, 66 subtests passed in 1382.00s

Passed delta is exactly +12 = the new deterministic tests;
collected 1599 (branch) vs 1587 (baseline); skips equal.

Symdiff verbatim (comm -3 of sorted FAILED id sets, and of
ERROR id sets):

    symdiff.failed: <empty, 0 bytes>
    symdiff.errors: <empty, 0 bytes>
    diff branch.failed baseline.failed: identical (rc=0)

Classification of the shared 25 failures (identical E-lines on
both sides, diff rc=0; zero ERROR/collection entries either
side, so script/collection errors = 0):
- script/environment error: 21 x ModuleNotFoundError
  "No module named 'mcp_server_colab_exec'" (executor env lacks
  that optional module; harness/colab_auth.py import path).
- test-failure (assertion, pre-existing on both sides):
  4: "True is not false", PosixPath('/tmp/.config/colab-lab')
  HOME-shape assertion, "False is not true",
  "'missing' unexpectedly found ..." — same texts both sides.
No branch-only failure, no baseline-only failure, hence no
flake-isolation rerun was required to claim the sets equal:
the 25-id sets and every E-line match byte-for-byte.

## Segment 5: residuals and completion

Residual risks (honest boundaries of this branch):
- Serve stall signal is bridge-pid ESTABLISHED TCP state via
  /proc (fd inode x /proc/net/tcp), the only progress surface
  visible inside the space; the Go bridge frame/pong timestamps
  themselves are not exposed to app.py. A half-open drop that
  preserves ESTABLISHED would not be seen serve-side and falls
  back to the existing controller 300s mount_unmounted retire.
- New app.py template (and slot-correct BACKEND for slot1
  spaces) lands through the existing builder path: fresh space
  creation or predecessor-None builds; a pre-existing slot
  space redeploys its stored repo contents as before.
- Prewarm spends one deploy ~480s before predicted tunnel
  death; budget reserve (remaining > 1) and the one-attempt
  guard bound the burn, and adoption cases are distinguished
  from not-ready cases by the recorded gap_s (never faked 0).
- No live ModelScope dual-slot validation was performed:
  branch-only lane (no deploy/merge/spec/restart by order).

Completion checklist:
- Gate0 ls-remote rc=0 pre-code; skeleton pushed before code.
- A: 45s stall -> kill/backoff-capped respawn + re-REGISTER,
  episode cap 5, stable-reset aligned per Segment 2.
- B: parametrized prewarm at 1823-480=1343s on a free slot
  within max_concurrent + DeployBudget reserve; adopt at
  retire with truthful gap_s.
- Directed tests 91 passed (12 new + 79 existing MS lease);
  bilateral symdiff empty both FAILED and ERROR sets.
- Branch-only: code commit 92a6b35, tests cb4f06f, report
  segments pushed on fix/ms-tunnel-selfheal-20261210.

MS-TUNNEL-SELFHEAL-DONE
