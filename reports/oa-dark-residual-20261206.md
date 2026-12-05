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
- [x] seg1 implementation (`0daeef5`, pushed + ls-remote readback; main unchanged `17d62c0`)
- [x] seg2 tests / dual tsc / full suite (below; seg-final may re-run baseline, see flake note)
- [ ] seg3 browser evidence
- [ ] seg-final report

## seg1 — implementation (src/index.js only)
- Both `CONTAINER_HTML` and `LAB_HTML` now define the full `--oa-*` token set
  (light on `:root`, dark on `:root[data-theme="dark"]`) with values exactly
  `OA_THEME_PALETTE` from `src/ui/theme.ts`, plus a boot script in `<head>`:
  stored `localStorage['oa-theme']` wins, else `prefers-color-scheme`, stamped
  as `data-theme`/`color-scheme` on `<html>` (same contract as `public/index.html`).
- All chrome colors in both templates (badges ok/bad/warn, buttons incl. primary
  `#2563eb` and danger, panels, editor/console, file tabs, log, loading ring
  `#5ae6a0`, inline error color) now go through `var(--oa-…)` tokens.
- `/lab` embedded demo templates (static `styles.css`, vite `style.css`):
  saturated gradient/button colors replaced by `--demo-*` vars defined from the
  same palette values for light, overridden under
  `@media (prefers-color-scheme: dark)`.
- Audit (distinct hex in each raw template, HSL S): before `/container` 4 bad
  (`#2c6a49` .413, `#5ae6a0` .737, `#7ee2a8` .633, `#f0a5a5` .714), `/lab` 21 bad;
  after **0 bad in both**, and every hex is a palette value. Templates remain
  plain literals (no `${}`), so verbatim-eval harness tests are unaffected.

## seg2 — tests / dual tsc / full suite (evidence checkpoint)
- New `tests/oa_dark_residual_20261206.test.ts` (6 tests R1/R1b/R2/R3/R4/R5:
  saturation+palette audit, token parity, jsdom boot resolution incl. invalid
  stored value, demo-template scheme follow, PLAN deleted entries absent) +
  runner `tests/run_oa_dark_residual_20261206.sh`: **6/6 pass**.
- Existing targeted: `oa_container_csp_fix_20261202` **10/10**, `oa_darkmode_20261205` **9/9**.
- Dual tsc: candidate `tsc -p tsconfig.json` rc=0 and `tsc -p tsconfig.app.json` rc=0;
  baseline `main@17d62c0` both rc=0.
- Full suite `tests/run_oa_wave3_full_suite.sh` (exclusive sparse clones both sides,
  same sparse set incl. `.github`/`public/assets`/`skills`/`scripts`; first candidate
  run aborted and discarded after sparse missed `.github/workflows/deploy.yml`
  for `mcp_kv_wiring` — sparse artifact, rerun clean):

  | Run | tests | pass | fail | skipped | rc |
  |---|---|---|---|---|---|
  | baseline main `17d62c0` | 625 | 623 | 1 | 1 | 1 |
  | candidate `4672d67` | 631 | 630 | 0 | 1 | 0 |

  Per-name TAP diff: names-only-in-candidate = exactly the 6 new R-tests;
  pass-only-in-baseline = ∅; skip identical (A4 `[BLOCKED-CODEKNIFE]`).
  Raw failure symdiff = {`OBS-1: a successful retry clears the failure banner
  within ≤1.8s`} (baseline-only): baseline full run measured `2351ms > 1800ms`
  wall-clock under heavy shared-box load (load ~17–22 on 2 cores) while the same
  test passed in the candidate full run (692ms total) and passed **3/3 isolated
  reruns on baseline** (`oa_obs12_retry_banner`, 2/2 each). Documented as a
  load timing flake on an untouched path; seg-final disposition after browser
  segment (possible baseline full rerun).

Marker will be updated in seg-final (last line of final report commit).
