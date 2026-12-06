# one-agent 深色残留高饱和面修复 — OA-DARK-RESIDUAL-DONE

Base: `main` @ `17d62c0b5038733ca23ccd5762e3887ba01f2042`
Branch: `fix/oa-dark-residual-20261206` (branch-only; `main` untouched, no deploy,
no `build:wave3` local packaging; local `wrangler dev --local` only for seg3)
Commits: seg0 `2a7bbb8` Gate0 skeleton → seg1 `0daeef5` implementation →
seg2 `4672d67` tests → seg2-evidence `f7eb586` → seg3-evidence `8cce718` →
seg-final this report commit.
Each segment was pushed and `ls-remote` read back before the next began;
this lane pushed only `fix/oa-dark-residual-20261206` (never `main`).
`main` was still `17d62c0` at every segment readback up to the seg3
checkpoint (`8cce718`); at the seg-final readback it had advanced
**externally** to `94be2cf` (another lane's merge — not this lane, which
never pushed `main`). This branch remains based on `17d62c0` for the
serial merge lane to replay/rebase.

## Gate0

- `mkdir -p ~/.config/git`; copied `/work/credstage/.git-credentials` to
  `~/.config/git/credentials`, byte count **397**, mode **600** (value never
  printed/catted); `git config --global credential.helper store`.
- `timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD`
  → rc=0, `17d62c0b5038733ca23ccd5762e3887ba01f2042` (explicit remote, never
  inferred from lease files).
- Clone (exclusive dir `/tmp/oa-dark-residual-20261206`):
  `git clone --filter=tree:0 --sparse --no-checkout https://github.com/stickland1101/one-agent.git`,
  then sparse-checkout of the needed paths only (`src worker tests public
  skills scripts eslint-rules .github package*.json tsconfig*.json vite.config.ts`).
  No `blob:none`, no full/raw clone or fetch.
- rclone staging arrived during the lane: binary `/work/rclone-bin-stage/rclone`,
  config `/work/rclone-stage/rclone.conf` mode 600 (values never read/printed),
  `listremotes` rc=0 (20 remotes). Before any Drive write:
  `rclone about gdrive:` → Total 15 GiB, Used 7.856 GiB, **Free 7.143 GiB**, rc=0.
  Data products (screenshots/evidence) were written **only to Drive**
  `gdrive:oa-dark-residual-20261206/` (17 files, 338,563 B, `rclone copy` rc=0,
  `lsl` readback sizes match local), never into git; local copies were deleted
  after Drive verification. No secret/token was written to any file, prompt, or report.

## Residual basis (A9)

conv 3595 (production re-verify PASS) and conv 3561 (code-face re-verify PASS)
both noted **A9**: worker-served `/container` (`CONTAINER_HTML`) carried
**4** distinct colors and `/lab` (`LAB_HTML`) **21** distinct colors with
HSL saturation > 0.35, hardcoded dark and not following the theme
(pre-merge existing surface; `src/index.js` was only CSP-hash-touched by the
darkmode merge). This lane replaces the earlier re-verify annotation approach
with an implementation fix.

Measured before (distinct hex in raw templates, HSL S):
`/container` bad = `#2c6a49` (.413), `#5ae6a0` (.737), `#7ee2a8` (.633),
`#f0a5a5` (.714). `/lab` bad (21) = the container four plus
`#06281a`, `#0b1021`, `#0f2027`, `#1d3a63`, `#1d4ed8`, `#203a43`, `#2563eb`,
`#2c5364`, `#3566a8`, `#7a6237`, `#7ff0b8`, `#8ab4ff`, `#cfe0ff`, `#dbe4ff`,
`#eef`, `#f0cf8b`, `#f0cf9a`. Several of the 21 are inside the `/lab` embedded
demo templates (static `styles.css` gradient/button, vite `style.css`).

## seg1 — implementation (`src/index.js` only, `0daeef5`)

Both templates now follow the main-app theme contract
(`src/ui/theme.ts`, stored `oa-theme` wins, else system):

- **Token blocks**: each page defines the full `--oa-*` hex token set —
  light on `:root`, dark on `:root[data-theme="dark"]` (with `color-scheme`) —
  using **exactly** `OA_THEME_PALETTE` light/dark values (pure-gray neutrals,
  auxiliaries S ≤ 0.35, body-text pairs ≥ 4.5:1 as asserted by the darkmode suite).
