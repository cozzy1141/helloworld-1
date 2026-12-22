# OA-VERIFY48 · global search snippet correctness

- Marker: `OA-VERIFY48-DONE`
- Lane: `fix/oa-verify48-20261222`
- Repo: `stickland1101/one-agent`
- Base: `beta` `630ccd9` (`main` reference `23ff809`)
- Code head: `e3680fb`
- Status: **settled, pending merge** (this lane never merged into `beta`)

## Gate0

Positive checks on the executor used for the final run (`hostname fe61a716d01e`; the
12-hex hostname alone is not treated as sandbox proof):

- `/work/one-agent` is a git work tree: `git rev-parse --is-inside-work-tree` → `true`.
- `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`.
  `git config --get-regexp insteadOf` shows `https://github.com/` → broker
  `https://code.stickland.top/v1/cred/v1/git/git/github/` (plus `git@github.com:`, cnb rules).
- `df -h /work` → overlay 108G, 105G available (≥ 20G).
- Isolated checkout `/work/oa-v48-r4` (unique suffix), session tmp
  `/tmp/oa-v48-r4-20261222`; the shared `/work/one-agent` checkout was only read for
  Gate0, never used for edits.
- No anonymous `github.com` clone: the checkout was fetched through the broker URL
  resolved by `insteadOf`. No credential value was printed.

The session was migrated between executors several times during this lane. Each time the
isolated checkout was recreated from the already-pushed branch (`15d84cd`) on the new
host; no work was taken from another lane's checkout.

## Surface

`src/app/globalSearch.ts` — the global search overlay's result snippets
(`windowSnippet`, `searchDocuments`). This surface was not covered by verify41/42/46/47.

Two defects found on `beta 630ccd9`:

1. **VERIFY48-01** `windowSnippet` appended the leading ellipsis *after* budgeting the
   window. A left-clipped match that reached the right edge was then truncated by one
   character, violating the documented “the match stays fully visible” contract.
2. **VERIFY48-02** `searchDocuments` highlighted `tokens[0].length` at the earliest
   token's position. For a multi-token query whose earliest match is not the first token
   the mark had the wrong length (query `bar toolongtoken` over body
   `toolongtoken bar` marked `too`).

## Surface list (conflicts with 7926 / 7919)

- **7926 (verify47)**: clipboard copy feedback for the transcript “复制” button and the
  fenced-code card copy button. **No conflict** — different modules and DOM surface
  (`Clipboard API` feedback vs. search snippet text). This lane does not touch copy
  buttons.
- **7919 (verify46)**: narrow-screen 320/390 checks, model catalog source, stale
  committed live-bundle entry. **No conflict** — this lane does not change layout,
  catalog, or the bundle entry (the release bundle was built only for the smoke and
  then reverted). Adjacent only in that both are browser/frontend surfaces; the search
  overlay's `@media (max-width: 640px)` rule is untouched.
- Earlier verifies 41/42 were reviewed to avoid duplication (prompts/catalog/narrow
  screens; session refresh/unnamed sessions). Neither covers search snippets.

## Failing fixture first (red/green)

Fixture: `tests/oa_verify48_search_snippet_20261222.test.ts`
Runner: `tests/run_oa_verify48_search_snippet_20261222.sh`

```
# before the fix (src/app/globalSearch.ts at 630ccd9)
red-rc=1
not ok 1 - windowSnippet keeps a left-clipped match whole
not ok 2 - multi-token query highlights the token that actually matched (body)
not ok 3 - multi-token query highlights the token that actually matched (title)
not ok 5 - fuzz: snippet budget is respected and a fitting match is never cut
# pass 1
# fail 4

# after the fix
focused-rc=0
# tests 5
# pass 5
# fail 0
```

The fuzz case pins both invariants over 5,000 deterministic pseudo-random windows:
`snippet.length <= maxLength`, and a match that fits the budget is never cut.

## Fix

`src/app/globalSearch.ts`:

- `windowSnippet` reserves ellipsis-marker space before choosing the window; markers are
  cosmetic and are dropped rather than overflowing the budget; a whole text that already
  fits is returned unchanged; the match keeps priority over context.
- `firstTokenMatch` returns the earliest token *with* the token text, so the highlight
  length matches what was actually found (body and title paths).

