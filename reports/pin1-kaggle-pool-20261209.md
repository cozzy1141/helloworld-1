# PIN-1 Kaggle 池落点修复报告 (2026-12-09)

Lane: fix/pin1-kaggle-pool-20261209 (branch-only, no main merge, no deploy)
Remote: https://github.com/stickland1101/bridge.git (ls-remote 核对, rc=0)
Branch creation base: origin/main 497bc7e94f3311f416ff59ab4d14075acf8b9f6c
Premise main at bilateral time: 038d5150820aad7194732f61b0118d245bae8aa0
Code checkpoint: 88d331f8b108366eed0ab5c6254091314f447069 (skeleton 2ffc0b9 之上)

## Gate0
- `mkdir -p ~/.config/git`, copy staging credentials to ~/.config/git/credentials,
  `chmod 600 ~/.config/git/*`; `git ls-remote https://github.com/stickland1101/bridge.git HEAD` rc=0.
- Supervisor-proven background not re-investigated: S5 PASS,
  floor.include_leased_pools=true; cost dispatch lands Colab when healthy (expected);
  strict pin to a Kaggle lease was unreachable (2026-12-09 22:44 conv4335):
  BRIDGE_PIN_LEASE=kaggle-balsercamps-5:balsercamps/bridge-kaggle-balsercamps-5-20261209T023733:<updated>

## Root cause (confirmed in code)
- backends.json has ONE generic row `kaggle` (kind=kaggle); executors dir has only
  `kaggle.json` (19020) and `kaggle-probe.json` (kind=colab,19018). Lease backend
  names are kaggle-balsercamps{,-2,-3,-4,-5}; no per-lease executor policy/port.
- leasedPoolTarget builds portByLease by executor policy Name; lease names have no
  policy, so direct probes are all skipped -> cands=0 -> pool path undecided ->
  falls back to single-lease path. (kaggle-probe kind=colab walks the colab pool, no hit.)
- Single-lease strict filter required row name == pin.Backend (`kaggle` !=
  `kaggle-balsercamps-5`) -> filtered with pin_mismatch, unreachable.
- Deeper contradiction: PinMatchesLease requires pin.Backend == lease.Backend
  (kaggle-balsercamps-5), while the row filter required pin.Backend == row name
  (kaggle). Both cannot hold for Kaggle. Colab is unaffected because row name ==
  lease backend there.
- Targeted baseline on premise main reproduces verbatim (see bilateral section):
  `仅允许租约 kaggle-balsercamps-5，当前后端 kaggle 被过滤`.

## Options evaluated

### (a) Pool-aware pin backend semantics — ADOPT
- When pin.Backend names a live lease in the row's leased kind, the generic row
  (e.g. `kaggle`) is a valid entry point for that lease; row filter becomes
  pool-aware, then generation + sampled-lease consistency decide admission.
- Why: minimal, single-package (internal/preflight only, +101/-5), reuses the
  already-sampled row health, preserves Colab semantics exactly (row name ==
  lease backend is the first branch), no-pin path untouched.
- Integrity guard: admission is NOT granted by lease-file existence alone.
  The sampled executor identity must not contradict the pin (see Implementation).

### (b) Per-lease executor policies for Kaggle leases — REJECT (follow-up)
- Generating kaggle-balsercamps-N.json sharing tunnel ports 19018/19020 makes
  portCount>1, which existing code deliberately treats as untrustworthy for
  direct probes (leaseDirectURL also refuses shared ports), so probes would
  still be skipped and nothing changes.
- Real per-lease tunnels need relay registration names per lease on the
  executor/controller side (outside this repo), a much larger change.
- Follow-up (separate lane): per-lease relay registration + per-lease executor
  policies with distinct ports, then pool direct-probe path decides for Kaggle
  without single-lease fallback.

### (c) Alternatives considered — REJECT
- Rewrite pin.Backend to generic `kaggle` at parse time: loses specific lease
  identity (balsercamps-5 vs -3), generation/runtime checks degrade to
  backend-generic, strict pin could silently land on any current Kaggle lease.
- Synthesize pool candidates from the generic kaggle.json policy: needs the
  same sampled-identity corroboration, but touches pool cache/probe semantics;
  the single-lease fallback already has the sampled health, so it is smaller
  and safer to fix the fallback.
