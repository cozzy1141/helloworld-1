# GAP-035 · 令牌模型白名单判定统一

- 日期：2026-11-25
- 工作区：/work/newapi（执行端）；控制面 /home/collin/newapi
- 对标上游：QuantumNous/new-api `185e1e5`（执行端 /tmp/upstream-new-api）
- 范围：**只做 GAP-035**（令牌 `model_limits` 判定统一）。未 commit。
- 结论：6 处直写 `token.model_limits.split(',')` 全部改为复用 `src/model_limit.js::tokenModelAllowsModel`；
  全量本地回测 **974/981**，与基线逐条一致，7 条失败全部为已知项，**零新增回归**。

---

## 1. 上游对照（先读源码再动手）

上游只有一个判定点：`middleware/distributor.go` 的 distributor 中间件对所有 relay 路由统一执行。

| 对比维度 | 上游 QuantumNous/new-api (185e1e5) | 本地（改前） | 差距 |
| --- | --- | --- | --- |
| 判定位置 | **单一中间件**：`middleware/distributor.go:70` `if !TokenModelLimitAllows(tokenModelLimit, modelRequest.Model) { 403 }`，`/v1/embeddings`、`/v1/moderations`、`/v1/rerank`、`/v1/images/*`、`/v1/audio/*`、chat、messages、gemini 全部走同一分支（`relay/responses_websocket.go:1079` 也复用同一函数） | 13 处 per-handler 各判一次；其中 7 处已用 `tokenModelAllowsModel`，**6 处仍是裸 `split(',')`** | 同一语义有两份实现，判定能力不一致 |
| 判定函数 | `middleware/distributor.go:588` `TokenModelLimitAllows(limit map[string]bool, model string)`：`limit[model]` → `limit[FormatMatchingModelName(model)]` → `limit[RoutingMatchModelName(model)]` | `src/model_limit.js::tokenModelAllowsModel` 已是该函数 + `BaseModelName`（`ParseModelModifiers` / `ParseLegacyModelSuffix`）的移植；裸 `split` 路径只有第一档（字面量相等），且不 trim | 通配（`gemini-2.5-flash-thinking-*`、`gpt-4o-gizmo-*`）与 `@thinking:on` / `-thinking` 别名在 6 条路径上不生效 |
| 空白处理 | `model/token.go:343` `GetModelLimits()` = `strings.Split(token.ModelLimits, ",")`，**不 trim**；`GetModelLimitsMap()` 直接以原始片段为 map key | 同上游不 trim | 见 §3「与上游的一处有意分歧」 |
| 未配置 | `ModelLimitsEnabled` 关闭 → 直接放行 | `limits` 为 `''`/null/undefined → 放行 | 一致 |
| 配置非空但解析为空 | `ModelLimitsEnabled` 开且 map 为空 → `MsgDistributorTokenNoModelAccess` 403 | 裸 `split` 同样 403（`''.split(',')` 不含模型）；`tokenModelAllowsModel` 显式 fail-closed | 一致，改后仍 fail-closed |
| 403 语义 | `MsgDistributorTokenModelForbidden`（模型名回显） | `'model not allowed for this token'` + `permission_error`（各路径沿用本地既有外壳：`embErr`/`modErr`/`rrErr`/`imgErr`/`audioErr`） | 保持本地既有错误体不变（改错误体会打断既有客户端断言，非本任务范围） |

一句话差距：**上游是「一个中间件、一个函数」，本地是「13 个调用点、2 套实现」**，而 6 处裸 `split` 恰好在 embeddings / moderations / rerank / images(generations+edits) / audio 上，
导致 `"gpt-4o, claude-3"` 这种带空格的写法在这些路径被 403，而同一条令牌在 chat/messages/gemini 上却能通过——
与 usage API（`src/usage.js` 一直用 `parseModelLimits` trim）也自相矛盾。

---

## 2. 可复用开源方案：搜索与取舍

