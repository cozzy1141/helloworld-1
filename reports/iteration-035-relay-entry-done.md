# GAP-035 · 模型白名单 relay 入口复核（DONE）

- 日期：2026-11-29
- 工作区：执行端 `/tmp/gap035-wt` / `/work/newapi`（控制面 `/home/collin/newapi`）
- 分支：`migration/colab-20261126`（仅本 lane；未碰 main，未 force-push）
- **开工前实测远端 head**：`cd20140280c1525d374c897c956bd59944aab0bc`
  （`git ls-remote origin migration/colab-20261126`，fetch 前后两次一致）
- 对标上游：`QuantumNous/new-api` `185e1e5` = `185e1e51a0110b09098f466cebbdf4633cea2855`
  （短 ref 不是可 fetch 的 git ref，已用 GitHub API 解析到完整 SHA 后 fetched 对照）
- 结论：旧迭代的 6 处裸 `split` 修复保持有效；本次复核新增发现并修复 **MJ relay 的第二入口**，
  全部 relay 入口统一复用 `src/model_limit.js::tokenModelAllowsModel`。
  候选与同步基线全量本地回测均 **1004/1004**，失败集合完全一致（0 失败）。

---

## 1. 验收清单（由旧 `reports/iteration-035-model-whitelist.md` 的建议逐条转成）

| # | 验收项 | 结果 | 证据 |
| --- | --- | --- | --- |
| A1 | 把 GAP-035 单测挂进 `npm run test:unit` | **PASS** | `package.json` 的 `test:unit` 链已含 `node tests/test_gap035_model_whitelist.mjs`（本次没有改 package.json，属于前序并行批次已完成）；实测链执行到 `47/47 passed`。新增测试也全部写进同一文件，因此同样在 `test:unit` 内。 |
| A2 | 活体 e2e `tests/backtest_gap035_whitelist_e2e.py` 保持单独执行，不塞进 unit | **PASS** | 它依赖活体 8787 worker，`BASE=http://127.0.0.1:8985 python3 tests/backtest_gap035_whitelist_e2e.py` → `33/33 passed`；`package.json` 未把它加入 `test:unit`。这是对旧建议 7.1 的采纳-with-边界：只采纳 `.mjs` 入 unit。 |
| A3 | 13 处 `src/index.js` relay 判定门全部走共享 matcher | **PASS** | 静态测试 `every relay entry point (13 call sites) goes through the matcher`；`rg -c tokenModelAllowsModel src/index.js` = 18（含 discovery/注入），`deniesModel:` 注入 7 处，裸 `model_limits.split` = 0。 |
| A4 | 旧 6 条裸 `split` 路径（embeddings / moderations / rerank / images×2 / audio）已统一 | **PASS** | 静态测试 `all six single-protocol handlers call the shared matcher`；`src/**/*.js` 可执行代码裸 `model_limits.split` 扫描 = 0（`no executable model_limits.split() remains anywhere in src/`）。 |
| A5 | 复核**全部** relay 入口（含非主路径），不能有漏网之鱼 | **PASS** | 见 §2 入口逐项表；新发现 MJ `/mj/*` 3 个有模型语义的入口缺少白名单门，已在 `src/relay/mjproxy.js` 补齐，并由 5 条活体单测 + 3 条静态断言锁定。 |
| A6 | 复用上游成熟判定语义，不造第三套 matcher，不加依赖 | **PASS** | 沿用 `tokenModelAllowsModel`（上游 `TokenModelLimitAllows` 的移植）；MJ 复用同一函数 + GAP-034 的 `effectiveModelLimits(token)`。未改 `src/model_limit.js`，未加 npm 依赖。 |
| A7 | 权益边界：`model_limits_enabled=0` 放行、空白配置 fail-closed、`*` 字面量、别名/修饰符合并 | **PASS** | 47 条单测覆盖（含 33 条语义 + 9 条接线 + 5 条 MJ 活体）；MJ 还额外验证 stale list + flag=0 仍放行（与上游 ContextKey 语义一致）。 |
| A8 | 保持本地 403 错误体，不为了对齐上游改客户端可见文案 | **PASS** | 旧路径沿用各自 `*_Err` 外壳；MJ 新门沿用本模块 `mjError(4, description, headers, 403)`。未改任何既存错误文案。 |
| A9 | 判定位置真正搬进路由中间件（旧建议 7.2） | **FAIL（明确不采纳）** | 本地 relay 是独立 handler，前移需二次读 body，属跨端点重构；上游效果已通过「13 处 + 7 处注入 + MJ 3 处调用同一纯函数」等价达成。风险/收益不符，记录为后续候选，不在本 lane。 |
| A10 | 403 回显被拒模型名（旧建议 7.3） | **FAIL（明确不采纳）** | 会改变既有客户端断言和错误体，属独立评审项；本次保持本地外壳不变（见 A8）。 |
| A11 | `node --check` / 相关 MJ 套件无回归 | **PASS** | `node --check src/index.js`、`node --check src/relay/mjproxy.js` 通过；`test_gap004_mj.mjs` 26/26、`test_gap004_mj_poll.mjs` 20/20、`test_gap004_mj_admin.mjs` 20/20。 |
| A12 | 全量 `npm run test:unit` | **FAIL（与基线同一项，非本改动回归）** | 候选与同步基线都停在 `tests/test_gap029_2fa_admin.mjs` 的 `same-second v1 cookies are stale`：两边均 `18 passed, 1 failed`（`200 !== 401`，同一断言、同一行）。GAP-035 自身 47/47，之前的全部套件均通过；`&&` 链因此未跑到 gap029 之后的套件。 |
| A13 | 全量本地回测候选 1004/1004 | **PASS** | `env -u JWT_SECRET python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8985` → `==> 1004/1004 passed`，EXIT=0（开工基线 `cd2014`）。并行 lane 推进后的补跑见 §6。 |
| A14 | 同步基线独立重跑，失败集合完全一致 | **PASS** | 远端 head `cd2014` 的独立 worktree、独立 D1、端口 8987 重跑同样 `1004/1004`；两边 PASS/FAIL 用例集合 `diff` 为空，候选 FAIL=0、基线 FAIL=0。推进后的补跑同样逐条一致（见 §6）。 |
| A15 | 提交并推送，每批一个 commit；无 main、无 force-push | **PASS** | 见 §6；冲突时按 `pull --rebase` 语义处理并重跑验证。 |
| A16 | 只做 GAP-035，不碰其他 lane | **PASS** | 仅改 `src/relay/mjproxy.js`、扩充 `tests/test_gap035_model_whitelist.mjs`、新增本报告；`package.json` 未改，其他 lane 的脏文件保持原样。 |

