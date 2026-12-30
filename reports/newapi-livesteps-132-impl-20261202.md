# 活体步 132 进程内自足化实施 — `tests/test_gap038_option.mjs`

- 分支：`migration/livesteps-132-impl-20261202`（**分支-only，未合主头**；合入串行排在 1781 之后另派）
- 基线：开工实测主头 `736d72623a4c4f9f9c04349b6c719ca44b6074b0`；**工作期间主头前移** → 切点改为实测新主头 `00fdaeae320952ff893977e3e45aec1a0f3615d6`（漂移登记见 §0.1）
- 依据：1750 范围审计 `migration/livesteps-scope-20261202 @ 7c6aec1`，`reports/newapi-livesteps-scope-20261202.md` §2.3 / §5 / §7.2 / §7.4；先例 1765 `migration/livesteps-051-impl-20261202 @ 134935c7`
- 取树：`git clone --filter=tree:0 --no-checkout --branch migration/colab-20261126` + no-cone 稀疏检出（`tests/ src/ reports/ scripts/ package.json schema.sql wrangler.toml`）；无 `blob:none`、无 `fetch --all`、无无界 `ls-tree/show`；`git show <ref>:<path>` 仅用于**单文件**取基线与本步报告
- 独占克隆：`/work/newapi/livesteps-132-impl-20261202`（`livesteps-132-impl-20261202` 不存在，无需 `-r2`），收尾 `rm -rf`
- 触及文件面：`tests/test_gap038_option.mjs` + `reports/**`（`package.json` / `src/**` / `schema.sql` / `tests/fake_d1_node_sqlite.mjs` / `tests/live_gate.mjs` 零改动）

---

## 0. 结论摘要

| 判据 | 结果 |
|---|---|
| V1 断言等价 | 10 个原块 **12,320 B 区间逐字节相等**（sha256 `05e003f7…`），`t()`/`jar()`/`login()` 逐字节相等；10/10 原块 + 1 R2 块 = 11 块、63 → 68 断言 |
| V2 单跑 | **11/11、rc=0**，`SKIP` 0 行，Worker 侧日志 0 行（stderr 仅 2 行 Node `ExperimentalWarning: SQLite`） |
| V3 三态自足 | `env -u BASE …` / `BASE=127.0.0.1:1` / `BASE=127.0.0.1:59998` → 均 rc=0，**15 行输出逐行相同**，`SKIP` 0/0/0 |
| V4 整链 | 141 步不变；失败集合 `{77,81,89,115}` **逐项相同、新增 0**；`SKIP_TOTAL` 4 → **3**（132 退出 SKIP 集）；本步 `skip=0` |
| V5 变异必红 | 期望值变异 **rc=1**；拆 `serialiseBatch`（双 DB）**rc=1** 且 stderr 抓到 `cannot start a transaction within a transaction`；**单拆主 DB rc=0 如实登记**（1765 同口径） |
| V6 面与噪声 | diff 面仅 `tests/test_gap038_option.mjs` + `reports/**`；静态度量 8 项全 0；测试进程 **无 LISTEN socket** |

### 0.1 主头漂移登记（如实）

| 时刻 | `refs/heads/migration/colab-20261126` | 事件 |
|---|---|---|
| 开工（21:31Z，clone 后 `rev-parse HEAD`） | `736d726` | 与任务给定基线一致，开工提交 `c7b9b3f` 记录该 sha |
| 收尾前复核（`git ls-remote`） | `00fdaea` | **1781 的 051 合入已落地**（`merge(livesteps-051) … 20/20`） |

处置（按任务约定的漂移条款）：先实测增量面 `git diff --name-status 736d726 00fdaea` →

```
A	reports/livesteps-051-kickoff.md
A	reports/livesteps-051-merge-kickoff.md
A	reports/newapi-livesteps-051-impl-20261202.md
M	tests/test_gap034_token.mjs
```

增量**未触及本刀文件面**（`tests/test_gap038_option.mjs` 在 `00fdaea` 上与 `736d726` 逐字节相同，实测 `diff` 空），故：以 `00fdaea` 为切点 `git rebase --onto 00fdaea 736d726`（零冲突，文件 sha1 不变），并把 **V1–V6 全部证据在新基线上重跑一遍**（下文所有数字均为 rebase 后新基线实测，不是旧基线沿用）。未判 PARTIAL。

