# `GET /api/models/square_usage` 端点实施（square-usage-impl-20261201）

- **lane**：实施（只推分支，不合主头；不碰 `main`）
- **仓库**：`stickland1101/newapi`
- **分支**：`migration/square-usage-impl-20261201`
- **基线**：`migration/colab-20261126` 远端头 `a807c0ae22e474f18d6dbde7580e7e621dd8d42f`（开工 `git ls-remote` 实测，与派单一致）
- **远端先验**：开工 `ls-remote refs/heads/migration/square-usage-impl-20261201` **无输出**（分支不存在）→ 本 lane 从头实施，无二次写
- **前置阅读**：`reports/square-usage-audit-20261201.md`（1556，裁决「未实现」；该报告在 `migration/square-usage-audit-20261201 @ 5883106` 上，**不在主头树内**——已按 ref 精确 fetch 后读取，原文 §3.3 的最小契约作为本 lane 的验收基准）
- **结论一句话**：端点已实现（本地可算用量走本地 `quota_data`/`logs` 路径，**零外部 provider 调用**、**零 BLOCKED 子项**），新增 18 项三态测试全绿，双门禁按 1492 §5.3「增量 0」口径实测通过（`test:unit` 139 段两侧失败集合 diff 0；完整回测 1004 条 FAIL 名单 diff 0）

---

## 0. 执行纪律自证

| 纪律项 | 状态 | 证据 |
|---|---|---|
| 网关预检（ANTI-LOOP §1，第一条命令） | ✅ | `curl …/v1/models` → `401 0.296858`（未鉴权 401、<1 s，网关正常） |
| 每批前 `df -h` 自检 | ✅ | 开工 `overlay 108G 55G 53G 51%`；收尾 `56G used / 53G avail 52%`（≥5G 门槛） |
| 未 `git clone` 全量 / 未 `--filter=blob:none` | ✅ | 我方内容取自控制面既有工作树 `git fetch <ref>`；上游仅 `--depth 1 --filter=tree:0` + `sparse-checkout set --no-cone '/controller/*' '/service/*' '/model/*' '/setting/*' '/router/*'`，`/work/upstream-sq` 共 7.9M |
| 未在租约上调用 `sync-interface` | ✅ | 全程未调用 |
| 凭据不落盘 | ✅ | 本 lane **无需任何令牌**（我方远端为既有 `origin`，上游为公开仓库）；报告/提交内无 token、无 `http.extraHeader` |
| 不改无关代码 | ✅ | `git diff --stat a807c0ae`：`src/auth/access_token.js` +2、`src/model_admin_route.js` +14；新增 `src/model_square_usage.js` 129 行、`tests/test_square_usage.mjs` 247 行；回测运行覆盖的 `reports/backtest-local.{json,md}` 已 `git checkout --` 还原，不入提交 |
| 不改 `package.json:11` | ✅ | blob 前后同 sha：`a807c0ae:package.json` = `HEAD:package.json` = `91cca93b90307416ef184bbeee906df3393d8b78`（新测试入链由后续 chain lane 另派） |
| 不合主头 | ✅ | 仅推 `migration/square-usage-impl-20261201` |
| 门禁按「增量 0」判，不宣称 1004 全绿 | ✅ | 见 §4（绝对数如实记录为 880 PASS / 121 FAIL / 3 SKIP） |
| 阶段 checkpoint 防瞬断 | ✅ | 实施完成即推 checkpoint 提交（`4b133f9`，报告为 CHECKPOINT 版、无 marker），门禁跑完再提交终版 |

---

## 1. 上游原文对照（`QuantumNous/new-api@c27abf36268001ebfcf4f478ba0f7bae1c19de22`）

短 sha `c27abf3626` 无法直接 fetch，先用公开 API 解析全 sha 后按 sha 精确 fetch（结构化取样，非全仓）：