> A9/A10/A12 是**显式记录的 FAIL/不采纳项**，不是未解决的回归：A9/A10 属旧报告建议但经复核拒绝执行；A12 在同步基线上逐条一致，符合“失败集合必须与基线重跑完全一致”的验收口径。

---

## 2. 全 relay 入口逐项复核（含非主路径）

| 入口 | 位置 | 判定证据/处理 |
| --- | --- | --- |
| `/v1/chat/completions`、`/v1/messages`、`/v1/responses`、Gemini、视频等 | `src/index.js` 13 个门 | 全部 `tokenModelAllowsModel(token.model_limits, model)`；静态测试逐点扫描。 |
| `/v1/completions`、`/v1/embeddings`、`/v1/moderations`、`/v1/rerank`、`/v1/images/generations`、`/v1/images/edits`、`/v1/audio/*` | `src/index.js` 注入 `deniesModel`，实现在 `src/relay/{completions,embeddings,moderations,rerank,images,audio}.js` | 7 个注入点全部 `!tokenModelAllowsModel(token.model_limits, model)`；模块侧只调用 `deniesModel(model)`，没有第二份判定。 |
| `/v1/models`、`/v1beta/openai/models`、`/v1/models/{model}` | `src/index.js` | 3 处 `allModels.filter(m => tokenModelAllowsModel(token.model_limits, m))`，发现面与执行面一致。 |
| 异步任务（含 `/v1/video/*`、protocol engine） | `src/tasks/service.js`、`src/tasks/protocol_engine.js` | 提交前 `tokenModelAllowsModel(token.model_limits, model)`；`http.js` / `http_gap003.js` / `routes_gap003.js` 统一把 `rc.token` 传给被门控的 engine。上游对 task 读请求回填 `OriginModelName` 的做法（distributor.go:601）与本地 modelName 传递等价。 |
| Realtime WebSocket | `src/realtime_ws.js` | `tokenAllowsModel` 别名指向共享 matcher，握手时校验 token model limits。 |
| Responses WebSocket | `src/responses_ws.js` | 同上；对应上游 `relay/responses_websocket.go` 复用 `TokenModelLimitAllows`。 |
| Playground | `src/playground.js` + `src/index.js` | Playground 虚拟 token `model_limits: ''`（无限制）；实际聊天走 `relayChat: (req, auth) => handleV1(...)`，仍经过 `/v1` 门，不是旁路。 |
| **MJ `/mj/submit/imagine`（以及 action/change/simple-change/describe/blend/edits/shorten/modal/video）** | `src/relay/mjproxy.js:511` `handleSubmit` | **本次新增**：`tokenAllowsMjModel(auth.token, modelName)` 在 `selectChannel` 与计费预留之前；`modelName = mj_<action>`（与 `modelNameFor` 一致）。 |
| **MJ `/mj/insight-face/swap`** | `src/relay/mjproxy.js:586` `handleSwap` | **本次新增**：同一 matcher，`modelName = swap_face`（上游同名字段）。 |
| **MJ `/mj/submit/upload-discord-images`** | `src/relay/mjproxy.js:633` `handleUpload` | **本次新增**：同一 matcher，`modelName = mj_upload`。 |
| MJ 只读 `/mj/image/:id`、`/mj/task/:id/fetch`、`/mj/task/:id/image-seed` | `src/relay/mjproxy.js` | 无模型选择语义，不设白名单门；与上游 `registerMjRouterGroup` 中 GET 的路径一致（上游只在带 modelRequest 的 Distribute 分支判定）。 |