---

## 1. 改写要点

`tests/test_gap038_option.mjs`：**286 行 → 382 行**（`git diff --numstat` = `+108 / −12`，单文件）。

| 类别 | 内容 |
|---|---|
| 删除 | `import { gateOrExit } from './live_gate.mjs'`（原 L10）；`BASE = process.env.BASE \|\| 127.0.0.1:8787`（L12）；`ADMIN/DEMO` 的 `process.env.*` 读取（L13–L14）；`await gateOrExit(BASE, ...)`（L16） |
| 替换 | 唯一出网点 `fetch(BASE + path, ...)`（原 L41）→ `worker.fetch(new Request(ORIGIN + path, …), env, ctx)`；`call()` 的 `{body, session}` 签名与 `jar()` 语义一字未改，故 10 块断言行零改动 |
| 新增 fixture | import 9 行（`worker`/`db`/`hashPassword`/`applyAuthSchema`/`createFakeD1`/`fs`/`path`/`url`）+ `SCHEMA/SECRET/ORIGIN/ctx` 6 行 + `serialiseBatch()` 8 行（1748/1765 原样）+ stderr 捕获 4 行（**在任何请求之前安装**，覆盖预热与种子）+ schema 预热 4 行（**经 `serialiseBatch`**）+ `DB/_exec/env/applyAuthSchema` 4 行 + 两枚种子用户 9 行 |
| 种子 | 仅 `users` 两行：`admin` role 10 quota 50,000,000（`G038ADMIN`）、`demo` role 1 quota 500,000（`G038USER`），密码为文件内合成常量。**不 seed 任何 `options` 行**——242 行清单来自 `src/option_registry.js` 的 `OPTION_DEFAULTS` 合并（1750 §2.3） |
| KV | **故意不绑 KV**：`hotpath.kvFor` 返回 null → affinity stats 回落空集、`DELETE` 回落 `deleted:0`（§6 实测 payload） |
| 保留 | `finally` 复原块原样保留（"写入必复原"的自文档）；TAP 尾巴 `1..N / # pass / # fail` 原样保留 |

### 1.1 块/断言计数（增减逐条登记）

| 项 | 改写前 | 改写后 | 说明 |
|---|---|---|---|
| `await t(` 块 | 10 | **11** | +1 = R2 自证块；其余 10 块名称与顺序一一对应 |
| `assert.` 调用点 | 63 | **68** | +5 全部落在新 R2 块内（逐条见 §5.1）；参与比对的 10 块区间内 61 条 + `login()` 内 2 条 = 63 条**原样未动** |

---

## 2. V1 断言等价（真跑全绿 + 逐块字节登记）

```
$ node tests/test_gap038_option.mjs
ok 1 - new option routes require a session and reject normal users
…
ok 10 - existing pricing / rate-limit / rest_model_ratio contracts survive
ok 11 - R2: serialised batch keeps node:sqlite free of nested transactions

1..11
# pass 11
# fail 0
rc=0     (real 2.27s 空载 / 7.81s 整链并行负载下)
```

- 机检 1（**块区间逐字节**）：基线 `00fdaea:tests/test_gap038_option.mjs` 的区间（自 `  await t('new option routes…` 至 `} finally {` 前）与新文件同区间 → **IDENTICAL True**，两侧均 **12,320 B**，sha256 同为 `05e003f79de3d61f29ae0ad73daf4a64e2960ed895a85ead5f0f9b6fe340a5b7`；区间内 `assert.` 61 = 61
- 机检 2（逐块）：10 块逐块字节相等（下表），第 11 块为本刀新增 R2 块
- 机检 3（helper）：`t()` 237 B / `jar()` 414 B / `login()` 264 B **逐字节相等（3/3）**；`call()` 仅传输层那一行不同（`fetch(BASE+path, …)` → `worker.fetch(new Request(ORIGIN+path, …), env, ctx)`），函数其余部分未动
- diff 内容只有三类：门控删除（−12 行）、传输层替换（1 行改写）、fixture + R2 新增（+108 行）。**零断言行改动**

