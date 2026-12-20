# OA-BETA-VERIFY10 — one-agent beta verification (2026-12-20)

- **Task**: `fix/oa-beta-verify10-20261220` · marker `OA-BETA-VERIFY10-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify10-20261220` (report-only; target is remote `beta`, never `main`)
- **Isolated checkout**: `/work/oa-verify10-2133` (unique suffix; cloned via broker `insteadOf`)
- **Session tmp**: `/tmp/oa-verify10-2133/`
- **Host**: `4f65618741e9` (12-hex name is **not** used as sandbox proof; `/work` + broker remote verified directly)
- **Verified beta head**: `8379b126b567b0919a10c862a9cd917fd0698b3b` (`git ls-remote origin refs/heads/beta`; unchanged before/after verification)
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **Previous round**: verify9 branch `fix/oa-beta-verify9-20261220` = `3c9d8ccfb4f2073df3813fc78da5a4cbaa8b8640` (settled as 7124; **not redone** here)

## 0. Gate0

**PASS.**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists; isolated target `/work/oa-verify10-2133` created | PASS |
| Target repo | `/work/one-agent` is a git repo (`git rev-parse --show-toplevel`) | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` and `git@github.com:` → `code.stickland.top` broker (plus cnb rewrites) | PASS |
| Credentials | broker capability; no credential printed in logs or this report | PASS |
| Disk | `df -h /work`: overlay 108G, **102G available** (≥20G) | PASS |
| hostname | `4f65618741e9`; not treated as proof by itself | N/A |

No blocked gate; no zero-write stop needed.

## 1. Beta head change check

```console
$ git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/oa-beta-verify9-20261220
8379b126b567b0919a10c862a9cd917fd0698b3b	refs/heads/beta
3c9d8ccfb4f2073df3813fc78da5a4cbaa8b8640	refs/heads/fix/oa-beta-verify9-20261220
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- beta head is **unchanged since verify9** (`8379b126` in both rounds); there is no new beta commit to re-audit. Re-checked after the smoke and before settlement: `8379b126b567b0919a10c862a9cd917fd0698b3b	refs/heads/beta` (same).
- Because the head did not move, verify9's already-settled findings were **not redone** (no full suite rerun, no bundle-freshness rerun). This round adds the real-browser key-operation smoke that verify9 did not do.

## 2. Real-browser key-page smoke

**Module**: `one-agent` Wave3 web app, served by the real Worker (`wrangler dev --local`) from beta's committed `public/` assets. Browser: Playwright Chromium (headless), viewport 1280×800.

Exact setup commands:

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-verify10-2133/wrangler-state --file schema.sql
(rc=0)

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8792 \
    --persist-to /tmp/oa-verify10-2133/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8792
```

Exact smoke command:

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify10-2133/ms-playwright \
    node /tmp/oa-verify10-2133/browser-tools/smoke.mjs
(rc=0)
```

Result lines, verbatim (sanitized; no credentials involved):

```text
GET /: HTTP 200
unconfigured hint text: "未配置网关地址和 API key · 去配置"
after 去配置 activeElement: {"tag":"INPUT","testid":"api-key","placeholder":"粘贴你的 API key"}
vault UI text matches: []
vault DOM count: {"leafTextNodes":0,"links":0}
GET /vault: HTTP 404 bytes=0
subtitle elements: []
stale explainer strings present: []
seeded row id: 1aad618c-2b5a-405f-9d99-c35f759a2bda
after first delete click: confirm/cancel/row: true/true/true
after cancel: confirm rows / session rows: 0/1
delete toast: "已删除会话「未命名会话」 | 撤销"
row after confirmed delete: 0
row after undo: 1
console errors: []
```

### 2.1 Key operations

| Operation | Observed | Verdict |
|---|---|---|
| Unconfigured prompt | composer disabled with `未配置网关地址和 API key · 去配置` | PASS |
| 「去配置」 landing | right panel opens; active element is `INPUT[data-testid="api-key"]`, placeholder `粘贴你的 API key` | PASS |
| Vault entry | page text contains no `金库`/`vault`; 0 leaf text nodes, 0 links; `GET /vault` → `404 0` | PASS (vault entry absent) |
| Delete second confirmation | first click on 删除会话 swaps to `确认删除` + `取消`; row still present | PASS |
| Delete cancel | confirm step clears; session row remains | PASS |
| Delete confirm | row removed; toast `已删除会话「未命名会话」` with `撤销` | PASS |
| Delete undo | `撤销` restores the row | PASS |
| Console errors | `[]` | PASS |

### 2.2 Subtitle / explainer labels

- Rendered `[class*="subtitle"]` elements: **0** (`subtitle elements: []`).
- Stale explainer strings checked in the live body text (same list as the OA-STRIP-EXPLAINERS regression): **none present** (`stale explainer strings present: []`).
- No secondary-description/subtitle label was added to the key pages.

## 3. Targeted regression tests

Compiled only the relevant test files (not the full suite) with the repo's normal tsc flags, then ran them:

```console
$ mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)
$ ./node_modules/.bin/tsc "${SRC[@]}" \
    tests/oa_delete_confirm_20261218.test.tsx \
    tests/oneagent_vault_removal_regression_20261218.test.ts \
    tests/oa_panel_simplify_20261214.test.tsx \
    tests/oa_ui_residual_20261214.test.tsx \
    --outDir /tmp/oa-verify10-2133/targeted-build --rootDir . \
    --target ES2022 --module ESNext --moduleResolution Bundler --jsx react-jsx \
    --strict --skipLibCheck --rewriteRelativeImportExtensions --types node \
    --lib ES2022,DOM,DOM.Iterable
(tsc rc=0)

$ OA_REPO_ROOT=/tmp/oa-verify10-2133/targeted-build node --test \
    /tmp/oa-verify10-2133/targeted-build/tests/oa_delete_confirm_20261218.test.js \
    /tmp/oa-verify10-2133/targeted-build/tests/oneagent_vault_removal_regression_20261218.test.js \
    /tmp/oa-verify10-2133/targeted-build/tests/oa_panel_simplify_20261214.test.js \
    /tmp/oa-verify10-2133/targeted-build/tests/oa_ui_residual_20261214.test.js
```

Summary, verbatim:

```text
# tests 15
# suites 0
# pass 15
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 28760.417356
```

## 4. New problems

**无.** No new problem found in this round. The verify9 stale-bundle finding is carried over unchanged because the beta head did not move; it is not re-reported or re-verified here.

## 5. Verdict

- **Beta head**: PASS (`8379b126b567b0919a10c862a9cd917fd0698b3b`, unchanged since verify9, matches `ls-remote`).
- **Real-browser key operations**: PASS (vault entry absent, delete second confirmation/cancel/confirm/undo, unconfigured hint + 去配置 focus, no subtitle explainers, no console errors).
- **Targeted tests**: PASS (15/15).
- **Product code changes**: none (report-only).
- **Merge**: N/A in this lane; the report branch is settled pending merge. Merge is what completes the task.

OA-BETA-VERIFY10-DONE