```bash
$ curl -s api.github.com/repos/QuantumNous/new-api/commits/c27abf3626 | jq -r .sha
c27abf36268001ebfcf4f478ba0f7bae1c19de22
$ git fetch --depth 1 --filter=tree:0 origin c27abf3626…  &&  sparse-checkout set --no-cone '/controller/*' '/service/*' '/model/*' '/setting/*' '/router/*'
```

逐条落地口径（原文位置即证据）：

| 维度 | 上游原文 | 本地实现 |
|---|---|---|
| 路由 | `router/api-router.go`：`modelsRoute.GET("/square_usage", controller.GetModelSquareUsage)`（组上 `middleware.AdminAuth()`） | `src/model_admin_route.js` `handleModels()` 认领 `rest === 'square_usage'`；admin 鉴权由 `handleModelAdmin` 统一前置（`currentUser` + `requireAdmin`） |
| 参数 | `days := c.DefaultQuery("days","7")`；非法 → `common.ApiErrorStatus(c, 400, err)` | `parseSquareUsageDays()`：缺省 → `7`；**字符串精确比对** `{"1","7","30"}`（`"07"`/`" 7"`/`""` 全部 400，与 gin `GetQuery` 空值语义一致） |
| 错误体 | `{success:false, message:"Invalid model square order setting"}`，HTTP 400 | `fail(SQUARE_USAGE_DAYS_ERROR, 400)` → 同上文字**逐字相同** |
| 用量口径 | `model/usedata_rankings.go`：`quota_data` 上 `SELECT model_name, sum(count) AS requests, sum(token_used) AS tokens … WHERE model_name <> '' GROUP BY model_name`，时间窗 `now-days … now` | `loadModelUsageTotals()`：同 SQL 形状，打在本方写时物化的 `quota_data`（`src/quota_data.js`）上；`type=2` 消费行语义由该表 `count/token_used` 承载 |
| 缓存 | `service/model_square_order.go`：进程内 `modelUsageCache[days]`，TTL `rankingCacheTTL`（5 min） | **未移植**（Worker 无长驻进程，见 §5.1） |
| 行集 | 全部 pricing 模型（`model.GetPricing()`），按 pricing 顺序，无用量者 `requests/tokens = 0` | `pricing.pricingList(cfg)` 全量 + `buildSquareUsageRows()` 保序 |
| 厂商 | `vendors[item.VendorID]` → `vendor.Name / vendor.Icon` | `vendor_meta.searchVendors(DB,{limit:-1})` 建 id→vendor 映射 |
| 响应体 | `modelSquareUsage{model_name, icon?, vendor_name?, vendor_icon?, requests, tokens}` + `common.ApiSuccess` → `{success:true, data:[…]}` | 同名同序键；`icon/vendor_name/vendor_icon` 按上游 `omitempty` **空则缺键**，`model_name` 恒在首位、`requests/tokens` 恒在末两位（测试断言 `Object.keys` 顺序） |
| access-token scope | `middleware/access_token_routes.go`：`"GET /api/models/square_usage": accessTokenScopeRule("log:read")` | `src/auth/access_token.js`：`scope('GET','/api/models/square_usage','log:read')` |
| 前端调用方 | `web/src/features/models/api.ts` + `model-square-order-dialog.tsx` | 本方 `public/` 对 `square` **0 命中**（审计 §1.3），故本 lane 不动前端：端点先按契约就位，前端对齐属另一 lane |

---

## 2. 开源方案复用评估（优先复用）

