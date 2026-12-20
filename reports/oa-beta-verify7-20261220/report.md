# OA-BETA-VERIFY7 — one-agent beta verification (2026-12-20)

- **Task**: `fix/oa-beta-verify7-20261220` · marker `OA-BETA-VERIFY7-DONE` · repo `one-agent` · folder `31`
- **Report branch**: `fix/oa-beta-verify7-20261220` (report-only; target is remote `beta`, never `main`)
- **Isolated checkout**: `/work/oa-verify7-1933` (unique suffix)
- **Session tmp**: `/tmp/lane-oa-beta-verify7/`
- **Host**: `01665dbf9005` (12-hex name is **not** used as sandbox proof)
- **Verified beta head**: `fe85b3f0a0d9b42c086860bdc0135347b8d8bcb3`
  (`git ls-remote origin refs/heads/beta` matches local checkout HEAD)
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`

## 0. Gate0

**PASS.**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists with target checkout | PASS |
| Target repo | `/work/oa-verify7-1933` is a git worktree of `/work/one-agent` | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` and `git@github.com:` rewritten to broker `code.stickland.top` (plus cnb rewrites) | PASS |
| credential.helper | `!cred-git-helper` | PASS |
| Disk | `df -h /work`: overlay 108G, **106G available** (≥2G gate) | PASS |
| hostname | `01665dbf9005`; not treated as sandbox proof, `/work` checkout verified directly | N/A |

No blocked gate; no zero-write report needed.

## 1. Findings (ranked)

1. **[Medium, time-sensitive] Model catalog snapshot is 12.8 days old and crosses the stale threshold on 2026-12-21.**
   `src/providers/_meta.json` has `sourceUrl=https://models.dev/api.json`,
   `fetchedAt=2026-12-07T16:43:46.174Z`, `providerCount=5`, `modelCount=391`.
   `src/providers/catalog.ts` uses `STALE_AFTER_DAYS = 14`, so the panel starts warning at
   `2026-12-21T16:43Z`. Runtime reads the vendored snapshot; it never requests models.dev.
   Not a beta blocker, but the snapshot should be refreshed soon.
2. **[Low, by design / verify intent] The unconfigured-key reason appears on more than one DOM surface.**
   SSR of the unconfigured shell contains 4 serialized occurrences of
   `未配置网关地址和 API key`: composer `placeholder`, `send-disabled-reason` `aria-label`,
   the visible reason text (`… · 去配置`), and the collapsed settings panel `settings-status`.
   The empty state itself has exactly one next-step CTA (`empty-open-settings`), and no
   onboarding cards. Existing tests lock this shape as intended; flag only if "one prompt"
   is meant literally for the composer area.
3. **[Low, harness noise] jsdom prints one uncaught `ReferenceError: window is not defined` stack**
   during the composer model-menu test; that test still reports `ok 33` and the suite has
   `# fail 0`. No product failure observed.
4. **[Info] Fresh local D1 has no schema**: `/api/logs/health` is `503` until
   `wrangler d1 execute one-agent-logs --local --file schema.sql` is run (`rc=0`), after which
   it is `200` with `ok:true`. This is local smoke setup, not a beta code defect.

No blocking finding.

## 2. Key UI paths (static check)

### 2.1 Vault entry absence — PASS

- `rg -n 'vault|VAULT_LOCKED' src`: no vault UI component or runtime branch; only comments in
  `src/app/error-plain.ts` (documentation of legacy error text).
- Live bundle `public/assets/wave3-app-DqWKKpuX.js`: `vault` keyword count = **0**.
- Worker smoke: `GET /vault` → `404 0`.
- Regression tests: `ok 560 金库相关模块文件已从源码删除`,
  `ok 561 src 源码不含金库 UI 文案或运行时 VAULT_LOCKED 分支`,
  `ok 562 live 入口存在、唯一且 bundle 不含金库残留`.

### 2.2 Delete-session confirm + undo — PASS

`src/app/wave3-app.tsx`:

- `confirmDeleteId` state at line 1531; first click only sets it (line 2215 `删除会话`).
- Pending state renders `确认删除` (`recent-delete-confirm-*`, line 2190) and `取消`
  (`recent-delete-cancel-*`); closing the row menu clears the pending id.
- Confirmed `deleteSession` captures the record first, refuses an uncapturable delete,
  restores the row on `DELETE_FAILED`, and on success shows a 6 s toast with `撤销`
  (`restoreDeletedSession`, lines 939/988-989).
- Runtime test: `ok 197 DOM: row delete asks first; cancel keeps the session; confirm deletes with feedback`.

### 2.3 Unconfigured-key prompt duplication — PASS (with observation above)