| 候选 | 采用？ | 理由 |
| --- | --- | --- |
| **本地既有 `src/model_limit.js::tokenModelAllowsModel`**（前序迭代已移植上游 `TokenModelLimitAllows` + `BaseModelName`，含 36 项单测） | **采用** | 语义已与上游对齐（字面量 map 查表 + `FormatMatchingModelName` + `RoutingMatchModelName`），纯函数、无 I/O、Worker 安全；本任务只需把 6 个调用点接上，**零新增代码路径**，也避免再造第三套判定 |
| 上游 Go 源码直接照抄成新函数 | 不采用 | 会与既有 `model_limit.js` 重复，两份实现必然再次漂移——这正是 GAP-035 的病根 |
| `minimatch` / `picomatch`（glob 匹配） | 不采用 | 上游是 **map 字面量查表，`*` 不是通配**（`gpt-*` 不会匹配 `gpt-4o`）；引入 glob 会把白名单**放大**成权限漏洞，且给 Worker bundle 增依赖。本地单测已固化「wildcard entries are literal」 |
| `micromatch` / `matcher` | 不采用 | 同上 |
| 用 `zod` / `ajv` 校验 `model_limits` 字符串 | 不采用 | 只解决格式校验，不解决「判定一致性」；且 `parseModelLimits` 已覆盖切分+trim+去重（6 行代码） |
| 把判定下移到路由中间件（照搬上游位置） | 本任务不采用（记为后续候选） | 本地 13 个 relay 是独立 handler，每处都要在「解析请求体之后、选渠道之前」判定；把校验前移到中间件需要读两遍 body（`UnmarshalBodyReusable` 的等价物），属跨端点重构，风险面远大于本任务。**改后效果等价**：13 处调用同一函数、同一分支语义 |
| 每处保留裸 `split` 但补 `.map(s => s.trim())` | 不采用 | 只补了空白，仍缺通配/别名归一，仍是第二套实现；且忘改一处就又漂移 |

结论：**复用已有判定函数，不新增依赖、不新增匹配语义**。

---

## 3. 与上游的一处有意分歧（trim）

上游 `GetModelLimits()` 不 trim，因此上游对 `"gpt-4o, claude-3"` 的第二项同样会 403。本地 `tokenModelAllowsModel` **会 trim**，
这是前序迭代（`src/model_limit.js` 头部注释已留档）的有意修复：本地 usage/仪表盘 API 一直 trim（`parseModelLimits`），
若不 trim 则「查询说允许、执行说 403」自相矛盾；GAP-035 的验收标准（`"gpt-4o, claude-3"` 在所有路径被接受）也明确要求此行为。

该分歧的安全性已用单测锁死（§5 第 3 组）：
- trim 只影响「空白填充的条目」，不会把未列出的模型放大进来；
- `*` 仍是字面量（`gpt-*` 不匹配 `gpt-4o`）；
- 非空但解析为空的配置（`" , "`）在全部路径仍 fail-closed。

---

## 4. 改动文件清单

| 文件 | 类型 | 改动 |
| --- | --- | --- |
| `src/index.js` | 改（**仅 6 行**） | 6 处 `if (token.model_limits && !token.model_limits.split(',').includes(model)) {` → `if (!tokenModelAllowsModel(token.model_limits, model)) {`（import 早已存在，无新增 import） |
| `tests/test_gap035_model_whitelist.mjs` | 新增 | 单测：接线扫描 + 带空格/不带空格验收矩阵 + 与旧实现差分 |
| `tests/backtest_gap035_whitelist_e2e.py` | 新增 | 活体 e2e（打 8787）：6 条已统一路径的准入/拒绝 + usage 一致性 + fail-closed |
| `reports/iteration-035-model-whitelist.md` | 新增 | 本报告 |

`src/model_limit.js` **未改**（既有实现已满足统一判定所需语义，无需补逻辑）。
未触碰 `tests/backtest.py`、`src/billing/*`、`src/auth/*`、`src/tasks/*`、`src/responses.js`、`src/protocol_convert.js`、`package.json`。

6 个改动点（改后行号；文件在并行会话作用下持续增长，以 `grep -n "tokenModelAllowsModel(token.model_limits, model)" src/index.js` 复核）：