| 候选 | 判定 | 理由 |
|---|---|---|
| **上游 `c27abf3626` 实现本身** | ✅ **采用（主路径）** | 我方是上游的 CF 移植线，逐行对齐是唯一能保证契约（含 400 文字、`omitempty` 键集、行序）逐字一致的做法；改写反而制造后续 route-diff 噪音 |
| **本方既有 `src/quota_data.js` 聚合** | ✅ **采用（复用，未新写 SQL 层）** | 该模块已按上游 `model/usedata.go` 在写时物化 `count/token_used` 维度，`ensureQuotaDataSchema` 兼作建表；本端点只在其上追加一条 `GROUP BY model_name`，不引入第二份口径 |
| **本方 `src/model_pricing.js::pricingList` / `src/vendor_meta.js::searchVendors`** | ✅ **采用** | 「全部 pricing 模型」与「厂商 id→name/icon」在树内已有唯一真源，避免重复实现导致行集与 `/api/pricing`、`/api/models` 不一致 |
| LiteLLM `spend_logs` 聚合 / OpenCost 式用量归集 | ❌ **不采用** | 需要引入外部 spend 表与独立聚合器（新依赖 + 新口径 + 与 D1 现有 `quota_data` 双写），与「一个 Worker + D1」的迁移架构相悖；本端点所需聚合（每模型 request/token 求和）已在本地一表内可算 |
| 新建独立缓存层（D1 表 / KV 快照）承载 5 min 缓存 | ❌ **本轮不采用** | 上游缓存是**进程内**的 `map`（`service/model_square_order.go`），KV 化的语义差异（跨 colo 一致性、失效时机）需单独评估；单次 `GROUP BY` 在 D1 上成本可接受，按「先对齐契约、再优化热路径」分阶段，见 §5.1 |

---

## 3. 实现内容（分支内改动全量）

| 文件 | 改动 | 说明 |
|---|---|---|
| `src/model_square_usage.js` | **新增 129 行** | `parseSquareUsageDays` / `loadModelUsageTotals` / `buildSquareUsageRows` + 常量 `SQUARE_USAGE_ALLOWED_DAYS=['1','7','30']`、`SQUARE_USAGE_DAYS_ERROR` |
| `src/model_admin_route.js` | **+14 / −0** | `handleModels()` 在 `rest === 'missing'` 之后、`parseId` 之前认领 `square_usage`：非 GET → 404（只读端点）；非法 `days` → 400；否则 `loadModelPricing` → `pricingList` → `searchVendors` → `loadModelUsageTotals` → `ok(rows)` |
| `src/auth/access_token.js` | **+2 / −0** | `GET /api/models/square_usage → log:read`（对齐上游 scope 表） |
| `tests/test_square_usage.mjs` | **新增 247 行** | 18 项：参数解析 3 / 行构建 3 / 用量聚合 5 / 路由三态 6 / scope 1 |
| `reports/square-usage-impl-20261201.md` | 本报告 | — |

实现要点：

- **三态齐全**：`200` 正常体（`{success,data:[{model_name,…,requests,tokens}]}`）、边界（`days` 缺省=7、`1/7/30` 窗口收窄、空窗口、无用量模型补 0、全部 pricing 模型齐备）、错误体（`400` 逐字文案 + `404` 非 GET + `401` 未鉴权 + 不误吞 `/api/models/square_usage_extra` 与数字 id 分支）。
- **不伪造数据**：无用量即 `0/0`（上游语义），空窗口返回**全部** pricing 模型零行，而不是编造或省略。

---

## 4. 门禁（1492 §5.3「增量 0」口径，双侧实测）

### 4.1 新测试单跑

```
$ node tests/test_square_usage.mjs
18 passed, 0 failed          (exit 0)
```

### 4.2 门禁 2a：`npm run test:unit` 失败集合 diff

`test:unit` 是一条 `A && B && …` 长链，**首个需要活 Worker 的用例**（`tests/test_gap023_pat_wiring.mjs`）在无 8787 服务时崩溃即链停。故采用**逐段独立执行**（139 段，段内 `rc` + `NOT OK` 文本全量比对），两侧同一配方：

| 树 | 段数 | 非零段 | 失败集合 diff |
|---|---|---|---|
| 基线 `a807c0ae`（`/work/sqbase`） | 139 | 8 | — |
| 本分支（`/work/sqimpl3`） | 139 | 8 | **0（段名、rc、失败文本全同）** |

