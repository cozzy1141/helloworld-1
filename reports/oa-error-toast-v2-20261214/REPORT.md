# OA-ERROR-TOAST-V2 — 2026-12-14

Lane: `fix/one-agent-error-toast-v2-20261214` (target `beta`, push only — no merge/deploy)
Base: `origin/beta` @ `f87044b` ("merge: CNB 补齐 v31/v33/v34/v35 stage")
Host: `756510241fd7` (lease host, not control-plane `hcss-ecs-47d5`)

## Gate0

| Check | Result |
|---|---|
| Lease host / not control-plane | PASS — `756510241fd7` |
| `/work` exists | PASS |
| Staged creds `/work/gitcred-stage/.git-credentials` | PASS |
| Free space | PASS — overlay ~101G free (need ≥20G) |
| Clone | PASS — `--filter=blob:none`, .git ~22M, staged credential helper |

`lane_notify` seq1 `start` sent (broker response check logged an ENOENT but the notify call itself succeeded).

## Problem

Reported live failure: a full-width pink error strip took ~35% of the screen, covered the model
selector, had no close button, and showed `credential resolution failed: VAULT_LOCKED` twice —
once in the transcript and once in `generation-actions-status` — with no unlock entry. The sidebar
copy also called the vault key "可选 (optional)" while sending required it.

## Implementation

| File | Change |
|---|---|
| `src/app/error-toast-copy.ts` (new) | Maps stable credential codes (`VAULT_LOCKED`, `VAULT_UNAVAILABLE`, `UNKNOWN_KEY`, `DECRYPT_FAILED`, `STALE_ENVELOPE`, `INVALID_ENVELOPE`, `STORAGE_FAILURE`, `INVALID_SECRET_SOURCE`, `INVALID_CONFIG`), context-limit and missing-key cases to one short Chinese sentence + action (`unlock-vault` / `settings` / `retry`). Raw text/code is never copied into the message; code is only exposed on `data-code`. |
| `src/ui/ErrorToast.tsx` (new) | Compact toast: `role="alert"`, `aria-live="assertive"`, Chinese text, optional action, labelled close button (`关闭错误提示`). |
| `src/app/wave3-app.tsx` | Replaced the error strips with a fixed top-right toast (top bar at ≤720px); both credential-resolve and generation catches now show Chinese copy and set the toast; transcript copy is localized while `generation.status` keeps the machine text for retry/debug; toast action routes to unlock (expands/open vault panel + mobile drawer), settings, or retry; toast clears on next turn/retry; error-phase `generation-actions-status` is visually hidden (`oa-sr-only`) but remains in the DOM for existing selectors. Send/retry logic (`onSend`, `rememberFailed`, `retryFailedGeneration`) is unchanged. |
| `tests/oa_gapq4_f4_overflow.test.tsx` | Updated the terminal-overflow transcript assertion from raw `maximum context` to the new localized sentence. The structured status assertion is unchanged. |

No send-contract change; no new provider/vault behavior. No secrets, passphrases, endpoints, or key
material added. `git diff --check` clean.

## Backtest evidence

### Build / static

- `npx tsc -p tsconfig.app.json` → exit 0 (`TYPECHECK_OK`)
- `npm run build:wave3` → `✓ built in 29.72s`, bundle `public/assets/wave3-app-D1K2ZJIk.js`
- Build artifacts were removed before commit (`git clean -fd public/assets`), leaving only source/test/report changes.

### New regression suite — `tests/run_oa_error_toast_v2_20261214.sh`

```
# tests 3
# pass 3
# fail 0
```