- **Boot script** in `<head>` (inline, allowed by `CONTAINER_CSP`/`LAB_CSP`
  `script-src 'unsafe-inline'`; no `${}` or backticks added, templates stay
  plain literals for the verbatim-eval harnesses): reads
  `localStorage.getItem('oa-theme')`, falls back to
  `matchMedia('(prefers-color-scheme: dark)')`, stamps
  `documentElement.dataset.theme` + `colorScheme`, wrapped in try/catch.
- **Chrome surfaces through `var(--oa-…)`**: body bg/text, badges
  (ok→success/success-border, bad→error/error-border, warn→warning/warning-border),
  buttons incl. `/lab` primary (`#2563eb`→accent + on-accent) and danger
  (error-bg/border/text), inputs/selects, panels/header/filelist, file tabs
  (active→accent-bg/accent-border/accent), editor/console/log (code-bg/code-text,
  ok/err/warn→success/error/warning), preview wrappers, loading ring
  (`#5ae6a0`→success top / border-strong base), and the container inline
  deployment-failure color (`#f0a5a5`→`var(--oa-error)`).
- **`/lab` demo templates**: static `styles.css` and vite `style.css` saturated
  colors replaced by `--demo-*` vars holding palette values for light,
  overridden under `@media (prefers-color-scheme: dark)` (preview is a separate
  cross-origin document, so it follows the system scheme rather than the
  parent's stored choice; hexes are the same low-saturation palette values).
- After: distinct S > 0.35 hex in either raw template = **0**, and every hex
  remaining is an `OA_THEME_PALETTE` value (locked by the new R1/R2 tests).
  No other routes/pages touched (`/sandbox`, `/preview`, pool/logs untouched).

## seg2 — tests, dual tsc, full-suite reconciliation (`4672d67` + `f7eb586`)

New regression suite `tests/oa_dark_residual_20261206.test.ts` (6 tests:
R1 saturation/palette audit, R1b plain-literal guard, R2 token parity +
boot-script contract, R3 jsdom boot resolution incl. invalid stored value,
R4 demo templates follow system scheme, R5 PLAN deleted entries absent) and
runner `tests/run_oa_dark_residual_20261206.sh`:

- New suite: **6/6 pass**. Existing targeted suites on candidate:
  `oa_container_csp_fix_20261202` **10/10**, `oa_darkmode_20261205` **9/9**.
- Dual tsc: candidate `tsc -p tsconfig.json` rc=0, `tsc -p tsconfig.app.json`
  rc=0; baseline `main@17d62c0` both rc=0.
- Full suite `tests/run_oa_wave3_full_suite.sh`, exclusive sparse clones on
  both sides with the **same** sparse set. (First candidate attempt was
  aborted and discarded: sparse initially missed `.github/workflows/deploy.yml`
  which `mcp_kv_wiring` reads — sparse artifact, not a code result; `.github`
  was added to both sides and both effective runs below are clean-tree runs.)

  | Run | tests | pass | fail | skipped | rc |
  |---|---|---|---|---|---|
  | baseline `main@17d62c0` (run 1) | 625 | 623 | 1 | 1 | 1 |
  | baseline `main@17d62c0` (run 2, rerun) | 625 | 624 | 0 | 1 | 0 |
  | candidate `fix/oa-dark-residual-20261206` | 631 | 630 | 0 | 1 | 0 |

  Per-name TAP diff (candidate vs baseline run 1): names-only-in-candidate =
  exactly the 6 new R-tests; pass-only-in-baseline = ∅; skip identical on both
  sides (A4 `[BLOCKED-CODEKNIFE]`). Baseline run 1's single failure was
  `OBS-1: a successful retry clears the failure banner within ≤1.8s`
  (`2351ms > 1800ms` wall-clock) under heavy shared-box load
  (load ~17–22 on 2 cores): the same test passed in the candidate full run
  and passed **3/3 isolated reruns on baseline** (2/2 each,
  `oa_obs12_retry_banner`). Baseline run 2 (full rerun, isolated OUT) then
  passed that test at full-suite level (`ok 264`, 625/624/0/1, rc=0).
  Effective failure sets are therefore both ∅: **failure-set symmetric
  difference = ∅**, pass-only-in-candidate = exactly the 6 new R-tests,
  pass-only-in-baseline = ∅. This lane touches no OBS/banner code path.

## seg3 — real-browser evidence (agent-browser, local Worker only)

- Install per task: `npm i -g agent-browser` rc=0, `agent-browser install`
  rc=0 (Chrome 158.0.8127.107 already present). Then
  `agent-browser skills get core` (272 lines) **before**
  `agent-browser skills get dogfood` (224 lines), both read.
- Server: `wrangler dev --local --port 8793` in the candidate clone (real
  Worker `src/index.js` + assets, CSP/COOP/COEP as served) — local only,
  **not a deploy**; wrangler/workerd killed after evidence (port 8793 free).
- Session `oa-dark-residual`, headless, viewport 1280×800. True tasks per
  page/theme: set stored theme via `storage local set oa-theme …`, reload,
  `wait --load load`, eval computed styles, screenshot; plus system-follow
  checks (`storage local clear` + `set media dark/light` + reload) and a
  `/lab` file-tab click. Screenshots + logs are on Drive
  (`gdrive:oa-dark-residual-20261206/`, see Gate0), **not in git**.

  | Page / theme | data-theme | body bg | key surface | console | errors |
  |---|---|---|---|---|---|
  | /container dark | dark | rgb(17,17,17) | — | 0 B | 0 B |
  | /container light | light | rgb(244,244,244) | — | 0 B | 0 B |
  | /lab dark | dark | rgb(17,17,17) | primary rgb(147,179,173) (`#93b3ad`), panel rgb(26,26,26), editor rgb(36,36,36) | 0 B | 0 B |
  | /lab light | light | rgb(244,244,244) | primary rgb(79,111,106) (`#4f6f6a`), panel rgb(255,255,255), editor rgb(236,236,236) | 0 B | 0 B |

  `crossOriginIsolated=true` on both pages. System follow on `/lab`:
  no stored choice + media dark → `data-theme=dark`, body rgb(17,17,17);
  media light → `data-theme=light`, body rgb(244,244,244), stored stays null.
  Network (all phases): only `GET /container 200` / `GET /lab 200` documents,
  no 4xx/5xx, no external requests on load. PLAN deleted entries
  (`邀请/专家中心/技能/连接器/资料库/斐波那契/PLAN`) absent from DOM text on
  both pages (all `false`). Clicking the `styles.css` file tab loaded the new
  themed demo CSS into the editor (`--demo-bg` present, old `#5ae6a0/#0f2027`
  absent) with console/errors still 0 after the click.

  Screenshots (Drive `gdrive:oa-dark-residual-20261206/`, 1280×800):
  `container-dark.png` 35,092 B sha256 `831f6e65…116e14`;
  `container-light.png` 34,645 B sha256 `f36a961d…bc66e`;
  `lab-dark.png` 116,222 B sha256 `0c7dcb45…f98dc556`;
  `lab-light.png` 114,211 B sha256 `c31ebc14…7808d69`
  (full hashes in Drive `pixel-stats.json` / `browser-evidence-summary.txt`).

  Pixel stats (HSL; `pixel-stats.json` on Drive):
  dark pages bright-surface share (L>0.75) = **0.09%** both
  (dark L<0.25: 99.25% / 96.73%); light pages bright = **99.33% / 97.20%**
  (no light regression). Solid saturated surfaces (any single S>0.35 color
  ≥500 px) = **0 px in all four shots**; top colors are the palette surfaces
  (`#111111/#242424/#1a1a1a` dark, `#f4f4f4/#ececec/#ffffff` light).
  Total S>0.35 pixel share including subpixel text anti-aliasing fringes is
  0.45% / 0.51% / 1.25% / 1.93%, with the largest single fringe color
  ≤0.042% of pixels — i.e. no solid high-saturation surface remains.

## Boundaries / not done

- Branch-only: nothing pushed to `main`, nothing deployed, no release bundle
  built (`build:wave3` not run; `wrangler dev --local` for seg3 only, killed).
  Merge to `main` (which rebuilds the wave3 bundle via CI) is a separate lane.
- WebContainer **boot** itself was not clicked/run in seg3 — the task scope
  here is the theme faces of `/container` + `/lab`; both pages' load,
  isolation badges, stored/system theme resolution, and `/lab` file-tab
  interaction were exercised in a real browser. Boot behavior is covered by
  the existing container/lab suites (10/10 above).
- No other worker pages (`/sandbox`, `/preview`, logs) were changed.

OA-DARK-RESIDUAL-DONE
