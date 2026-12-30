# Iteration 008 — AdvancedCustom 模板渠道 + 插件管理 API（第一批）

Branch: `migration/colab-20261126`. Upstream reference: `QuantumNous/new-api`
`185e1e51a0110b09098f466cebbdf4633cea2855`
(`relay/channel/advancedcustom/adaptor.go`, `service/rerank.go`,
`setting/channel_setting.go`, `controller/task_plugin.go`,
`controller/plugin-router.go`, `router/api-router.go`).

This session replaces a run killed by an infrastructure incident (conv 886).
No code from that run was assumed to be on disk: `src/channels/advancedcustom.js`
and `src/plugin_registry_gap008.js` were re-derived from the current tree and
the pinned upstream source. Nothing from sibling sessions (GAP-004 part 2 /
conv 911, GAP-001/002/003/005/007 front-end work) was touched.

## 1. Product decision (made before implementation)

**Chosen: (b) declarative JSONPath templates**, implementing a bounded subset
of the jsonpath-plus syntax family ourselves. **Rejected: (a)
quickjs-emscripten.**

Why (b):

* Upstream's AdvancedCustom routes delegate request/response rewriting to Goja
  JavaScript (`service.ConvertRequestByID`) and its plugin manager stores Goja
  source bundles in `task_plugins`. Workers have no Goja; `new Function` and
  `eval` are forbidden by the isolates' CSP.
* A declarative JSONPath expression plus `$source`/`$each` array directive
  covers the behaviours actually used by the upstream adaptor and rerank path;
  its CPU cost is linear in the template and payload size, and our reader has
  hard budgets (512-char paths, 4,096 template nodes, 20,000 traversed nodes,
  1,024 mapped items, 32-level recursion).
* jsonpath-plus was not added as a dependency: a full implementation includes
  script/filter expressions (`@length`, `?()`), which are Turing-complete and
  precisely the part we must not run in a shared isolate. The bundled subset
  accepts `$.a.b`, `$['a']`, `$.a[0]`, `$.a[*]`, `$..name`, `{{ $.path }}` and
  `{model}` / `{api_key}` placeholders, and rejects anything else with a 400.
* quickjs-emscripten would load a WASM interpreter into every isolate, add a
  substantial bundle, and make request latency depend on untrusted plugin
  scripts with only a coarse instruction-count budget. That is a poor fit for
  Workers' per-request CPU limits, so it was rejected even as a compatibility
  layer. No WASM/JS evaluator is loaded at all.

Documented behaviour gaps versus upstream (deliberate, not accidental):

1. Arbitrary JavaScript plugin bodies (`function convert(...) { ... }`) cannot
   run; `parsePluginSource()` rejects them with a clear error instead of
   silently ignoring them.
2. JSONPath filters, script expressions, arithmetic and computed members are
   unsupported; the template evaluator fails closed.
3. Route `models` follow upstream exactly (literal or explicit `re:` regex);
   there is no implicit glob matching. One local extension exists: `*` is
   honoured in `incoming_path` only.
4. Streaming response conversion remains the generic OpenAI/Cohere SSE path;
   per-route SSE JS hooks are out of scope.
5. Plugin upload, icons, version management, marketplace/sources and
   `request_plugin` instance writes return `501 deferred`; only the first
   batch of management endpoints is live.
6. `rerank` template mapping is exposed at the adapter/registry boundary and
   covered by unit tests; the generic `/v1/rerank` relay path still uses its
   existing protocol pipeline and does not yet select a type-58 channel.

## 2. Upstream → Workers mapping

| Upstream | This build |
|---|---|
| `advanced_custom.advanced_routes[]` | `advancedCustomConfig()` from `settings`/`setting`/`other` (+ activated plugin routes) |
| `matchAdvancedCustomRoute(path, model)` | `matchAdvancedCustomRoute()` / `matchAdvancedCustomRouteModelRule()` |
| `{model}` path/value placeholders, Gemini stream alias | `matchAdvancedCustomIncomingPath()` / `renderString()` |
| Goja `ConvertRequest` / `ConvertResponse` | `mapAdvancedCustomRequest()` / `mapAdvancedCustomResponse()` with declarative templates |
| `auth.type` header/query/none | `advancedCustomAuthHeaders()` / `applyQueryAuth()` |
| `service/doRerank` response rewrite | `rerank_template` branch in `mapAdvancedCustomResponse()` (uses `estimateTextTokens` for fallback usage) |
| `GetAdaptor(apiType)` | opt-in `channel_registry_gap008.js`; channel 58 resolves only after `registerAdvancedCustomAdapter()` |
| `task_plugins` table + jsplugin runtime | `plugin_registry_gap008.js`: declarative D1 bundles, no script execution |
| Root-only `/api/plugin/task/*` | root-only handler in `src/index.js`, dispatched before generic `/api/user/` and `/api/task` |
| PAT route table | every plugin-management shape is `session` in `src/auth/access_token.js`; the old `plugin:read` snapshot entry was removed |

## 3. Files changed

* `src/channels/advancedcustom.js` (new) — config/route resolution, bounded
  JSONPath evaluator, request/response/rerank templates, auth, `prepareRequest`
  and the GAP-007-style adapter object.
* `src/channel_registry_gap008.js` (new) — opt-in registry, relay/select
  resolvers that delegate to the unchanged base/GAP-005 paths, and
  `bindAdvancedCustomChannel()` which binds channel settings + cached plugin
  routes once per attempt.