| handler | 路径 | 改后行号 |
| --- | --- | --- |
| `handleEmbeddings` | `/v1/embeddings` | 5155 |
| `handleModerations` | `/v1/moderations` | 5383 |
| `handleRerank` | `/v1/rerank` | 5569 |
| `handleImageEdits` | `/v1/images/edits` | 5766 |
| `handleImages` | `/v1/images/generations` | 5922 |
| `handleAudio` | `/v1/audio/{speech,transcriptions,translations}` | 6202 |

复核结果：`grep -c "model_limits.split" src/index.js` → **0**；index.js 中 13 个 `token.model_limits` 判定门**全部**是
`tokenModelAllowsModel(token.model_limits, model)`（其中 `handleResponses` 有一处 `!modelPriced && !tokenModelAllows…` 的合取，语义未变）；
`node --check src/index.js` 通过。

**并行约束执行情况**：改动用 6 个精准小编辑，未整文件重写；改前以 `grep -n "model_limits.split"` 定位 6 处，
每处 `oldText` 都带上下文锚点（`embErr`/`modErr`/`rrErr`/`imgErr`+`normalizeImageRequest(fields|body)`/`audioErr`），
未触碰 GAP-023 的 auth 中间件段与 GAP-034 的令牌路由段；改动被后者插入新代码后行号位移，内容仍在（复核见上）。

---

## 5. 测试

### 5.1 新增单测 `tests/test_gap035_model_whitelist.mjs` → **36 passed, 0 failed**

三层：

1. **接线（静态扫描）**
   - `src/**/*.js` 中除注释外已无 `model_limits.split`（防止回归回潮）；
   - index.js 中每个 `if (…token.model_limits…)` 门都必须是共享判定（≥13 个，实测 13 个全绿）；
   - 6 个目标 handler 的函数体内必须出现共享判定且不得出现 `model_limits.split`；
   - index.js 必须从 `./model_limit.js` import 该函数。
   - 注：`body.model_limits` 的**写路径校验**（`handleToken` 的输入校验）被显式排除——它不是 relay 判定门。
2. **验收矩阵（带空格 / 不带空格）** — 6 条已统一路径 + chat/messages/gemini 三条对照路径，共 9 条：
   - `"a, b"`（带空格）：**两个**模型均放行（并断言旧实现确实会 403 掉第二个，形成回归证据）；
   - `"a,b"`（不带空格）：行为完全相同（向后兼容）；
   - `" a ,\tb  ,  "`（任意空白/制表符）：`parseModelLimits` 归一为 `['a','b']`，两个均放行，`b-2024` 这类近似名仍拒绝；
   - 字面验收串 `'gpt-4o, claude-3'` 同时放行 `gpt-4o` 与 `claude-3`，拒绝 `claude-3-5-sonnet`。
3. **安全性 / 差分** — 以**退役实现**（`limits && !limits.split(',').includes(model)`）为基准跑 23 组配置 × 16 个模型：
   - `old 允许 ⇒ new 允许`（**只会放宽，绝不新增 403**，这是「无新增回归」的形式化保证）；
   - 反向差分逐条校验：每一条「变宽」都必须来自空白填充或已文档化的别名/通配归一，不存在「未列出模型被放大」；
   - `" , "` / `","` / `", ,,"` 仍 fail-closed；空配置令牌仍全放行。

### 5.2 新增活体 e2e `tests/backtest_gap035_whitelist_e2e.py` → **33 passed, 0 failed**（打共享 8787）

管理员建 4 条令牌（结束后 `DELETE /api/token/{id}` 清理），对 6 条路径逐一验证：

| 路径 | 准入（padded 条目，旧实现 403） | 拒绝（已定价但未列入） |
| --- | --- | --- |
| `/v1/embeddings` | `text-embedding-3-small` → 200 | `text-embedding-ada-002` → 403 permission_error |
| `/v1/moderations` | `text-moderation-stable` → 200 | `text-moderation-latest` → 403 |
| `/v1/rerank` | `jina-reranker-m0` → 200 | `gte-rerank-v2` → 403 |
| `/v1/images/generations` | `dall-e-3` → 200（离线回显） | `gpt-4o` → 403 |
| `/v1/images/edits` | `dall-e-3` → 503（无上游渠道，**已通过白名单门**） | `gpt-4o` → 403 |
| `/v1/audio/transcriptions` | `whisper-1` → 200（离线回显） | `tts-1` → 403 |

