# OA-BETA-VERIFY9 — one-agent beta verification (2026-12-20)

- **Task**: `fix/oa-beta-verify9-20261220` · marker `OA-BETA-VERIFY9-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify9-20261220` (report-only; target is remote `beta`, never `main`)
- **Isolated checkout**: `/work/oa-verify9-2103` (unique suffix; cloned via broker `insteadOf`)
- **Session tmp**: `/tmp/oa-verify9-2103/`
- **Host**: `62e348fb4cb0` (12-hex name is **not** used as sandbox proof; `/work` + broker remote verified directly)
- **Verified beta head**: `8379b126b567b0919a10c862a9cd917fd0698b3b` (`git ls-remote origin refs/heads/beta`; unchanged before/after verification)
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`

## 0. Gate0

**PASS.**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists, `/work/one-agent` present | PASS |
| Target repo | `/work/one-agent` is a git repo; isolated clone `/work/oa-verify9-2103` | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` / `git@github.com:` → `code.stickland.top` broker (plus cnb rewrites) | PASS |
| Credentials | broker capability; no credential printed in logs or this report | PASS |
| Disk | `df -h /work`: overlay 108G, **106G available** (≥20G) | PASS |
| hostname | `62e348fb4cb0`; not treated as proof by itself | N/A |

No blocked gate; no zero-write stop needed.

## 1. Findings (ranked)

### 1. [Medium, deploy gate] modelsdev refresh merged into beta without rebuilding the live bundle

`bash scripts/build-wave3-release.sh --check` fails on beta head `8379b126`:

```text
STALE committed bundle: public/index.html -> /assets/wave3-app-DqWKKpuX.js (sha256=4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56)
  source build entry: /assets/wave3-app-CzlKDv8H.js (sha256=49f1cb5f457d0d1723aac9eef7d09fc0251ef7c6c227f8161aa7927850d6b886)
  run 'bash scripts/build-wave3-release.sh' and commit the rebuilt bundle
(rc=1)
```

The committed entry still embeds the **old** snapshot; a source build embeds the refreshed one:

| String in bundle | committed `wave3-app-DqWKKpuX.js` | source build `wave3-app-CzlKDv8H.js` |
|---|---|---|
| `2026-12-07T16:43:46.174Z` (old `_meta.fetchedAt`) | 1 | 0 |
| `2026-12-20T12:14:11.532Z` (new `_meta.fetchedAt`) | 0 | 1 |
| `DeepSeek V4.1 Flash 1017` (old name) | 1 | 1 |
| `DeepSeek V4.1 Flash 1214` (new name) | 0 | 1 |

- **Cause**: merge `8379b12` brought `ca17724` (`src/providers/models.dev.json`, `src/providers/_meta.json`) but `public/index.html` / `public/assets/wave3-app-*.js` were not rebuilt. `src/providers/settings.ts` imports `models.dev.json`, so it is baked into the live bundle.
- **Impact**: `.github/workflows/deploy.yml` runs `--check` before deploy, so the beta deploy pipeline is red; if deployed anyway, the served app shows the old catalog (391 models / 2026-12-07) instead of 396 / 2026-12-20. `wrangler dev` on beta confirms the served entry is `DqWKKpuX`.
- **Suggestion (executor)**: on a lane that owns the rebuild, run `bash scripts/build-wave3-release.sh`, commit the new `public/index.html` + `public/assets/wave3-app-CzlKDv8H.js`, then rerun `--check` (expect rc=0). This verification lane is report-only and did not commit the rebuilt bundle.

### 2. [Info] Fresh local D1 has no schema

`/api/logs/health` is `503` with `d1_error: no such table: logs` until `wrangler d1 execute one-agent-logs --local --file schema.sql` is run (`rc=0`), after which it is `200` with `ok:true`. Local smoke setup, not a beta code defect.

No other new problem found.

## 2. Key paths re-verified

### 2.1 Vault entry absence — PASS

- `rg -n 'vault|VAULT_LOCKED' src`: no vault UI component or runtime branch (only legacy-error comments).
- Live entry `public/assets/wave3-app-DqWKKpuX.js`: `vault` keyword count = **0**.
- Real worker: `GET /vault` → `404 0` (`curl rc=0`); same for `/invite`, `/library`.
- Regression tests: `ok 560 金库相关模块文件已从源码删除`, `ok 561 src 源码不含金库 UI 文案或运行时 VAULT_LOCKED 分支`, `ok 562 live 入口存在、唯一且 bundle 不含金库残留`.

