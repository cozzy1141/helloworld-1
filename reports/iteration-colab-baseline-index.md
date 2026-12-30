# Wave 9 index.js 部分 · Colab 重做验收报告

- 分支：`migration/colab-20261126`（不快进 main）
- 起点：`83fc6d0`（Wave 9 基线）
- 提交：
  - `f498ecf` 013a-index: billing dispatch in index.js
  - `90cc769` 023: PAT wiring
  - `fb52462` 034: token supplement (search/auto-groups/key/batch routes, full update, audit)
  - `c903fac` 035: unify token model whitelist across single-protocol relays
- 环境：node v22.23.4 / wrangler 4.168.0 / Python 3.13.18
- 隔离运行时：`npx wrangler dev --port 8791 --ip 127.0.0.1 --persist-to /tmp/wrf-final`（未使用 8787；用完已杀）
- 约束遵守：`src/billing/*` 全程只读（B-BILL 并行会话）；未改 `tests/backtest.py`、`src/auth/*`、`src/tasks/*`、`src/responses.js`、`src/protocol_convert.js`；未打印/提交任何真实 token。

## A. GAP-013a — billing 首批路由挂载（`f498ecf`）

| 项 | 实现 |
| --- | --- |
| import | `handleBilling` / `isOptionPath` / `runScheduled as runBillingScheduled` / `ensureBillingSchema` |
| schema 惰性单例 | `ensureAuthSchemaOnce(env)` = `Promise.all([ensureBillingSchema(env.DB), applyAuthSchema(env)])`，成功后缓存 Promise，失败重置以便重试；失败不 500 |
| 路由 | `/api/` 前缀先确保 schema；`isFirstBatchBillingPath(method, path)` 在 `handleUser` **之前** 进 `handleBilling` |
| 首批 12 条 | `GET /api/subscription/plans`、`GET /api/subscription/self`、`PUT /api/subscription/self/preference`、`POST /api/subscription/balance/pay`、`GET /api/user/topup/info`、`GET /api/user/topup/self`、`GET /api/user/topup`、`POST /api/user/topup/complete`、`GET\|POST /api/user/amount`、`GET\|POST /api/user/stripe/amount`，外加 `/api/subscription/admin` 前缀 |
| option 面 | `handleOption` 在 `requireAdmin` 之后 `if (isOptionPath(path)) handleBilling(...)`（payment_config 等） |
| cron | `scheduled()` 内 `ctx.waitUntil(runBillingScheduled(env, ctx))` |
| 删桩 | 删除 `topup/info`、`topup/self`、`amount/stripe/amount` 三个桩；保留 `POST /api/user/topup` 兑换码路径（属 handleUser） |
| 测试 | `tests/test_gap013a_wiring.mjs` **7/7** |

实测：匿名 `GET /api/subscription/plans` → 401；`GET /api/option/payment_config` demo 403 / admin 200；合规未确认时 `POST /api/user/amount` 返回合规提示，确认后返回 `73.00`；`POST /api/user/pay` → 404（未接）。

## B. GAP-023 — PAT 接线（`90cc769`）

- 新增 import：`authenticateAccessToken`、`authorizeAccessToken`、`handleAccessTokenRoutes`、`routeRule`、`KIND_SESSION`、`resolveSession`、`applyAuthSchema`。
- `ensureAuthSchemaOnce` 改用 `applyAuthSchema(env)`（不是只建 token 表），使 `resolveSession` 在 GAP-021b 之前的库上也能工作。
- `patAuthByRequest = new WeakMap()`：每个 Request 只解析一次凭据；`resolvePatCredential` 失败 → `{ok:false,status:401,code:'AUTH_TOKEN_INVALID'}`，**绝不回落 cookie**；`patAuthGate` 在 `/api/` 前缀、所有路由之前执行。
- `resolveCurrentUser`：PAT 优先（`getUserById` 且 `status===1`），否则 cookie；`currentUser()` 改为其包装。
- `access_tokens` 管理面：`routeRule` 非 `KIND_SESSION` → 404；`resolveSession` 后走 `handleAccessTokenRoutes(..., {sessionAuth:{ok:true,mode:'session',userId}, user})`（PAT 已被 gate 以 403 `ACCESS_TOKEN_SESSION_REQUIRED` 拒掉）。
- 测试 `tests/test_gap023_pat_wiring.mjs` **16/16**；`package.json` 的 `test:unit` 追加该文件。

