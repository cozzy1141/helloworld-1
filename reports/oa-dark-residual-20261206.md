# one-agent 深色残留高饱和面修复 — OA-DARK-RESIDUAL-PARTIAL (seg0 skeleton)

Base: `main` @ `17d62c0b5038733ca23ccd5762e3887ba01f2042`
Branch: `fix/oa-dark-residual-20261206` (branch-only; no `main` write, no deploy, no local packaging release)

## Gate0
- Credentials staged to `~/.config/git/credentials` mode 600, byte count 397 (value never printed).
- `timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD` rc=0 @ `17d62c0b5038733ca23ccd5762e3887ba01f2042`.
- Clone: `--filter=tree:0 --sparse --no-checkout` to exclusive dir `/tmp/oa-dark-residual-20261206`.

## Residual basis (A9)
- conv 3595 production re-verify PASS and conv 3561 code-face re-verify PASS both noted A9:
  `/container` 4 colors and `/lab` 21 colors with HSL saturation > 0.35 not following theme (pre-existing before merge).
- This lane switches from re-verify annotation to implementation fix.

## Plan (segments)
- seg0: this skeleton, pushed and ls-remote read back.
- seg1: neutralize + theme-tokenize `CONTAINER_HTML` and `LAB_HTML` in `src/index.js`
  (reuse `OA_THEME_PALETTE` values from `src/ui/theme.ts`; boot script stored-choice wins then system pref).
- seg2: tests + dual tsc + full-suite failure-set symmetric diff vs baseline.
- seg3: agent-browser real-task screenshots light/dark for `/container` + `/lab`,
  console/network zero-error check, PLAN deleted entries still absent.
- seg-final: this report completed, pushed, ls-remote read back.

## Status
- [ ] seg1 implementation
- [ ] seg2 tests / tsc / full suite
- [ ] seg3 browser evidence
- [ ] seg-final report

Marker will be updated in seg-final (last line of final report commit).