上游依据：`router/relay-router.go:183-191` 注册 `/mj` 与 `/:mode/mj` 两组，并 `Use(middleware.TokenAuth(), middleware.Distribute())`；
`router/relay-router.go:230-247` 明确包含 `insight-face/swap` 和 `submit/upload-discord-images`；
`middleware/distributor.go:70` 统一 `TokenModelLimitAllows(tokenModelLimit, modelRequest.Model)` → 403。
本地 MJ 模块原先只做 auth/IP 校验就直接选渠道/计费，是本轮复核发现的唯一漏网主入口。

---

## 3. 上游复用与取舍

| 上游/候选 | 采用？ | 理由 |
| --- | --- | --- |
| `middleware/distributor.go:588` `TokenModelLimitAllows`：字面量 → FormatMatchingModelName → RoutingMatchModelName | **采用（语义层面）** | 本地 `src/model_limit.js::tokenModelAllowsModel` 已是该函数的 Worker 安全移植；所有入口（含新增 MJ）调用它，零新增实现。 |
| 上游 `ContextKeyTokenModelLimitEnabled` 对 flag 的处理 | **采用（GAP-034 helper）** | MJ 的门调用 `effectiveModelLimits(token)`（GAP-034 已引入），因此 `model_limits_enabled=0` 时即使 token 留有旧 list 也放行，和上游 context flag 语义一致；单测 `MJ respects model_limits_enabled=0 with a stale list` 锁定。 |
| 上游 `GetModelLimits()` 不 trim、`403` 回显模型名 | **不采用** | 旧迭代已论证：本地 usage/仪表盘一直 trim，不 trim 会造成「查询允许、执行 403」；错误体改动会打断客户端断言。两者都保持本地既有行为并由单测固化。 |
| glob（`minimatch`/`picomatch`/`micromatch`） | **不采用** | 上游 map 查表下 `*` 是字面量；引入 glob 会放大权限。 |
| 把判定真的搬进路由中间件 | **不采用**（旧建议 7.2，见 A9） | 需要二次读 body，属跨端点重构；调用同一纯函数已等价达成一致性。 |
| 复制上游 Go 函数到新的本地模块 | **不采用** | 会制造第三份实现，正是 GAP-035 要消除的漂移源。 |
| 只给裸 `split` 补 `trim()` | **不采用** | 仍缺别名/通配归一，且仍是第二套实现。 |

无新增 npm 依赖；`src/model_limit.js` 未改。

---