另有：不带空格配置 6/6 行为一致；`'gpt-4o, claude-3'` 在 chat 上 `claude-3` 通过白名单门（400 unknown model，非 403）、`gpt-4o-mini` 仍 403；
usage API `model_limits` map 与准入集合完全一致；`" , "` 配置 6/6 fail-closed。

### 5.3 单测全链路 `npm run test:unit`

改后全量跑通（`NPM_EXIT=0`，含并行会话新加入的 gap023 pat wiring 套件）。`src/index.js` 语法 `node --check` 通过。

### 5.4 全量本地回测

```
python3 tests/backtest.py --mode local --base http://127.0.0.1:8787
==> 974/981 passed   （EXIT=1）
```

7 条失败与基线**逐条一致**，全部为已知项，无新增：

| # | 失败项 | 归类 |
| --- | --- | --- |
| 1 | `oracle verifies session signature` | 已知：回测 oracle 硬编码旧 cookie 格式 |
| 2 | `self uid == oracle uid` | 同上 |
| 3 | `oauth callback: oracle verifies session` | 同上 |
| 4 | `pxr: previous_response_id reaches a same-wire Responses channel` | 已知 pxr |
| 5 | `pxr: chained request is billed once` | 已知 pxr |
| 6 | `pxr: the same cross-wire call without the reference reaches the channel` | 已知 pxr |
| 7 | `gemini-stream: fragmented functionCall args reach chat as one call` | 已知 gemini-stream |

与本改动相关的既有回测断言全部 PASS——回测里共有 **7 条「白名单拒绝」断言，7/7 PASS**，恰好覆盖本次改动的 6 条路径 + gemini，
证明放宽只作用于空白/别名/通配，未放行未列出的模型：

```
PASS embeddings: token model whitelist enforced (403)
PASS moderations: token model whitelist enforced (403)
PASS rerank: token model whitelist enforced (403)
PASS images: token model whitelist enforced (403)
PASS audio: token model whitelist enforced (403)
PASS gemini: token model whitelist enforced (403 PERMISSION_DENIED)
PASS completions: token model whitelist enforced (403)
```

---

## 6. 过程中遇到的环境问题（非本改动）

1. **首次回测不可信（938/981）**：GAP-023 会话同时在同一台 8787 上跑全量回测，两个回测互相创建/删除令牌、
   渠道与 option 配置（`ModelRatio`、图像按次价格被临时改写），导致 embeddings 大批 `401 invalid API key`、
   `images: MODEL_PRICE_NOT_CONFIGURED` 等 36 条假失败。**未据此下结论**，等对方跑完、空窗后重跑才得到 974/981。
2. **第二次回测崩溃（`D1_ERROR: no such column: key_full`）**：GAP-034 的 `tokens.key_full` 代码已进树、
   共享本地 D1 尚未迁移，导致建令牌整体失败、回测中断。等其执行 `scripts/migrate.py --local` 落列后重跑正常。
   本任务**未改动**共享 D1、未运行 migrate/seed，也未启动额外 wrangler（只使用共享 8787，故无需清理）。

---

## 7. 遗留 / 建议（均不在本任务范围，未执行）

1. **把两个新测试挂进 `npm run test:unit`**：本任务未获授权改 `package.json`，需由 package.json 的负责人各加一行
   `node tests/test_gap035_model_whitelist.mjs &&`、`python3 tests/backtest_gap035_whitelist_e2e.py &&`（后者需活体 8787，建议只进 CI 的 e2e 阶段而非 test:unit）。
2. **判定位置真正对齐上游**（把 13 个调用点合并成路由层中间件）：收益是可读性，风险是每个 handler 都要能重读 body，属跨端点重构。
3. **错误体对齐上游**（403 回显被拒模型名）：会改变现有客户端可见文案，需单独评审。