- Send guard (`wave3-app.tsx:1184-1189`): missing key appends **one** assistant note
  `未配置 API key，请在「模型与网关」填写。`, sets the generation to error and returns before
  any provider request.
- Error status is rendered in an `oa-sr-only` span with `aria-hidden` (`wave3-app.tsx:2367-2371`),
  so the transcript note is the only visible copy on that path.
- Empty state has exactly one CTA: `ok 415 empty state is one line + the one thing actually missing`.
- Composer blocker/focus: `ok 441 disabled composer states the real blocker; 「去配置」 lands on the key field`.

### 2.4 Model catalog source / time — PASS (freshness warning near)

- Source of truth: vendored `src/providers/models.dev.json` + `_meta.json`, originally from
  `https://models.dev/api.json`; no runtime fetch (`catalog.ts`, `settings.ts` comments and code).
- At `2026-12-20T11:46Z`: snapshot age `12.797` days, 391 models, 5 providers, threshold 14 days.
- Tests: `ok 565 vendored snapshot matches _meta and ships the registry providers`,
  `ok 570 catalog panel shows snapshot date and model count, warns after 14 days`.

### 2.5 No secondary-description UI additions — PASS

- `git diff --name-only origin/main HEAD -- src public worker` → **0 files**. The beta-only delta
  versus main is reports/metadata (`.credretest-*`, cleanup notes, `reports/**`), so this head adds
  no UI or secondary-description changes at all.
- Explainer guards: `ok 418 OA-STRIP-EXPLAINERS: explainer copy is gone, placeholders carry the hint`,
  `ok 419 OA-STRIP-EXPLAINERS: secondary panels keep labels, not explainer sentences`.
- SSR of the default shell: no `onboarding-task/config/send` cards.

## 3. Build and smoke (exact commands + rc)

```console
$ npm ci --no-audit --no-fund
# added 271 packages in 48s
(rc=0)

$ npm run typecheck:app
> tsc -p tsconfig.app.json
(rc=0)

$ bash scripts/build-wave3-release.sh --check
# internally: npm run build:wave3 -- --outDir <tmp>
✓ built in 42.21s
wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js
wave3 bundle sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
(rc=0)
```

Full suite (`bash tests/run_oa_wave3_full_suite.sh`, tsc-compiled then `node --test`), summary verbatim:

```text
# tests 693
# pass 692
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 129728.327048
```

Targeted key-UI rerun on the compiled tests (vault, delete confirm, panel, catalog, UI residual, new entry, header brand):

```console
$ OA_REPO_ROOT=$PWD node --test tests/oneagent_vault_removal_regression_20261218.test.js \
    tests/oa_delete_confirm_20261218.test.js tests/oa_panel_simplify_20261214.test.js \
    tests/providers_catalog.test.js tests/oa_ui_residual_20261214.test.js \
    tests/oa_new_entry_20261215.test.js tests/oa_header_brand_20261215.test.js
# tests 28
# pass 28
# fail 0
# skipped 0
(rc=0)
```

Real worker smoke (`wrangler dev --local`, built `public/` assets):

```console
$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8787
[wrangler:info] Ready on http://127.0.0.1:8787

$ curl -sS -o /dev/null -w '%{http_code} %{size_download}\n' http://127.0.0.1:8787<path>
/                                     200 3249      (curl rc=0)
/lab                                  200 31578     (curl rc=0)
/assets/wave3-app-DqWKKpuX.js          200 6726971   (curl rc=0)
/assets/catalog-data-v3.js            200 140285    (curl rc=0)
/vault                                404 0         (curl rc=0)
/invite                               404 0         (curl rc=0)
/library                              404 0         (curl rc=0)
/api/logs/health                      503 227       (fresh local D1, no schema)

$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local --file schema.sql
(rc=0)
$ curl ... /api/logs/health
200 223 {"ok":true,...,"d1":true,"kv":true,...}
```

Smoke covers the built worker and the key UI test binaries; this branch changes no product module.
No code change was made (no trivial fix was warranted).

## 4. New problems

- None blocking.
- Non-blocking: catalog snapshot freshness (crosses 14-day warning on 2026-12-21); multiple
  unconfigured-key surfaces if literal single-prompt is required; jsdom teardown stack noise.

## 5. Verdict

- **Beta head**: PASS (`fe85b3f0a0d9b42c086860bdc0135347b8d8bcb3`, matches `ls-remote`).
- **Merge**: N/A — report-only branch; nothing merged to `beta`/`main` in this lane.
- **Smoke**: **PASS** (build/typecheck/targeted UI tests rc=0; worker HTTP paths as above).
- **Overall**: **PASS** with the catalog-freshness warning.

OA-BETA-VERIFY7-DONE