两侧同为这 8 段非零，原因均为**环境**（非代码）：

| 段 | rc | 实测原因 |
|---|---|---|
| `tests/test_gap023_pat_wiring.mjs` | 1 | `TypeError: fetch failed`（需活 Worker） |
| `tests/test_gap034_token.mjs` | 1 | `TypeError: fetch failed` |
| `tests/test_gap013a_wiring.mjs` | 1 | `TypeError: fetch failed` |
| `tests/test_gap030_user_fields.mjs` | 1 | `tests/auth_fake_db.mjs needs sql.js in external/tools`（依赖未装） |
| `tests/test_gap038_option.mjs` | 1 | `TypeError: fetch failed` |
| `tests/test_subscription_payment.mjs` | 2 | `FATAL :: TypeError: fetch failed` |
| `tests/test_gap032_route_matrix_e2e.mjs $GAP_E2E_BASE` | 1 | 段参数 `$GAP_E2E_BASE` 未设 → `TypeError: fetch failed` |
| `tests/test_gap033_topup_matrix_e2e.mjs $GAP_E2E_BASE` | 1 | 同上 |

另按原链整体跑一次（无 Worker）作交叉印证：两侧日志各 **1287 行**、` ok  - ` 各 **961** 条，均在 `tests/test_gap023_pat_wiring.mjs` 处以 `ECONNREFUSED 127.0.0.1:8787` 崩停，**崩停点相同**（与 1515/merge-nq04/nq05 记录的同点同因一致）。

### 4.3 门禁 3：完整回测 FAIL 名单 diff（1004 条）

用 `wrangler dev --local` + `wrangler d1 execute … --file=schema.sql` 分别起**两棵树的活 Worker**（基线 8788、本分支 8787，同一 wrangler 版本），各跑一次全量：

```
基线   : ==> 880/1004 passed（3 skipped）   PASS 880 / FAIL 121 / SKIP 3
本分支 : ==> 880/1004 passed（3 skipped）   PASS 880 / FAIL 121 / SKIP 3

$ diff <(基线 FAIL 名单) <(本分支 FAIL 名单)   → 0 行
$ diff <(基线 SKIP 名单) <(本分支 SKIP 名单)   → 0 行
```

- **FAIL 名单 diff = 0 行**（121 条逐条同名同序），SKIP 名单亦 diff 0 行。
- 121 条为**环境类既有失败**（与 merge-nq04 §126 / merge-nq05 §263 记录的分布一致：provider 出网被拒、`port 8799 is not allowed` 类、支付/`GITHUB_CLIENT_SECRET` 等密钥未设）。
- 如实声明：**本环境未复现 `1004/1004`**，故按「增量 0」判绿，**不宣称全绿**；绝对数以两侧实测（各 880/121/3）为准。

### 4.4 其余

- `package.json` 未改：`a807c0ae:package.json` 与 `HEAD:package.json` blob 同 sha `91cca93b…`。
- collection 占位：`tests/api-collection/collection.json` 在基线树**不存在**（审计 §1.4 已证四树皆无），无可更新对象 → 本分支**不新增该文件**（是否建 collection 属 collection lane；若建，审计 §4.3 的 BLOCKED 占位需按本实现翻为 `expect.status=200`，见 §5.3）。

---

## 5. 与上游的偏离、未做项与风险

### 5.1 未移植：上游 5 min 进程内缓存

上游 `GetModelUsageTotals` 在 `service/model_square_order.go` 里用包级 `map[int]cacheItem` + `rankingCacheTTL` 缓存 `days → totals`。Worker 无长驻进程，直接照搬无意义；本实现**每请求一次 `GROUP BY`**。影响与后续：
- 影响面：只影响本端点自身延迟/查询次数（D1 单表聚合、`idx_quota_data_hour`/`idx_quota_data_model` 已有）。
- 后续选项：接 `src/hotpath_cache.js`（既有 KV 快路径）或 cron 预聚合副本（`quota_data_hourly`）——**需单独评估跨 colo 一致性**，本 lane 不擅自引入，避免与 NQ 线热路径改造撞车。