| 块 | 名称（截断） | 基线 B | 本刀 B | 判定 |
|---|---|---|---|---|
| 1 | new option routes require a session and reject normal users | 1217 | 1217 | EQ |
| 2 | GET /api/option/ returns the full upstream public inventory | 2345 | 2345 | EQ |
| 3 | generic PUT writes any known upstream key and keeps type validation | 1509 | 1509 | EQ |
| 4 | GET/PATCH /request_policy mirrors upstream names and validation | 1992 | 1992 | EQ |
| 5 | GET/DELETE /channel_affinity_cache exposes stats and requires a selector | 1281 | 1281 | EQ |
| 6 | PUT /api/option/passkey/domains validates its three-field contract | 569 | 569 | EQ |
| 7 | generic PUT of passkey.* reuses the domain validator | 727 | 727 | EQ |
| 8 | POST /api/option/payment_compliance confirms the upstream terms | 624 | 624 | EQ |
| 9 | Waffo Pancake admin routes expose upstream contracts | 1381 | 1381 | EQ |
| 10 | existing pricing / rate-limit / rest_model_ratio contracts survive | 1671 | 1671 | EQ |
| 11 | **R2: serialised batch keeps node:sqlite free of nested transactions** | — | 新增 | NEW |

---

## 3. V2 自足（无 env、无 SKIP、单跑满额）

| 调用 | rc | `SKIP` 行 | 块 | 尾部 |
|---|---|---|---|---|
| `env -u BASE -u ADMIN_USER -u ADMIN_PASSWORD -u DEMO_USER -u DEMO_PASSWORD node tests/test_gap038_option.mjs` | **0** | **0** | 11/11 | `# pass 11 / # fail 0` |
| `BASE=http://127.0.0.1:1 node …` | **0** | **0** | 11/11 | 同上 |
| `BASE=http://127.0.0.1:59998 node …` | **0** | **0** | 11/11 | 同上 |

静态度量（对目标文件，8 项全 **0** 命中）：

```
grep -cE 'process\.env|127\.0\.0\.1|localhost|BASE|gateOrExit|live_gate|SKIP|:87[0-9][0-9]'  → 0 0 0 0 0 0 0 0
grep -n 'fetch('  → 3 hits：L4 注释 + L68 预热 worker.fetch + L107 call() 的 worker.fetch
```

即：无 `process.env` 读取、无 `BASE`、无 `gateOrExit`/`live_gate`、无 `SKIP` 分支、无硬编码端口。

---

## 4. V3 死端口仍绿且输出逐行一致

```
$ diff <(env -u BASE … node tests/test_gap038_option.mjs) <(BASE=http://127.0.0.1:1 …)      → IDENTICAL（15 行全等）
$ diff <(env -u BASE … node tests/test_gap038_option.mjs) <(BASE=http://127.0.0.1:59998 …)   → IDENTICAL（15 行全等）
$ grep -c SKIP 三种输出 → 0 / 0 / 0
```

门控已死：三个互不相同的 `BASE`（未设 / `:1` / `:59998`）给出**同一份逐行输出**，且都不含 `SKIP`。

---

## 5. V5 变异必红（反假绿）

| 变异（临时副本 `tests/.mutX.mjs`，跑完即删，`sha1sum` 校验回位） | 结果 | 证据 |
|---|---|---|
| **A** `assert.equal(confirmed.data.data.terms_version, 'v1')` → `'v2'` | **rc=1** | `not ok 8 - POST /api/option/payment_compliance confirms the upstream terms`，`# fail 1` → 断言失败不被吞 |
| **B1** 预热 DB 与主 DB **同时**去掉 `serialiseBatch` | **rc=1** | `not ok 11 - R2: serialised batch…`，`# pass 10 / # fail 1`；stderr 抓到 **1** 行 `ensure auth/billing schema failed Error: cannot start a transaction within a transaction` |
| **B2** 只拆主 DB（保留预热包装） | rc=0，`# pass 11` | **如实登记**（1765 同口径）：132 套件本身不产生 batch 并发（option 写入是串行 `await`），故主 DB 侧的 wrapper 属**预防层**；其语义必真由上表 B1 的正/负对照硬断言固定，而不是靠"没炸过" |

恢复后 `sha1sum tests/test_gap038_option.mjs` = `5928cd513e54d3c0aef93e510d5c23ab088f21e0`（与变异前一致，`git status` 干净）。

### 5.1 R2 自证块（+1 块 / +5 断言，逐条登记）

