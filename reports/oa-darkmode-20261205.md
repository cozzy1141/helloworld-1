# one-agent dark mode — OA-DARKMODE-DONE

Base: `main` @ `274d9e03d783e7af1ebec02695b831bc848ca75d`
Branch: `feat/oa-darkmode-20261205` (not merged into `main`; serial merge lane separate)
Implementation commit: `8b39c81` (this report is the following docs commit)

## Gate 0

- `mkdir -p ~/.config/git`; copied `/work/credstage/.git-credentials` (the unit's staged credential file) to `~/.config/git/credentials`, mode `0600`; `credential.helper=store` set and read back.
- `timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD` → rc=0, `274d9e03d783e7af1ebec02695b831bc848ca75d`.
- Clone (every git command under `timeout`): `git clone --filter=tree:0 --no-checkout --single-branch --branch main` to the exclusive directory `/work/oa-darkmode-20261205`; then sparse disabled + `git checkout HEAD -- .` to materialize the tree for editing.
- Skeleton pushed before implementation: `feat/oa-darkmode-20261205` created at `274d9e0` and pushed (remote now advances with the implementation commits on that branch only; `main` untouched).

## What changed (pure frontend)

- `src/ui/theme.ts` (new): palette tokens (`OA_THEME_PALETTE`), generated `OA_THEME_CSS` (`:root` / `.wb-app` light defaults, `[data-theme="dark"]` overrides, `color-scheme`, input/placeholder/focus rules), resolution/persistence helpers (`resolveOaTheme`, `readStoredOaTheme`, `persistOaTheme`, `resolveInitialOaTheme`, `applyOaTheme`), and pure contrast/saturation helpers used by tests.
- `src/ui/ThemeToggle.tsx` (new): `useOaTheme` hook + toggle button (`data-testid="theme-toggle"`, label shows the target theme). Initial theme = stored choice else system; toggling persists to `localStorage["oa-theme"]` and stamps `<html data-theme>`; while no stored choice exists, live `prefers-color-scheme` changes are followed without persisting.
- `src/app/wave3-app.tsx`: hook wired at the shell root (`data-theme` on `.wb-app`), toggle placed in the chat header actions, `OA_THEME_CSS` prepended to the injected stylesheet, and every hardcoded color in `WORKBUDDY_CSS` + inline styles replaced by `var(--oa-…)` tokens (session list/sidebar, messages + user bubble, composer dock/popovers, code cards, inline approvals/tool cards, right-panel settings sections, generation stream, global-search overlay, banners).
- All `src/ui/*` panels tokenized: Approval, BudgetGate, Composer (incl. former saturated `rgba` borders), CronPanel, DiffPreview (add/del lines), McpServerConfig, McpToolsPanel, SessionTree (meta accents), SnapshotStoragePanel, TaskPanel, Terminal (code-bg/text, stderr/system/command colors), VaultUnlockPanel. No decorative/explanatory elements added; the only new UI element is the functional theme toggle.
- `public/index.html` boot shell: grayscale/low-saturation boot colors; boot script now reads `localStorage["oa-theme"]` first, else system preference, and sets `data-theme` explicitly for both themes (no flash). `public/logs.html`: same dual-theme token set + same boot resolution (follows the main app's stored choice; no separate switch on that page).
- `public/assets/index-7282b95bd7.css`: `:root` / `:root[data-theme=light]` variables moved to the same grayscale/low-saturation values (light theme also gains explicit `--accent`/`--danger`); remaining saturated legacy hexes replaced with low-saturation equivalents (file contains no hex with HSL saturation > 0.35).
- `src/index.js`: `ASSET_CSP` hashes updated for the changed index boot script (`sha256-way6OgrcFZ2uh4WzFZ0a3Sq6luPiOCVMhw/oTdXh+yw=`) and the new logs boot script (`sha256-mlhcl8KvRMBubolx1UzRVvtrLvmdAfcDS8F4933afDE=`); the existing watchdog hash is unchanged. This is hash alignment for the existing inline-script mechanism — no server execution dependency is introduced.

## Palette (variable → light / dark)

Neutrals are pure grays (R=G=B). Auxiliaries are low-saturation (max HSL saturation 0.33, `--oa-warning` light; all others ≤ 0.28).

| Variable | Light | Dark |
|---|---|---|
| `--oa-bg` | `#f4f4f4` | `#111111` |
| `--oa-surface` | `#ffffff` | `#1a1a1a` |
| `--oa-surface-2` | `#ececec` | `#242424` |
| `--oa-surface-3` | `#dedede` | `#2f2f2f` |
| `--oa-border` | `#d9d9d9` | `#333333` |
| `--oa-border-strong` | `#b8b8b8` | `#4d4d4d` |
| `--oa-text` | `#1a1a1a` | `#e8e8e8` |
| `--oa-text-secondary` | `#3d3d3d` | `#c6c6c6` |
| `--oa-text-muted` | `#5c5c5c` | `#ababab` |
| `--oa-accent` | `#4f6f6a` | `#93b3ad` |
| `--oa-accent-bg` | `#e7eded` | `#232d2b` |
| `--oa-accent-border` | `#b5c1be` | `#465550` |
| `--oa-on-accent` | `#ffffff` | `#111111` |
| `--oa-success` | `#476b4f` | `#9db8a1` |
| `--oa-success-bg` | `#e9edea` | `#202b22` |
| `--oa-success-border` | `#b7c2ba` | `#435446` |
| `--oa-warning` | `#73613a` | `#b3a37f` |
| `--oa-warning-bg` | `#f1efe8` | `#26241f` |
| `--oa-warning-border` | `#c9bda0` | `#686047` |
| `--oa-error` | `#7c4a4a` | `#c69a9a` |
| `--oa-error-bg` | `#f2ebeb` | `#282222` |
| `--oa-error-border` | `#cdb0b0` | `#6e5555` |
| `--oa-highlight` | `#dedac9` | `#5f5943` |
| `--oa-code-bg` | `#ececec` | `#242424` |
| `--oa-code-text` | `#262626` | `#d9d9d9` |
| `--oa-scrim` | `rgba(0,0,0,.38)` | `rgba(0,0,0,.62)` |

Contrast (asserted in tests, 25 fg/bg pairs per theme): minimum ratio light **4.65:1** (`--oa-accent` on `--oa-accent-bg`), dark **5.72:1** (`--oa-text` on `--oa-highlight`); body text (`--oa-text`) is ≥ 12.4:1 on every surface in both themes.

## Verification

- Typecheck: `npm run typecheck:app` → **rc=0**.
- Targeted suite `tests/run_oa_darkmode_20261205.sh` → **9/9 pass** (resolution matrix, persistence + hostile-storage, `applyOaTheme`, palette grayscale/saturation/contrast, no-hardcoded-color source audit, boot+CSP hash audit, SSR toggle render, jsdom toggle→persist→remount, jsdom system-follow without persisting).
- Build smoke: `vite build --outDir /tmp/oa-darkmode-dist` → rc=0 (764 modules); new entry `wave3-app-CXDhcXkS.js` (1,033,751 B) contains `oa-theme` and `mcp-server-retry` (the release script's entry selector). Build artifacts are **not** committed — CI (`scripts/build-wave3-release.sh`) rebuilds and switches the entry on merge to `main`.
- Full-suite reconciliation (detached `nohup` runs + log polling, `tests/run_oa_wave3_full_suite.sh`):

  | Run | tests | pass | fail | skipped | rc |
  |---|---|---|---|---|---|
  | baseline `274d9e0` (detached worktree) | 606 | 605 | 0 | 1 | 0 |
  | this branch | 615 | 614 | 0 | 1 | 0 |

  Failure-set symmetric difference: **∅**. Pass-set difference: exactly the 9 new dark-mode tests, nothing else (pass-only-in-baseline = ∅; the single skip is the pre-existing A4 `[BLOCKED-CODEKNIFE]` residual on both sides).

## Not done / handover

- Not merged into `main` (per task; serial merge lane separate). On merge, CI rebuilds the bundle and switches `public/index.html` to the new entry; no bundle pruning is included here.
- No real-browser screenshot evidence in this lane (jsdom + SSR + build smoke only); visual spot-check is left to the merge/verify lane.