### 5.2 有意偏离：`quota_data` 空窗回退 `logs`

上游 `GetModelUsageTotals` 在 `common.DataExportEnabled == false` 时直接返回 `nil`（→ 全行 0）。本方 `quota_data` 是**上线后**才写时物化的，窗口可能早于其存在（尤其 `days=30`）；若照搬「空即 0」会把真实用量报成 0。故：`quota_data` 在本窗口**无行**（或表不可用）时，回退到同义的 `logs`（`type=2`）聚合一次；两者都有行时**只取 `quota_data`**（不叠加、不双计）。测试覆盖三例：无 `quota_data` 行时回退、两表都有行时 `quota_data` 胜出、非消费行不计入。

### 5.3 未做项（均不属本 lane 范围）

1. **前端排序弹窗**：`public/` 未接（本方前端 0 命中 `square`）；端点先按契约就位。
2. **`model_square_setting.sort_days/sort_mode/sort_metric` 选项组**：上游 `setting/operation_setting/model_square_setting.go` 还带设置项与 `ValidateModelSquareOption`。本端点的 `days` 允许集按上游**硬编码同集**实现（未读 options 表）；若后续要「允许集可配置」，需连同设置项一并迁移（属另一 lane，避免本 lane 扩散改动面）。
3. **`service/model_square_order.go::BuildModelSquareOrder`（广场排序）**：与本端点同 commit 引入，但**不是本端点依赖**；未实现。
4. **新测试入链**：`package.json:11` 按派单**未改**，`tests/test_square_usage.mjs` 需由后续 chain lane 挂链。

### 5.4 BLOCKED 子项

**无。** 本端点全部数据在本地 D1 内可算（`quota_data`/`logs` + `pricingList` + `vendors`），**不调用任何外部 provider、不读 `UPSTREAM_API_KEY`**，故无「缺 key → BLOCKED」子项；也未为跑通编造任何用量数字（无数据即 `0/0`）。

---

## 6. 复现命令

```bash
# 1) 隔离工作树（不动他人工作区：/work/newapi 有其它 lane 的未跟踪文件）
git -C /work/newapi worktree add -q /work/sqimpl3 migration/square-usage-impl-20261201
git -C /work/newapi worktree add -q /work/sqbase a807c0ae

# 2) 新测试（三态）
cd /work/sqimpl3 && node tests/test_square_usage.mjs        # 18 passed, 0 failed

# 3) 门禁 2a：逐段跑 test:unit 并比对失败集合（两侧）
python3 /tmp/run_unit_segments.py /work/sqbase
python3 /tmp/run_unit_segments.py /work/sqimpl3

# 4) 门禁 3：活 Worker 上的 1004 条回测（两侧各起一个端口）
cd /work/sqimpl3 && ln -sfn /work/newapi/node_modules node_modules
/work/newapi/node_modules/.bin/wrangler d1 execute newapi-db --local --file=schema.sql
/work/newapi/node_modules/.bin/wrangler dev --port 8787 --local &
python3 tests/backtest.py --mode local --base http://127.0.0.1:8787 | tail -1
#   基线同理，端口 8788；比对 "  FAIL " / "  SKIP " 名单
```

合规自查：
```
$ git -C /work/upstream-sq config --get remote.origin.partialclonefilter   → tree:0（非 blob:none）
$ du -sh /work/upstream-sq                                                → 7.9M
$ git rev-parse a807c0ae:package.json  ==  HEAD:package.json              → 91cca93b…（未改）
$ git diff --stat a807c0ae -- src tests reports | grep -v backtest-local  → 仅本端点 3 源文件 + 1 新测试 + 本报告
```

NEWAPI-SQUARE-USAGE-IMPL-DONE