### 2.2 Model catalog source labeling — PASS (served snapshot is stale, see finding 1)

- `src/providers/_meta.json`: `sourceUrl=https://models.dev/api.json`, `fetchedAt=2026-12-20T12:14:11.532Z`, `providerCount=5`, `modelCount=396`, guard `[100,4000]`.
- `src/providers/catalog.ts`: `MODELS_DEV_SOURCE_URL`, `SNAPSHOT_FILE`, `STALE_AFTER_DAYS = 14`; panel lines are `快照日期: …` / `模型数: …` with a `⚠` warning after 14 days. Runtime reads the vendored snapshot; it never fetches models.dev.
- `public/assets/catalog-data-v3.js` header states it is generated from `models.dev` (separate capability catalog asset).
- Tests: `ok 565 vendored snapshot matches _meta and ships the registry providers`, `ok 570 catalog panel shows snapshot date and model count, warns after 14 days`.
- Because of finding 1, the **served** bundle still reports the 2026-12-07 / 391 snapshot even though source and `_meta.json` are refreshed.

### 2.3 Other key UI paths — PASS

- Delete confirm/undo: `ok 197 DOM: row delete asks first; cancel keeps the session; confirm deletes with feedback`.
- Unconfigured-key prompt: `ok 415 empty state is one line + the one thing actually missing`, `ok 441 disabled composer states the real blocker; 「去配置」 lands on the key field`.
- No secondary-description UI additions: `ok 418 OA-STRIP-EXPLAINERS: explainer copy is gone, placeholders carry the hint`, `ok 419 OA-STRIP-EXPLAINERS: secondary panels keep labels, not explainer sentences`. The post-verify7/8 beta delta is modelsdev data only (2 JSON files), no frontend copy change.

## 3. Build and smoke (exact commands + rc)

```console
$ npm ci --no-audit --no-fund
added 271 packages in 19s
(rc=0)

$ npm run typecheck:app
> tsc -p tsconfig.app.json
(rc=0)

$ bash scripts/build-wave3-release.sh --check
STALE committed bundle: public/index.html -> /assets/wave3-app-DqWKKpuX.js ...
  source build entry: /assets/wave3-app-CzlKDv8H.js ...
(rc=1)   # finding 1

$ npm run build:wave3 -- --outDir /tmp/oa-verify9-2103/build1
✓ built in 17.39s
(rc=0)   # entry /assets/wave3-app-CzlKDv8H.js
```

Full suite (`OUT=/tmp/oa-verify9-2103/full-build bash tests/run_oa_wave3_full_suite.sh`), summary verbatim:

```text
# tests 693
# pass 692
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 154013.817108
```

Targeted key-UI rerun on the compiled tests (vault, catalog, delete confirm, panel, UI residual, new entry, header brand):

```console
$ OA_REPO_ROOT=/tmp/oa-verify9-2103/full-build node --test \
    .../oneagent_vault_removal_regression_20261218.test.js .../providers_catalog.test.js \
    .../oa_delete_confirm_20261218.test.js .../oa_panel_simplify_20261214.test.js \
    .../oa_ui_residual_20261214.test.js .../oa_new_entry_20261215.test.js .../oa_header_brand_20261215.test.js
# tests 28
# pass 28
# fail 0
(rc=0)
```

Real worker smoke (`wrangler dev --local`, beta's committed `public/` assets):

```console
$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8791
[wrangler:info] Ready on http://127.0.0.1:8791

$ curl -sS -o /dev/null -w '%{http_code} %{size_download}\n' http://127.0.0.1:8791<path>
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
200 223 {"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,...}
```

`/` body verbatim head: `<!doctype html><html lang="zh-CN">…<title>one-agent</title>`; `/lab` head: `<title>one agent · 完整项目运行台 (WebContainer)</title>`.

## 4. New problems

- **1 new problem**: stale live bundle after modelsdev refresh (finding 1, deploy gate). Reported via `lane_notify` milestone `OA-BETA-VERIFY9-FINDING`.
- No blocking problem; no other new issue.

## 5. Verdict

- **Beta head**: PASS (`8379b126b567b0919a10c862a9cd917fd0698b3b`, matches `ls-remote`).
- **Runtime/UI smoke**: PASS (full suite 692 pass / 0 fail; worker key paths as above).
- **Bundle freshness**: **FAIL** (finding 1; `--check` rc=1).
- **Merge**: N/A — report-only branch; nothing merged to `beta`/`main` in this lane.

OA-BETA-VERIFY9-DONE