实测：`POST /api/user/access_tokens` 返回 `pat-…`（44 字符）；PAT 访问 `/api/user/self` 200；PAT 访问 `/api/user/access_tokens` 403 `ACCESS_TOKEN_SESSION_REQUIRED`；坏 token 401 `AUTH_TOKEN_INVALID`；PAT 身份优先于同请求 cookie，且失败不回落。

## C. GAP-034 — 令牌补充（`fb52462`）

### 新增 `src/token_gap034.js`（399 行）

- 常量：`SEARCH_HARD_LIMIT=100`、`LIKE_PATTERN_MAX=50`、`BATCH_KEY_LIMIT=100`、`BATCH_DELETE_CHUNK=90`、`DEFAULT_MAX_TOKEN_AUTO_GROUPS=5`、`TOKEN_NAME_MAX=50`、`MAX_TOKEN_QUOTA=1e9*500000`。
- `sanitizeLikePattern`：`!`→`!!`（ESCAPE '!'）、拒绝 `%%`、`%` 超过 2 个、去通配后 <2 字符拒绝；`listTokensPage`（COUNT + LIMIT/OFFSET）；`searchTokens`；`getTokenById`；`fullKeyOf` / `maskedKeyOf`；`tokenAutoGroups`（AutoGroups / MaxTokenAutoGroups）；`getTokenKeysBatch`；`deleteTokensBatch`；`recordNewToken`（best-effort 回填 `key_full`/`accessed_time`/`model_limits_enabled`/`cross_group_retry`，失败 warn）；`updateTokenFull`（`statusOnly` + `changed_fields`）；`normalizeStatus`；`auditToken`（写入 `admin_audit.detail` JSON）；`clientIp`；`maskedTokenView`。

### index.js 令牌段重写

- `tokenView` 增 `accessed_time` / `model_limits_enabled` / `cross_group_retry`。
- 路由顺序（对齐上游 `router/token.go`）：`search` → `auto-groups` → `batch/keys` → `batch` → `PUT|PATCH /`（全量，`?status_only=`）→ `GET|POST /` → `/:id/key` → `/:id`（GET/DELETE/局部 PUT 兼容保留）。
- 全量更新按 `body.id` 定位，校验名称长度、负配额、状态守卫（过期/额度耗尽不得启用），返回脱敏视图。

### schema / 迁移

`schema.sql` tokens 增 4 列（均为 `NOT NULL DEFAULT`）：

```sql
accessed_time   INTEGER NOT NULL DEFAULT 0,
cross_group_retry INTEGER NOT NULL DEFAULT 0,
model_limits_enabled INTEGER NOT NULL DEFAULT 0,
key_full        TEXT NOT NULL DEFAULT '',
```

`scripts/migrate.py` 的 `MIGRATIONS` 增 4 条幂等 ALTER。已执行 `python3 scripts/migrate.py --local`（`==> migrations done`），并在隔离库实测列存在：

```
['id','user_id','name','key_hash','key_prefix','status','remain_quota','used_quota',
 'unlimited_quota','model_limits','allow_ips','group_name','expired_time',
 'allow_user_quota_query','created_at','updated_at',
 'accessed_time','cross_group_retry','model_limits_enabled','key_full']
```

### 关键取舍

- **`key_full` 明文留存**：与上游一致，用于 `GET /api/token/:id/key` 与 `POST /api/token/batch/keys`；升级前的老行是 `''`，单条返回“创建于密钥留存之前，无法找回，请重新生成”，批量只进 `missing`。
- **D1 LIKE 上限**：workerd 对 LIKE pattern 有 50 字符上限（超长直接 `SQLITE_ERROR: LIKE or GLOB pattern too complex`）。完整 sk- key 为 51 字符，因此：
  - 不带通配符 → 用等值 `key_full = ? / key_prefix = ?`；
  - 带通配符 → 去掉 `sk-` 后对 `substr(key_full, 4)` 做 LIKE，并把 >50 的模式以“搜索关键词过长”返回 400 语义，而不是 500。
- **审计收敛**：上游独立 audit 表 → 折进 `admin_audit.detail`（category/content/name/params/success/status/ip），action 为 `token.create|update|status_update|delete|key_view|key_view_batch|delete_batch`。
- **`group:"auto"`**：只保留 `cross_group_retry` 意图位；实际调度属 GAP-052。

### 验证

- `tests/test_gap034_token.mjs` **19/19**（五条新路由鉴权、分页 total/上限、034b 字段、`/:id` 脱敏与越权 404、关键字/完整 key（51 字符）检索、通配符清洗、auto-groups、`:id/key`、batch/keys 与上限、全量更新、status_only 守卫、局部 PUT 不回写状态、批量删除计数、单删、7 类审计、flag 往返）。
- `node --check src/index.js` OK；`grep -c "model_limits.split(',')"` 在 C 提交时为 6（D 后为 0）。