## 4. 改动文件

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `src/relay/mjproxy.js` | 改 | 新增 `effectiveModelLimits` + `tokenModelAllowsModel` import；`tokenAllowsMjModel()` helper；`handleSubmit` / `handleSwap` / `handleUpload` 在 `selectChannel` 前加门，并复用同一个 `modelName` 变量。 |
| `tests/test_gap035_model_whitelist.mjs` | 改 | 36 → 47 条：新增 9 条接线断言（全 src 裸 split 扫描、task/WS/MJ/6 模块/discovery/Playground）与 5 条 MJ 活体 D1 测试；全部仍在 `test:unit` 链内。 |
| `reports/iteration-035-relay-entry-done.md` | 新增 | 本报告（最后一行 `GAP-035-DONE`）。 |

未改：`package.json`、`src/index.js`、`src/model_limit.js`、`tests/backtest.py`、其他 lane 的脏工作树文件。

---

## 5. 测试与回测证据

```
node tests/test_gap035_model_whitelist.mjs                     -> 47/47 passed
node --check src/index.js && node --check src/relay/mjproxy.js -> ok
node tests/test_gap004_mj.mjs                                  -> 26 passed, 0 failed
node tests/test_gap004_mj_poll.mjs                             -> 20 passed, 0 failed
node tests/test_gap004_mj_admin.mjs                            -> 20 passed, 0 failed
BASE=http://127.0.0.1:8985 python3 tests/backtest_gap035_whitelist_e2e.py
                                                               -> 33/33 passed
BASE=http://127.0.0.1:8985 npm run test:unit                   -> 在 gap029 已知竞态项停止（候选=基线，见 A12）
env -u JWT_SECRET python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8985
                                                               -> 1004/1004 passed, EXIT=0
env -u JWT_SECRET python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8987
                                                               -> 1004/1004 passed, EXIT=0（同步基线）
候选/基线 PASS|FAIL 用例集合 diff -> 空；两边 FAIL=0
```

环境：两个独立 worktree、独立 `.wrangler/state`（schema.sql + seed --reset，mock OAuth/email，空 JWT_SECRET 由 `env -u` 提供 backtest 默认值），
候选 8985/8986、基线 8987/8988，均 `--local`；未显式设置 `JWT_SECRET`（worker `.dev.vars` 与 backtest 默认同为 `dev-only-insecure-secret-change-me`）。日志保存在 `/tmp/gap035-*.log`（不在仓库内）。

---

## 6. 提交与推送

- rebase 到实测远端 head `cd20140280c1525d374c897c956bd59944aab0bc` 时 `package.json` 出现与并行批次的重复改动冲突；
  采用远端版本（其功能已覆盖本地重复提交）后 `rebase --continue`，本地两个重复提交被 Git 自动丢弃，无手工改写其他 lane 内容。
- GAP-035 代码/测试/首版报告提交：`89497e0c41a30b268e0e430bc0d6ff263102b6eb`。推送前远端已从开工时的
  `cd2014...` 前进到 `721b2fa7d5a7f61c27ef9a7556bb38b570ddf4a0`；按 `fetch + rebase` 处理后再普通推送
  （`721b2fa..89497e0`），无 `--force`，无 main。本补记是第二个提交，推送目标同样只有
  `migration/colab-20261126`。
- 并行 lane 在首推之后继续把分支推进到 `d5fc0f3a2dcca77eaf0c7ed9bb06d48e90466b61` 及之后的
  `33eb23281d8f657c6df8b316e9cef8625065e252`；`89497e0` 已是这些 head 的祖先，未被改写。
- **推进后的补跑（head `d5fc0f3`，两个独立 worktree / 独立 D1 / 独立端口，重新执行 schema.sql + seed --reset）**：
  `node tests/test_gap035_model_whitelist.mjs` → `47/47 passed`；候选与同步基线全量回测均为
  **990/1004**，两边 PASS/FAIL 用例集合 `diff` 为空。14 条失败均为并行 GAP-056 的
  `quota reserve` / `manage add_quota` / `data/self` 等已知项，与模型白名单无关；
  **零新增回归**，仍满足“失败集合与同步基线重跑完全一致”的验收口径。

## 7. 收尾状态

- 无限期未解决项：A9/A10（旧建议明确不采纳）、A12（与基线一致的既有 gap029 竞态）。
- GAP-035 范围内的 relay 入口覆盖：完成；白名单判定只有一份实现。
- 完成消息中的 `GAP-035-DONE head=<sha>` 指 GAP-035 自身的推送提交
  `89497e0c41a30b268e0e430bc0d6ff263102b6eb`（分支后续由其他 lane 继续推进）。

GAP-035-DONE