`await t('R2: serialised batch keeps node:sqlite free of nested transactions')`

| # | 断言 | 作用 |
|---|---|---|
| 1 | `assert.ok(boom, 'unwrapped concurrent batch() must reject')` | 正对照前提：无 wrapper 的并发 `batch()` 必须真的失败 |
| 2 | `assert.match(boom.reason.message, /cannot start a transaction/)` | 正对照定性：失败原因就是嵌套 BEGIN |
| 3 | `assert.deepEqual(wrappedRuns.map(s=>s.status), ['fulfilled','fulfilled'])` | 负对照：同一并发叠在 wrapper 上必须双双成功 |
| 4 | `assert.deepEqual(noisy, [])`（`cannot start a transaction\|failed open`） | 主 DB 全程 stderr 无嵌套事务 / fail-open |
| 5 | `assert.equal(alive.status, 200)`（`GET /api/option/request_policy`） | 全链跑完后 DB 仍可服务 |

变异 B1 证明第 4 条不是摆设：同一通道在拆掉 wrapper 后确实抓到 transaction 错误并被硬断言判红。

---

## 6. KV 缺失路径（按 1750 探针结论复跑确认）

临时探针（`tests/.probe132.mjs`，跑完即删，未入库）在**完全不绑 KV** 的 `env` 上实测原文：

```
KV binding present: false
stats       200 {"success":true,"data":{"enabled":true,"total":0,"unknown":0,
                  "by_rule_name":{"codex-cli-session":0,"claude-cli-session":0},
                  "cache_capacity":100000,"cache_algo":"lru"}}
clear-all   200 {"success":true,"data":{"message":"cleared all affinity cache","deleted":0}}
clear-rule  200 {"success":true,"data":{"message":"cleared affinity cache for rule codex-cli-session","deleted":0}}
no-selector 400 {"success":false,"message":"Missing parameter rule_name, or use all=true to clear everything"}
```

与 1750 §2.3/§8.4 的结论完全一致：KV 缺失下 4 条断言路径仍 PASS（`by_rule_name` 2 条来自默认 policy；`deleted:0` 且 `success:true`），故块 5 **不需要任何 KV 分支**，也没有为过断言而注入假 KV 条目。

---

## 7. V4 整链对照（141 步，同环境、同克隆、逐项 rc）

方法：同一克隆内 `git checkout 00fdaea -- tests/test_gap038_option.mjs` 跑基线链，再恢复本刀文件跑第二遍；逐步 rc 用同一 harness 记录（`subprocess` 按 `package.json` 的 `&&` 切分，逐条 timeout 600s）。

| 指标 | 基线（`00fdaea`，132 仍门控） | 本刀（同基线 + 本分支文件） | 判定 |
|---|---|---|---|
| 链步数 | **141** | **141** | 不变（`package.json` 零改动） |
| 失败步（rc≠0） | **4** | **4** | **新增 0** |
| 失败集合 | `77 test_playground` `81 test_gap004_mj_admin` `89 test_gap055_followups` `115 test_subscription_payment` | **同集合，逐项相同** | `FAIL ⊆ 基线` |
| `SKIP_TOTAL` | **4**（113 / 119 / 121 / **132**） | **3**（113 / 119 / 121） | −1 = **132 退出 SKIP 集** |
| 第 51 步（051，已并入主头） | rc=0 skip=0 20/20 | rc=0 skip=0 20/20 | 未受影响（相邻步无耦合） |
| **第 132 步（本刀）** | rc=0，**skip=1**，0 断言 | rc=0，**skip=0**，11 块 / 68 断言 | 本步 SKIP=0 ✔ |
| 第 133 步（`node --test test_option_registry`） | rc=0 | rc=0 | option 面回归 0 |

说明：`d9055f3` 时代的 11 红（含 049/051/077/081/089/113/115/119/121/130/132）已在主头逐步收敛；本表一律用**本克隆实测**，不沿用他轮数字。时间增量：第 132 步由 `SKIP` 的 **0.78s** 变为真跑的 **2.27s（空载）/ 7.81s（整链负载下）**，即整链约 +1.5～7s，属预期（1750 §7.5 R3 已预告 +20s 量级，实测更小）。

---

## 8. V6 文件面 / 无端口 / 无凭据 / stderr

