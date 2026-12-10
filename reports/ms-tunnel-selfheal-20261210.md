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