## Verification (final code)

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npm run typecheck:app` | `typecheck-rc=0` |
| Focused fixture | `tests/run_oa_verify48_search_snippet_20261222.sh` | `focused-rc=0`, 5/5 pass |
| Existing search tests | `node --test` on compiled `tests/global_search.test.ts` | 13/13 pass (the boundary case `windowSnippet("abcdefghij", 3, 2, 10)` is green) |
| Full suite | `OUT=… tests/run_oa_wave3_full_suite.sh` | see below |

Full-suite note (honest): the suite ran once on an earlier host against `15d84cd`
(before the boundary fast-path): `full-suite-rc=1`, `# tests 708`, `# pass 706`,
`# fail 1`, `# skipped 1`. The only failure was
`not ok 75 - snippet window stays within the cap and always contains the match`
(the existing exact-boundary expectation). That case is fixed by the boundary fast-path
and the same test file now passes 13/13 on the final code. A full-suite rerun on the
final head was started twice but the executor session was migrated before it finished;
no rc=0 full suite is claimed here.

## Smoke

- **Module**: global search overlay in the real built app (`public/index.html` →
  `/assets/wave3-app-BaMCxJlx.js`, sha256
  `0a7dc3802be128e023d14e9b43b219e9eceebeb6cc61278de74fdc82a649401c`).
- **Setup** (all rc quoted):
  - `bash scripts/build-wave3-release.sh` → `build-release-rc=0`
  - `npx wrangler d1 execute one-agent-logs --local --persist-to /tmp/oa-v48-r4-20261222/wrangler --file schema.sql -y` → `d1-rc=0`
  - `npx wrangler dev --local --ip 127.0.0.1 --port 18848 --persist-to /tmp/oa-v48-r4-20261222/wrangler` → `wrangler-ready-rc=0 http=200`
  - `npx playwright install chromium` → `pw-browser-rc=0` (Chrome Headless Shell 161.0.8219.4)
- **Exact command**:
  `cd /tmp/oa-v48-r4-20261222/browser-tools && PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-v48-r4-20261222/ms-playwright node smoke.mjs`
- **What it does**: opens `http://127.0.0.1:18848/` in real Chromium, fills gateway +
  API key through the real settings panel, sends a message containing a 60-char token,
  opens search with `Ctrl+K`, and reads the rendered `<mark>` and snippet.
- **Verbatim output** (sanitized; no credential appears):

```
PASS left-clipped-match-kept-whole {"markLength":60,"expectedLength":60}
PASS snippet-within-budget {"snippetLength":80}
PASS multi-token-highlight-length {"mark":"toolongtoken"}
PASS no-uncaught-page-errors {"pageErrors":[]}
INFO consoleErrors ["Failed to load resource: the server responded with a status of 400 (Bad Request)"]
INFO badResponses [{"status":400,"url":"http://127.0.0.1:18848/api/proxy"}]
SMOKE {"pass":4,"fail":0}
smoke-rc=0
```

The single console error is the expected `/api/proxy` 400 from the deliberately
unreachable gateway (`127.0.0.1:9`) used to make the send fail *after* the user turn was
appended; there are no uncaught page errors.

## Push / self-check

- Checkpoint pushed: `15d84cd` (branch created on the broker remote).
- Final branch head and `git ls-remote` output: `PUSH_SELFCHECK.txt` in this directory.
- Only `fix/oa-verify48-20261222` was pushed; `main`/`beta` untouched; no branch deleted.

## New issues

- **Observation (not fixed in this lane, no overlap with the fixed surface)**: in the
  settings panel with developer mode on and “高级 / 调试” expanded, the panel scrolls
  horizontally: at 1280px `.oa-right-scroll` had `clientWidth 379` vs `scrollWidth 507`
  (also 487 vs 390 at 390px). Evidence from the earlier executor's Chromium run: the
  cron form declares fixed minimum tracks
  `minmax(140px,1fr) minmax(120px,1fr) minmax(180px,2fr) auto` and `BudgetGate` rows use
  `repeat(2, minmax(220px, 1fr))`, both wider than the 320–380px right panel. Impact:
  clipped inputs/buttons in the debug panel. Suggested executor: a UI settings lane;
  fix by making those grids responsive (`minmax(0,1fr)` / `auto-fit`).
- No other new issues.

## Merge

Settled, pending merge into `beta`.