- **diff 面**：`git diff --name-only 00fdaea HEAD` → `tests/test_gap038_option.mjs` + `reports/livesteps-132-kickoff.md`（本报告另计）。`package.json`、`src/**`、`schema.sql`、`tests/fake_d1_node_sqlite.mjs`、`tests/live_gate.mjs` **零改动**（`git diff --numstat` 只有 `108/12` 一行）
- **无端口**：运行期取测试进程 PID（`pgrep -f "node tests/test_gap038_option.mjs"`）后 `ss -ltnp | grep "pid=$PID"` → **空**（`NO_LISTENING_SOCKET_FOR_TEST_PID`，cwd 确认为本克隆）；全机唯二的 `127.0.0.1:18901/18902` 监听属于**另一条 lane**（`/work/one-agent/s2-f1-verify-20261202`，21:33 启动，与本刀无关）。测试从不 `listen()`，`worker.fetch(new Request('http://gw.test…'))` 不建 socket 连接
- **无凭据**：静态 8 项 0 命中（§3）；不读 `ADMIN_PASSWORD/DEMO_PASSWORD/BASE`；种子密码与 `JWT_SECRET` 均为文件内合成常量；日志/报告中不出现任何真实凭据
- **stderr**：正常路径 **2 行**，均为 Node 自身 `ExperimentalWarning: SQLite is an experimental feature` + `(Use node --trace-warnings …)`（`node:sqlite` 进程级告警，非 Worker 日志）。Worker 侧经重定向 `console.error` 捕获：`cannot start a transaction|failed open` 命中 **0**（由 R2 块第 4 条硬断言固定；变异 B1 下同一通道抓到 1 行 → 通道确证有效）

---

## 9. 上游对照：`QuantumNous/new-api @185e1e5 controller/billing_option_test.go`（只读单文件核对）

取法：`curl -sS https://raw.githubusercontent.com/QuantumNous/new-api/185e1e5/controller/billing_option_test.go`（**HTTP 200，14,327 B，325 行**）；不 clone 大仓、不遍历 tree。

| 维度 | 上游（go/gin） | 本刀（node/Workers） | 同构性 |
|---|---|---|---|
| 进程模型 | `httptest.NewRecorder()` + `gin.CreateTestContext` + `httptest.NewRequest(http.MethodPut, "/api/option/", …)`（L72–74；同型 L97–99、L165–167、L277–278、L318–319）——**进程内直调 handler**，无监听端口 | `worker.fetch(new Request('http://gw.test/api/option/…'), env, ctx)`——进程内直调 Worker 入口，无 `listen()` | ✔ 一一对应（"构造请求 → 直调入口 → 读响应体"） |
| 数据库 | `modelManagementDB(t, "sqlite", "")`（L115）→ in-memory sqlite + `database.AutoMigrate(&model.Log{})`（L130） | `createFakeD1()`（`node:sqlite` `:memory:`）+ `DB._exec(schema.sql)` + `applyAuthSchema`，每进程独立 | ✔ 同构（内存 SQLite + 一次性迁移/建表） |
| 被测入口 | 直接调用 `UpdateOption(context)`（L78）断言 `recorder.Code` / `recorder.Body.String()` | 直接调用 `worker.fetch(...)` 断言 `res.status` / `JSON.parse(await res.text())` | ✔ 同构（handler 级契约，非 HTTP 传输层） |
| 覆盖契约 | 4 个 `Test*`：`billing_setting.billing_expr` 表达式校验（L28）、无 task plugin 拒绝（L86）、别名走 plugin schema（L114）、pre-consume policy 多方言矩阵（L193）、乘数溢出（L308） | 10 块：`/api/option/*` 12 条路由的 401/403 矩阵、全量清单（242 行）与凭据键剔除、通用 PUT 类型校验、`request_policy`、affinity cache、passkey 域校验、compliance、waffo-pancake、pricing/rate_limit | △ 覆盖面不同但不冲突：上游文件聚焦 **billing_expr/jsplugin** 语义，属本仓 035/计费面；本仓 `/api/option/` 全量清单断言是**本地增量**（上游 `GetOptions` 实现支撑，但无同名测试） |
| 身份注入 | 上游这些用例不走认证（无 cookie/无 role 门） | 真登录两条会话（admin role10 / demo role1），401/403 门控由块 1 真断言 | △ 本刀强度更高 |

