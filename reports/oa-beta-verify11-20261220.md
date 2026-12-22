# OA-BETA-VERIFY11 — one-agent beta verification + hint dedup fix (2026-12-20)

- **Task**: `fix/oa-beta-verify11-20261220` · marker `OA-BETA-VERIFY11-DONE` · repo `one-agent`
- **Report/fix branch**: `fix/oa-beta-verify11-20261220` (from `origin/beta`; never pushed to `main`/`beta`)
- **Isolated checkout**: `/work/oa-verify11-2218` (unique suffix; cloned through the broker)
- **Session tmp**: `/tmp/oa-verify11-wrc01Z/`
- **Host**: `7510cb211245` (12-hex name is **not** used as sandbox proof; `/work`, broker remote and disk were checked directly)
- **Verified beta head**: `8379b126b567b0919a10c862a9cd917fd0698b3b` (unchanged before/after)
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **Previous round**: verify10 `fix/oa-beta-verify10-20261220` = `b1fbe355b1b35953b245825f28bc4cb5e8fd97fe` (settled 7139; **not redone**)

## 0. Gate0

**PASS.**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists; isolated target `/work/oa-verify11-2218` cloned | PASS |
| Target repo | `/work/one-agent` is a git repo | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` and `git@github.com:` → `code.stickland.top` broker (plus cnb rewrites) | PASS |
| Credentials | broker capability; no credential printed in logs or this report | PASS |
| Disk | `df -h /work`: overlay 108G, **100G available** (≥20G) | PASS |
| hostname | `7510cb211245`; not treated as proof by itself | N/A |

No blocked gate; no zero-write stop needed.

## 1. Beta head and prior round

```console
$ git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/oa-beta-verify10-20261220
8379b126b567b0919a10c862a9cd917fd0698b3b	refs/heads/beta
b1fbe355b1b35953b245825f28bc4cb5e8fd97fe	refs/heads/fix/oa-beta-verify10-20261220
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

beta head is the same `8379b126` as verify9/verify10. verify10's settled findings
(vault entry absent, delete confirm/cancel/confirm/undo, 去配置 focus) were therefore
**not redone**; this round adds the real narrow-screen smoke and the key-hint dedup.

## 2. Real browser smoke (narrow + desktop)

**Module**: one-agent Wave3 web app served by the real Worker (`wrangler dev --local`) from
the committed `public/` assets. Browser: Playwright Chromium (headless), viewport
**390×844** (narrow) and **1280×800** (desktop sanity).

Setup:

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-verify11-wrc01Z/wrangler-state --file schema.sql
(d1_rc=0)

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8793 \
    --persist-to /tmp/oa-verify11-wrc01Z/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8793
```

Exact smoke command:

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify11-wrc01Z/ms-playwright \
    node /tmp/oa-verify11-wrc01Z/browser-tools/smoke11.mjs
(node rc=0)
```

Result lines, verbatim (after the fix; sanitized):

```text
GET /: HTTP 200
narrow-390 initial: {"innerWidth":390,"innerHeight":844,"docScrollWidth":390,"docClientWidth":390,"bodyScrollWidth":390,
  "hamburger":{"display":"flex","rect":{"x":310,"y":24,"width":30,"height":32}},
  "sidebar":{"transform":"matrix(1, 0, 0, 1, -320, 0)","rect":{"x":-320,"y":0,"width":320,"height":844}},
  "composer":{"x":29,"y":691.5,"width":278.390625,"height":55.5},
  "reason":{"x":16,"y":756,"width":358,"height":32},
  "placeholder":"输入任务","reasonText":"未配置网关地址和 API key · 去配置"}
hint occurrences narrow: {"needle":"未配置网关地址和 API key","placeholderHas":false,"reasonHas":true,
  "visibleLines":["未配置网关地址和 API key · 去配置"],"total":1}
drawer open: sidebar rect {"x":0,"y":0,"width":320,"height":844}
drawer backdrop visible: true
drawer closed via backdrop: true
after 去配置 right sheet box: {"x":0,"y":388.25,"width":390,"height":455.75}
  viewport 390x844 focused: {"testid":"api-key","tag":"INPUT","placeholder":"粘贴你的 API key"}
right sheet within viewport: true
model menu box: {"x":10,"y":471.546875,"width":360,"height":316.453125} within viewport: true
rows after new-task: 2
confirm/cancel visible after first delete click: true true
rows after cancel: 2
rows after confirm: 1
toast texts: ["未配置网关地址和 API key · 去配置","已删除会话「未命名会话」\n撤销"]
rows after undo: 2
vault surfaces: {"textHits":[],"links":0,"testids":0,"getVaultPath":"http://127.0.0.1:8793/vault"}
console/page errors: []
```

HTTP paths on the same server:

```console
$ curl -sS -o /dev/null -w '<path> %{http_code} %{size_download}\n' http://127.0.0.1:8793<path>
/                                 200 3249
/lab                              200 31578
/vault                            404 0
/invite                           404 0
/library                          404 0
/assets/wave3-app-oImO4-4a.js      200 6728798
```

Key operations:

| Operation | Observed | Verdict |
|---|---|---|
| Narrow layout | `documentElement.scrollWidth == clientWidth == 390`; composer and reason inside 390 | PASS (no horizontal overflow) |
| Narrow drawer | sidebar `0,0,320,844`; backdrop closes it | PASS |
| Narrow right panel | bottom sheet `390×455.75` at `y=388.25` (54dvh), fully inside viewport; 去配置 focuses `INPUT[data-testid="api-key"]` | PASS |
| Narrow model picker | menu `360×316.45` at `x=10`, fully inside viewport | PASS |
| Narrow delete flow | first click → 确认删除/取消; cancel keeps row; confirm removes it; toast offers 撤销; undo restores | PASS |
| Vault entry | body text hits `[]`, vault links `0`, vault testids `0`; `GET /vault` / `/invite` / `/library` → `404 0` | PASS (absent) |
| Console/page errors | `[]` | PASS |
| Desktop sanity | `scrollWidth == clientWidth == 1280`, hamburger hidden, sidebar 280px | PASS |

## 3. Key-unconfigured hint dedup (small fix)

Before the fix the same sentence occupied the composer **placeholder** and the
`send-disabled-reason` row (`… · 去配置`), plus its `aria-label`:

```text
placeholder: 未配置网关地址和 API key
reason:      未配置网关地址和 API key · 去配置
aria-label:  未配置网关地址和 API key
```

The reason row already owns the blocker and the only CTA (去配置), so the disabled
placeholder is now neutral (`输入任务`); the ready state keeps
`输入任务，Enter 发送，Shift+Enter 换行`. `src/app/wave3-app.tsx` (`composerPlaceholder`
next to `composerBlockReason`) and `tests/oa_ui_residual_20261214.test.tsx` (asserts the
placeholder no longer repeats the reason) were updated.

After the fix, real-browser hint states:

```text
both missing, panel closed: placeholder="输入任务", reason="未配置网关地址和 API key · 去配置", occurrences=1
both missing, panel open:   placeholder="输入任务", reason=…, aria-label=…, settings-status=… (panel status)
gateway set, key missing:   placeholder="输入任务", reason="未配置 API key · 去配置"
key set, gateway missing:   placeholder="输入任务", reason="未配置网关地址 · 去配置"
```

The settings panel's `settings-status` still states the same condition while the panel is
open; that is the panel's own status, not a second composer prompt.

## 4. Targeted tests

Compiled only the relevant tests with the repo's normal tsc flags, then ran them.

```console
$ ./node_modules/.bin/tsc <all src ts/tsx> tests/oa_new_entry_20261215.test.tsx \
    tests/model_picker_clip_v2_20261214.test.ts \
    --outDir /tmp/oa-verify11-wrc01Z/targeted-build --rootDir . \
    --target ES2022 --module ESNext --moduleResolution Bundler --jsx react-jsx \
    --strict --skipLibCheck --rewriteRelativeImportExtensions --types node \
    --lib ES2022,DOM,DOM.Iterable
(tsc rc=0)

$ OA_REPO_ROOT=/tmp/oa-verify11-wrc01Z/targeted-build node --test \
    /tmp/oa-verify11-wrc01Z/targeted-build/tests/oa_new_entry_20261215.test.js \
    /tmp/oa-verify11-wrc01Z/targeted-build/tests/model_picker_clip_v2_20261214.test.js
# tests 12
# pass 12
# fail 0
# cancelled 0
# skipped 0
# todo 0
(node rc=0)
```

The run prints the known jsdom `activeElement.attachEvent is not a function` stack
(same harness noise as verify7); both affected subtests still report `ok` and the suite
has `# fail 0`.

Hint-fix regression set:

```console
$ ./node_modules/.bin/tsc <all src ts/tsx> tests/oa_ui_residual_20261214.test.tsx \
    tests/ui_beautify.test.tsx --outDir /tmp/oa-verify11-wrc01Z/targeted-build2 ... (same flags)
(tsc rc=0)

$ OA_REPO_ROOT=/tmp/oa-verify11-wrc01Z/targeted-build2 node --test \
    /tmp/oa-verify11-wrc01Z/targeted-build2/tests/oa_ui_residual_20261214.test.js \
    /tmp/oa-verify11-wrc01Z/targeted-build2/tests/ui_beautify.test.js
# tests 10
# pass 10
# fail 0
# cancelled 0
# skipped 0
# todo 0
(node rc=0)
```

## 5. Build / release check

The hint fix is in the served bundle, so the committed release asset was rebuilt
(this also clears verify9's carried-over stale-bundle finding):

```console
$ bash scripts/build-wave3-release.sh
entry: wave3-app-DqWKKpuX.js -> wave3-app-oImO4-4a.js
wave3 release entry: /assets/wave3-app-oImO4-4a.js
wave3 release sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3
(rc=0)

$ bash scripts/build-wave3-release.sh --check
wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js
wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3
(rc=0)

$ npm run typecheck:app
> tsc -p tsconfig.app.json
(rc=0)
```

## 6. New problems

**无.** No new problem found. The known hint-surface repetition from verify7 is now
reduced to one composer occurrence; the open settings panel still shows its own status.
The verify9 stale-bundle finding no longer reproduces (`--check` rc=0).

## 7. Verdict

- **Beta head**: PASS (`8379b126…`, unchanged).
- **Narrow screen**: PASS (no overflow; drawer, right sheet, model picker and delete flow all work at 390×844).
- **Hint dedup**: PASS after the small fix (1 composer occurrence; single 去配置 CTA).
- **Tests/build**: PASS (12/12 narrow, 10/10 hint regression, typecheck rc=0, release `--check` rc=0).
- **Merge**: N/A in this lane; the branch is settled pending merge. Merge is what completes the task.

OA-BETA-VERIFY11-DONE