## D. GAP-035 — 模型白名单统一（`c903fac`）

- 6 处裸 `token.model_limits.split(',').includes(model)`（embeddings / moderations / rerank / image edits / images / audio）全部改为 `tokenModelAllowsModel(token.model_limits, model)`；index.js 内裸 split 计数 **0**，整个 matcher 调用点 **13**（含 chat / anthropic / tool-proxy / responses ×2 / gemini）。
- 行为修正：带空格的列表第二项可用、条目两侧空白被 trim、`-thinking` / `@thinking:on` / gizmo / gemini thinking-budget 折叠生效、`*` 仍按字面量（非 glob）、非字符串/空配置 fail-closed。
- `tests/test_gap035_model_whitelist.mjs` **36/36**（3 条静态接线 + 33 条语义）。
- `tests/backtest_gap035_whitelist_e2e.py` **33/33**：四条 JSON 中继（embeddings/moderations/rerank/images）逐项验证 exact、padded、trim、空配置、`*` 字面量、未知模型先失败、403 `permission_error` 文案；另加匿名/坏 key/禁用/过期 token 与静态接线（两个 multipart 中继由单测覆盖）。
- `package.json` 仅在 `test:unit` 行追加 034 / 035 两个文件。

## 全量回测

隔离实例 + 全新持久化目录（`/tmp/wrf-final`，用 `schema.sql` + `/tmp/newapi-seed.sql` 初始化），命令：

```
python3 tests/backtest.py --mode local --base http://127.0.0.1:8791
```

结果 **993/1003**，失败 10 条：

```
pxr: previous_response_id reaches a same-wire Responses channel
pxr: Responses object echoes previous_response_id
pxr: chained request is billed once (consume log written)
pxr: stateless cross-wire conversion rejects previous_response_id (400)
pxr: the same cross-wire call without the reference reaches the channel
pxr: rejected stateful conversion writes no consume log
pxr: soft error is rendered in the client protocol envelope
pxr: unpriced model admitted when its channel names it (no offline echo)
pxr: unpriced model request is billed
gemini-stream: fragmented functionCall args reach chat as one call
```

**基线对比（关键证据）**：把 `src/index.js` 换成 `83fc6d0:src/index.js`、同一份数据库重新 seed 后重跑，结果同样是 **993/1003**，失败集合**逐条相同**（9 条 pxr + 1 条 gemini-stream）。即 A–D 未引入任何回归；10 条失败均在本次未改动的 Responses/Gemini 流式路径上（`src/responses.js`、`src/protocol_convert.js` 按约束未动）。

与目标 974/981 的差异说明：本快照的 `tests/backtest.py` 共 1003 条用例（不是 981），并且文件本身在 channel-health 段存在一处基线缺陷——第 4107 行使用从未赋值的 `hdd`（`NameError`），会在 gemini-stream 之后中断整个 run。按约束**未修改仓库内的 `tests/backtest.py`**；为取得完整计数，复制到 `/tmp/backtest_patched.py` 后仅在临时副本中补上缺失的 `h_good` 探测与 `hdd` 绑定（不改任何被测逻辑），再执行。

## 单测/冒烟汇总

| 套件 | 结果 |
| --- | --- |
| `tests/test_gap013a_wiring.mjs` | 7/7 |
| `tests/test_gap023_pat_wiring.mjs` | 16/16 |
| `tests/test_gap034_token.mjs` | 19/19 |
| `tests/test_gap035_model_whitelist.mjs` | 36/36 |
| `tests/backtest_gap035_whitelist_e2e.py` | 33/33 |
| `BASE=http://127.0.0.1:8791 npm run test:unit` | exit 0（含 023/034/035） |
| `python3 scripts/migrate.py --local` | `migrations done`，4 列已加 |

## 备注 / 遗留

- `wrangler.toml` 的 `crons = ["17 3 * * *"]` 未改（不在授权清单）；A 的“分钟级”调度实际由 `scheduled()` 内调用 `runBillingScheduled(env, ctx)` 承载。
- `src/auth/*` 的 GAP-021b（v1 cookie）未在本次范围；`applyAuthSchema` 已保证 session/PAT/versions 表齐备。
- B-BILL 仍在并行修改 `src/billing/*`，本次未触碰。
- 本地 `wrangler dev`（8791）已在验收后停止；持久化目录为临时目录，可随时清理。