**采用 / 不采用理由**：

- **采用**：进程模型与数据层形态（httptest+内存 sqlite ≙ `worker.fetch`+`node:sqlite`）。这是 1750 §6 结论的再次确认——上游**没有任何"先起服务再打 :port"的契约测试**，本仓的活体黑盒是迁移期产物，自足化方向与上游同构。
- **不采用**：不照搬 `billing_expr` / jsplugin 的具体用例。理由是它们验证的是表达式插件与任务计费模式（`src` 侧 035 面），而本刀硬约束是"只改 `tests/test_gap038_option.mjs`、不动 `src/**`、断言等价"；把上游用例塞进来会改变断言集合，违反 V1。
- **不重造**：fixture 全部复用 1748/1765 已验证资产（`createFakeD1`、`serialiseBatch`、schema 预热、`applyAuthSchema`、`db.createUser`+`hashPassword`），本刀真正新写只有 **~50 行 fixture 差异（种子常量 + 注释）+ 8 行 R2 自证块**，与 1750 §7.2 的估算（−7/+45）同量级。

---

## 10. 风险与遗留（R1/R2）

- **R1（静默绿）**：`t()` 保留"异常计入 failed"原语义，**未新增任何 try/catch**；`login()` 两处 `assert` 是裸断言，失败即冒泡（本刀未改其一行）。变异 A/B1 均 rc=1，`SKIP` 计 0 → 无早退/吞异常的绿。
- **R2（串行化）**：schema 预热 DB 与主 DB **都**经 `serialiseBatch`；stderr 捕获在预热前安装，覆盖"预热 → 种子 → 全链"。132 自身不产生 batch 并发（变异 B2 如实登记为 rc=0），但 `/api/option/` 242 行 GET 与 passkey/compliance 写入在 worker 内存在 `batch()` 调用面，wrapper 作为预防层保留，其必要性由 R2 块正/负对照硬断言固定。
- **遗留（不在本刀）**：`113 test_gap013a_wiring` 与 `119/121`（`$GAP_E2E_BASE` 真 e2e）仍 SKIP —— 分属 1750 定序的第三步与独立真 e2e 任务；本刀**不合主头**，故主头 `FAIL`/`SKIP` 集合在合入前不受影响。

---

## 11. ls-remote 自证

```
$ git ls-remote origin refs/heads/migration/livesteps-132-impl-20261202 refs/heads/migration/colab-20261126
00fdaeae320952ff893977e3e45aec1a0f3615d6\trefs/heads/migration/colab-20261126
12bad58ffedc1d501ee248b70c1aea790b0bbcf5\trefs/heads/migration/livesteps-132-impl-20261202
$ git rev-parse HEAD   →  12bad58ffedc1d501ee248b70c1aea790b0bbcf5   （与远端 ref 同值）
```

- 主头实测 `00fdaea…`：本刀**未合入**（分支持有），符合"分支-only，不合主头"约定；合入串行排在 1781 之后另派
- 提交序列：`0c58366` 开工自证（`736d726`）→ `b78703f` 本刀内容（rebase 到 `00fdaea` 后重写哈希）→ `12bad58` 本报告（append-only）
- 代码提交恒为 `b78703f`（`tests/test_gap038_option.mjs` sha1 = `5928cd513e54d3c0aef93e510d5c23ab088f21e0`）；本报告之后只允许 **`reports/**` append-only** 提交，代码面不再变化，因此分支 tip 的权威取值以读取时的 `git ls-remote` 为准
- rebase 后远端旧 tip `2b535bf`（切点仍是 `736d726` 的版本）被 `--force-with-lease` 覆盖：`+ 2b535bf...12bad58 (forced update)`，只影响本刀自有分支，未触碰主头与任何他刀分支
- 未输出任何 token/密钥；未读 `.git/config` 中的凭据；URL 一律不带内联凭据

---

## 12. 收尾

- 分支 `migration/livesteps-132-impl-20261202`（从 `00fdaea` 切出，分支-only）；独占克隆 `/work/newapi/livesteps-132-impl-20261202` 用后 `rm -rf`
- 未启动、未占用 :8787；未新增监听；`tmp/`（整链 `test_gap056_data_ops` 产生的临时工件）与 `node_modules` 软链均未入库

NEWAPI-LIVESTEPS-132-IMPL-DONE