1. copy map: `credential resolution failed: VAULT_LOCKED` → `金库未解锁，消息没有发出去。` + `解锁金库`; nine credential codes never echo code/raw English; generic → `生成失败，请重试。` + `重试`.
2. jsdom vault-locked send: no fetch call; toast `role=alert`, text is the Chinese sentence, `data-code=VAULT_LOCKED`; toast is `position: fixed`, `top: 64px`, `max-width: 360px`, outside `.oa-composer-dock`; model selector still present; action expands `vault-details` and reveals `vault-unlock-panel`; close removes the toast but leaves the error phase and Retry; no English in toast/transcript/body.
3. jsdom provider 500: transcript contains the Chinese failure sentence only; action `重试` triggers exactly one re-send (fetch calls 1→2).

### Browser verification (real Vite bundle, Playwright Chromium)

Served the branch build locally at `127.0.0.1:8792` with a throwaway localStorage key so the real
vault resolver fails closed (`VAULT_LOCKED`) before any network call. No passphrase, real key, or
prod endpoint used. Evidence: `evidence/browser-verify.json`, PNGs in `evidence/`.

| Viewport | Toast box | Model selector overlap | Composer overlap | In viewport | Raw English in toast/transcript/body | Close | Action opens unlock |
|---|---|---|---|---|---|---|---|
| 1280×900 | x968 y64, 296×50 | 0×0 (area 0) | 0×0 (area 0) | yes | false / false / false | toast gone, Retry remains | details open, panel visible, `data-drawer-open=true` |
| 540×900 | x12 y56, 516×50 | width 74 × height 0 (area 0) | width 516 × height 0 (area 0) | yes | false / false / false | toast gone, Retry remains | details open, panel visible, `data-drawer-open=true` |

Console errors: none. Mobile horizontal overflow: 0. The toast is 50px tall, not a ~35% strip, and
its vertical box never intersects the bottom composer / model selector row.

### Regression suites

| Suite | Result |
|---|---|
| `run_oa_obs1_stopretry_20261205.sh` | 1/1 pass |
| `run_oa_gap_q4_20261206.sh` | 20/20 pass |
| `run_oa_wave3_app_backtest.sh` | 6/6 pass |
| `run_oa_vault_failfix2.sh` | 3/3 pass |
| `run_oa_vault_init.sh` | 5/5 pass |
| `run_oa_vault_providerkey_write.sh` | 9/9 pass |
| `run_oa_vault_write_contract.sh` | 15/15 pass |
| `run_oa_darkmode_20261205.sh` | 9/9 pass |
| `run_oa_secret_vault_14c2.sh` | 10/10 pass |
| `run_oa_secret_vault_wiring.sh` | 10/10 pass |
| `run_oa_wave3_full_suite.sh` | 748 pass / 1 fail / 1 skipped |

The one full-suite failure is **pre-existing and unrelated**: `P5 no asset/build-surface rollback`
expects `public/index.html` to reference `assets/wave3-app-*.js`, while beta's committed
`public/index.html` references the older `index-*.js` shell. `git diff origin/beta -- public/index.html`
is empty; this branch does not touch it. The P5 guard is outside this lane's scope.

## Conflict risk

`src/app/wave3-app.tsx` is also edited by the four pending branches (`hide-debug` ~183 lines,
`model-picker`, `vault-flow`, `panel-simplify`) near the error strips (~1730–1776), generation
actions (~2054), and CSS (~2563+). This lane touches the same file at:

- imports, near line 83;
- error state + effect, near 677 and 703;
- both error catches, near 1217 and 1500;
- layout state/action handler, near 1553;
- toast render, near 1825;
- vault `<details>` ref, near 1985;
- `generation-actions-status`, near 2101;
- shell CSS, near 2608 and the ≤720px media query.

Rebase this branch after those land and keep the toast block/CSS as a unit. The only other touched
file is `tests/oa_gapq4_f4_overflow.test.tsx` (one assertion), unlikely to collide.

## Branch

Remote: `origin/fix/one-agent-error-toast-v2-20261214`
Implementation commit: `aa299fda068501b76391f38b9cdab2dadc28292e` (`aa299fd`, pushed).
This report-only follow-up commit is the final branch tip.
No merge to `beta`/`main`, no deploy, no prod data/credentials, no vault passphrase setup.