* `src/plugin_registry_gap008.js` (new) — D1 schema, factory layer (reusing
  `google_veo`, `openai_image`, `openai_video`), list/get/activate/status/
  dry-run/options/runtime-status and the route snapshot cache.
* `src/index.js` — register once at load; refresh plugin routes per `/v1/*`
  request (non-blocking); plugin API dispatch + root-only handler; defer
  surfaces return 501; type-58 relay binding.
* `src/auth/access_token.js` — plugin management is session-only for PATs.
* `tests/test_gap008_advancedcustom.mjs` (new) — 28 tests (template/route/
  request/response/rerank, opt-in registry, D1 plugin lifecycle, HTTP routes,
  PAT policy, wiring).
* `package.json` — append the new suite to `test:unit`.

Deliberately untouched: `src/channel_adapter.js`, `src/channel_types.js`,
`src/channel_registry_gap005.js`, `src/channels/native_adapters.js`,
`src/channel_setting.js`, `schema.sql`, `scripts/migrate.py`, `scripts/seed.py`,
and every sibling-session file. The plugin table is created lazily by
`ensurePluginSchema()` so a fresh D1 needs no migration edit.

## 4. API surface

| Method | Path | Behaviour |
|---|---|---|
| GET | `/api/plugin/task` | list factory + D1 plugin views |
| GET | `/api/plugin/task/runtime/status` | registered/disabled/errors snapshot |
| GET | `/api/plugin/task/:key` | single plugin view |
| POST | `/api/plugin/task/:key/activate` | validate bundle, activate one version |
| POST | `/api/plugin/task/:key/status` | enable/disable (factory override row) |
| POST | `/api/plugin/task/:key/dryrun` | apply one template to `args[0]`, no network |
| GET | `/api/task_plugin_options` | options list for the dashboard |
| GET | `/api/request_plugin/instances` | read-only preview (writes deferred) |
| POST | `/api/request_plugin/dry_run` | same dry-run, key from body |
| any | icon/versions/upload/marketplace/sources | `501 deferred` |

All shapes are root-only (`role === 100`). A PAT is rejected by the session
rule even if it carries a hypothetical `plugin:read` scope; that scope is a
vacant resource upstream too.

## 5. Unit verification

```
node tests/test_gap008_advancedcustom.mjs      → 28 passed, 0 failed
node tests/test_channel_types.mjs              → 12 passed, 0 failed
node tests/test_channel_adapter.mjs            → 15 passed, 0 failed
node tests/test_gap005_registry.mjs            → 15 passed, 0 failed
node tests/test_native_channel_adapters.mjs    → 18 passed, 1 known Bedrock oracle baseline failure
npx esbuild src/index.js --bundle --format=esm --platform=browser --target=es2022
                                                → build ok (no cycle / no WASM import)
```

## 6. Isolated backtest

To exclude parallel-worktree pollution, the backtest ran from a detached
worktree of checkpoint `b25aa5b9c32e5ef1f7722c2375c10ab805222891`
(`/tmp/gap008-wt`), not from the shared checkout. The shared `public/` deletions
and other sessions' uncommitted files were never part of the run.

* Fresh local D1 for each run: `wrangler d1 execute newapi-db --local
  --persist-to /tmp/gap008-wrf-state(-2) --file schema.sql -y`, then a freshly
  generated `seed.py::build_sql(reset=True)` script (admin password
  `AdminPass123!`) applied to the same persist directory.
* Local-only gitignored `.dev.vars` with fake GitHub/email secrets and
  `JWT_SECRET=dev-only-insecure-secret-change-me`; no real credential was read,
  printed or committed (the global credential helper points at
  `/work/gitcred-stage/.git-credentials`).
* Isolated `wrangler dev --local --persist-to … --port 8938`, then a second
  quiet-window run on unique port `8939`. Ports used by other sessions
  (8787/8837/8841/8881/8947) were left alone.
* `BASE=http://127.0.0.1:8938 npm run test:unit` → exit 0, every suite green,
  including the 28 new GAP-008 tests and the existing GAP-004 part 2 poll suite.
* `python3 tests/backtest.py --mode local --no-reseed
  --base http://127.0.0.1:8938` → **993/1003 passed**, 10 failed, 0 skipped.
  Re-run against the second fresh D1 on `:8939` → identical **993/1003**.
* The ten failures in both runs are exactly the pre-existing baseline:
  **9 × `pxr`** (`previous_response_id` / unpriced-model cases) and
  **1 × `gemini-stream`** (fragmented `functionCall` arguments). Zero new
  regressions. Reports were written by the harness to
  `/tmp/gap008-wt/reports/backtest-local.{json,md}`.
* The temporary worktree, wrangler processes and D1 state directories were
  removed afterwards; no sibling session's port or file was touched.

## 7. Code checkpoint / push verification

* Checkpoint `b25aa5b9c32e5ef1f7722c2375c10ab805222891` (code + tests +
  initial report) and final report commit
  `06baca811c416458607e1ad2731d415051579d31` were pushed non-force after
  `git pull --rebase --autostash` (remote was still `fafadc7` at push time).
  Two sibling-session WebSocket fixes already present locally were carried
  along in the same fast-forward; none of their files were edited by this gap.
* `git ls-remote origin refs/heads/migration/colab-20261126` returned
  `06baca811c416458607e1ad2731d415051579d31`, equal to local `HEAD`.
* Only this gap's eight files were staged. Deletions of `public/*`,
  `MIGRATION_PROGRESS.md`, sibling backtest reports and all other uncommitted
  work in the shared checkout were left untouched.

GAP-008-PART1-DONE
