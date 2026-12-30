# 活体步 051 进程内自足化实施 — `tests/test_gap034_token.mjs`

- 分支：`migration/livesteps-051-impl-20261202`（从 `migration/colab-20261126 @ e43bcab` 切出；**不合主头**，合入留给下一轮串行）
- 基线实测：`git ls-remote origin refs/heads/migration/colab-20261126` → `e43bcab1a10ff58e1e81d59b5e26d57dd2edf5ee`；克隆后 `git rev-parse HEAD` 同值
- 取树：`git clone --depth 1 --filter=tree:0 --no-checkout --single-branch --branch migration/colab-20261126` + `sparse-checkout set --cone tests src reports`（无 `--filter=blob:none`、无全量 clone、未用 `git show <ref>:<path>` 读文件）
- 依据：1750 范围审计 `migration/livesteps-scope-20261202 @ 7c6aec1`，`reports/newapi-livesteps-scope-20261202.md` §2.1/§5/§7.1/§7.4；模板 1748 `migration/q2-gap023-impl-20261202 @ 22b75b85`
- 触及文件面：`tests/test_gap034_token.mjs` + `reports/**`（`package.json` / `src/**` / `tests/live_gate.mjs` / `tests/fake_d1_node_sqlite.mjs` 零改动）

---

## 1. 改写要点

`tests/test_gap034_token.mjs`：**350 行 → 444 行**（diff `+102 / −8`，单文件）。

| 类别 | 内容 |
|---|---|
| 删除 | `import { gateOrExit } from './live_gate.mjs'`（原 L11）；`BASE = process.env.BASE \|\| 127.0.0.1:8787`（L13）；`ADMIN/DEMO` 的 `process.env.*` 读取（L14–L15）；`await gateOrExit(BASE, ...)`（L17） |
| 替换 | 唯一出网点 `fetch(BASE + path, …)`（原 L44）→ `worker.fetch(new Request(ORIGIN + path, …), env, ctx)`；`call()` 签名 `{body, session}` 与 `jar()` 一字未改，故 19 块断言行零改动 |
| 新增 fixture | import 9 行（`worker`/`db`/`hashPassword`/`applyAuthSchema`/`createFakeD1`/`fs`/`path`/`url`）+ `SCHEMA/SECRET/ORIGIN/ctx` 6 行 + `serialiseBatch()` 8 行（从 1748 原样抄）+ stderr 捕获 4 行 + schema 预热 4 行（**经 `serialiseBatch`**）+ `DB/_exec/env/applyAuthSchema` 4 行 + 两枚种子用户 9 行 |
| 种子 | `users` 两行：`admin` role 10 quota 50,000,000；`demo` role 1 quota 500,000。`aff_code` 用 `G034ADMIN`/`G034USER` 合成值，密码为文件内合成常量（不读 env）。`tokens`/`admin_audit` 由 `schema.sql` 建表（L57 / L170），token 由被测路由自己写入 |
| 密钥 | `JWT_SECRET = 'dev-only-insecure-secret-change-me'`（合成值，`src/token_gap034.js` L60 的 `TOKEN_KEY_SECRET \|\| JWT_SECRET \|\| 常量` 只用它派生密钥） |
| R2 | `serialiseBatch()` **同时** 包住预热 DB（throwaway）与主 DB；stderr 捕获在任何请求之前安装，覆盖预热与种子；新增 R2 自证块（见 §4） |

保持：19 个 `await t(...)` 块 + 全部 `assert.*` 逐行原样；`main.key.length === 51`、`GET /:id` 掩码不得含全文、7 种 `token.*` 审计 action、`page_size` 上限 100、LIKE 连续 `%`/过短/过长拒绝等口径全部未动。

### 1.1 块/断言计数（增减逐条登记）

| 项 | 改写前 | 改写后 | 说明 |
|---|---|---|---|
| `await t(` 块 | 19 | **20** | +1 = R2 自证块（本任务第 1 条第 3 项要求），无其他增减 |
| `assert.` 调用点 | 90 | **95** | +5 全部落在新 R2 块内，逐条登记见 §4；**原 19 块 90 条零改动**（机检：19 块区间逐字节相等，见 V1） |

---

## 2. V1 断言等价（真跑全绿 + diff 审计）

```
$ node tests/test_gap034_token.mjs
ok 1 - all five new routes require a session
…
ok 19 - tokenView round-trips quota query + cross-group flags
ok 20 - R2: serialised batch keeps node:sqlite free of nested transactions

20/20 passed
rc=0        (real 10.8s)
```

- 机检 1（块区间逐字节）：基线 `git cat-file -p HEAD:tests/test_gap034_token.mjs` 的 19 块区间（自 `await t('all five new routes…` 至 `function openId()` 前）与新文件同区间 → **byte-identical: True（13,889 B = 13,889 B）**
- 机检 2（helper）：`t()` / `jar()` / `login()` / `createToken()` 函数体逐字节相等（4/4 True）
- diff 内容只有三类：门控删除（−8 行）、传输层替换（1 行）、fixture + R2 新增（+102 行）。**零断言行改动**
- 耗时：10.8s（vs 报告实测 16.5s，差异来自本机 CPU；PBKDF2 两次哈希仍在，非传输层）

## 3. V2 自足（无 env、无 SKIP）

| 调用 | rc | `SKIP` 行 | 块数 | 输出尾部 |
|---|---|---|---|---|
| `env -u BASE -u ADMIN_USER -u ADMIN_PASSWORD -u DEMO_USER -u DEMO_PASSWORD node tests/test_gap034_token.mjs` | 0 | **0** | 20/20 | `20/20 passed` |
| `BASE=http://127.0.0.1:59998 ADMIN_USER=x ADMIN_PASSWORD=y node …` | 0 | **0** | 20/20 | `20/20 passed` |

静态度量（对目标文件）：

```
grep -nE "process\.env|127\.0\.0\.1|localhost|:87[0-9]{2}|BASE\b|gateOrExit|live_gate|ADMIN_PASSWORD|DEMO_PASSWORD" tests/test_gap034_token.mjs
→ 0 hits
grep -n "fetch(" → 3 hits，全部为 worker.fetch（预热 1 + call() 1 + 注释 1）
```
`SKIP`/`live_gate`/`gateOrExit`/`process.env.BASE` 计数 **0/0/0/0**。

## 4. V3 死端口仍绿且输出逐行一致

```
$ BASE=http://127.0.0.1:1 node tests/test_gap034_token.mjs        → rc=0
$ BASE=http://127.0.0.1:59998 node tests/test_gap034_token.mjs    → rc=0
$ diff <(env -u BASE …) <(BASE=http://127.0.0.1:1 …)              → IDENTICAL（逐行 21 行全等）
$ diff <(env -u BASE …) <(BASE=http://127.0.0.1:59998 …)          → IDENTICAL
```
即门控已死：三个互不相同的 `BASE` 值给出**同一份**逐行输出，且都不含 `SKIP`。

## 5. V5 变异必红（反假绿）

| 变异（临时副本，跑完即 `cp` 恢复，sha1 校验回位） | 结果 | 证据 |
|---|---|---|
| **A** `assert.equal(r.data.data.max_count, 5)` → `6` | **rc=1**，`not ok 8 - auto-groups reports usable groups and the default cap`，`19/20 passed` | 断言失败不被吞 |
| **C** 主 DB 与预热 DB 同时去掉 `serialiseBatch` | **rc=1**，`not ok 20 - R2: serialised batch…`，stderr 出现 **2** 行 `cannot start a transaction within a transaction`（Worker 自述 `ensure auth/billing schema failed Error: …`） | fail-open 被硬断言抓住（R2 自证块生效） |
| **B** 只去掉主 DB 的 `serialiseBatch`（保留预热包装） | rc=0，`20/20 passed` | **如实登记**：051 套件本身不产生 batch 并发（`createToken` 是串行 `await`，报告 §7.5 的 R2 风险评级"低"成立），故此处 wrapper 属预防性；其语义必真由 R2 块的正/负对照证明（见下） |

恢复后 `sha1sum tests/test_gap034_token.mjs` = `8bec81eb71c8709a05ee83c9467233a4eaadaed4`（与变异前副本一致）。

### 5.1 R2 自证块（+1 块 / +5 断言，逐条登记）

`await t('R2: serialised batch keeps node:sqlite free of nested transactions')`

| # | 断言 | 作用 |
|---|---|---|
| 1 | `assert.ok(boom, 'unwrapped concurrent batch() must reject')` | 正对照前提：无 wrapper 的并发 `batch()` 必须真的失败 |
| 2 | `assert.match(boom.reason.message, /cannot start a transaction/)` | 正对照定性：失败原因就是嵌套 BEGIN，不是别的偶发错误 |
| 3 | `assert.deepEqual(wrappedRuns.map(s=>s.status), ['fulfilled','fulfilled'])` | 负对照：同一个并发叠到 wrapper 上必须双双成功 → wrapper 是**起作用的那一层** |
| 4 | `assert.deepEqual(noisy, [], 'no nested transaction / fail-open log line')` | 主 DB 全程 stderr 无 `cannot start a transaction` / `failed open` |
| 5 | `assert.equal(alive.status, 200, 'database still answers…')` | 全链跑完后 DB 仍可服务（不是"侥幸没炸"） |

块 1–2 与块 3 互为正/负对照（"去掉 wrapper 的临时副本 → 复现 transaction 错误并被硬断言抓住"，即 1748 做法）；块 4–5 是对**主 DB**（真跑路径）的硬断言。变异 C 证明块 4 不是摆设。

## 6. V4 整链对照（141 步，新增失败 0、本步 SKIP=0）

同一克隆内先 `git stash`（回到基线测试文件）跑一遍，再 `git stash pop` 跑一遍；逐步记录 rc：

| 指标 | 基线（e43bcab，051 仍门控） | 本刀 | 判定 |
|---|---|---|---|
| 步数 | 141 | 141 | 不变（`package.json` 零改动） |
| 失败步（rc≠0） | 9 | 9 | **新增 0** |
| 失败集合 | `test_gap031_log_fields` `test_gap001_wiring` `test_playground` `test_gap004_mj_admin` `test_gap055_followups` `test_gap057_route_diff.py` `test_gap025_channel_fields` `test_subscription_payment` `test_gap056_data_ops` | **同集合，逐项相同** | `FAIL ⊆ 基线 ∖ {051}` |
| SKIP 步 | 6（049/051/113/121/132 + 119 的 `$GAP_E2E_BASE`） | 5 | −1 = **051 退出 SKIP 集** |
| 051（第 51 步） | rc=0，skip=**1**，0 断言 | rc=0，skip=**0**，20 块 / 95 断言 | 本步 SKIP=0 ✔ |
| 整链墙钟 | 474s | 286s | 反而变快（3 个 `gateOrExit` 的 ECONNREFUSED 重试比 in-process 真跑更耗时） |

说明：1750 报告记录的基线是 `d9055f3` 的 11 红（049/051/077/081/089/113/115/119/121/130/132）；本刀基线是 `e43bcab`，实测 9 红且集合不同（主头已吸收部分修复，gap023/034/013a/038 仍为 SKIP 而非红）。对照一律以**本克隆基线实测**为准，不用他轮数字充数。

## 7. V6 R2 自证 + 文件面

- **diff 面**：`git diff --name-only` → 只有 `tests/test_gap034_token.mjs`；本分支新增仅 `reports/livesteps-051-kickoff.md` + 本报告。`package.json`、`src/**`、`schema.sql`、`tests/fake_d1_node_sqlite.mjs`、`tests/live_gate.mjs` **零改动**（并行 lane 的 gap023 测试面、`src` 类型面均未触碰）
- **无端口/无凭据**：静态扫描 0 命中（§3）；运行期不读 `ADMIN_PASSWORD/BASE`，不触碰 :8787；`worker.fetch(new Request('http://gw.test…'))` 不绑定任何 socket
- **stderr 自证**：正常路径 stderr 仅 2 行，均为 Node 自身 `ExperimentalWarning: SQLite is an experimental feature`（`node:sqlite` 的进程级告警，非 Worker 日志）；Worker 侧通过重定向的 `console.error` 捕获，`errorLog` 中 `cannot start a transaction|failed open` 命中数 **0**（由 R2 块第 4 条硬断言固定）。变异 C 下同一通道抓到 2 行嵌套事务错误 → 通道确证有效，非"没装监听"

---

## 8. 上游对照：`QuantumNous/new-api @185e1e5 controller/token_test.go`（只读单文件，1,017 行）

取法：`curl raw.githubusercontent.com/QuantumNous/new-api/185e1e5/controller/token_test.go`（http=200，42,963 B）；不 clone 大仓。

| 维度 | 上游（go/gin） | 本刀（node/Workers） | 同构性 |
|---|---|---|---|
| 进程模型 | `gin.SetMode(gin.TestMode)`（L85、L126）+ `httptest.NewRecorder()` / `gin.CreateTestContext`（L192–216，请求经 `httptest.NewRequest` L208）——**进程内**，无监听端口 | `worker.fetch(new Request('http://gw.test'+path), env, ctx)`——**进程内**，无 `listen()` | ✔ 一一对应（"构造请求 → 直调 handler → 读响应体"） |
| 数据库 | `gorm.Open(sqlite.Open(fmt.Sprintf("file:%s?mode=memory&cache=shared", …)))`（L90）+ `AutoMigrate(&model.Token{})`（L126），每测试独立 in-memory DB | `createFakeD1()`（`node:sqlite` `:memory:`）+ `DB._exec(schema.sql)` + `applyAuthSchema`，每进程独立 DB | ✔ 同构（内存 SQLite + 一次性迁移/schema） |
| 身份注入 | `ctx.Set("id", userID)`（L215）直接注入用户身份 | 真登录 `POST /api/user/login` 拿 cookie jar（种子用户经 `db.createUser`） | △ 强度更高：本刀走完整会话链路，上游跳过认证层 |
| 覆盖契约 | 列表/搜索/详情/更新的**掩码**（`TestGetAllTokensMasksKeyInResponse` L442、`TestSearchTokensMasksKeyInResponse` L470、`TestGetTokenMasksKeyInResponse` L497、`TestUpdateTokenMasksKeyInResponse` L522）、`/:id/key` 的**归属校验 + 首次返回全量 key**（`TestGetTokenKeyRequiresOwnershipAndReturnsFullKey` L558，含"未授权响应不得泄露 key"）、`allow_user_quota_query` 创建/更新（L592） | 同四项全覆盖：块 4（掩码 + 越权 404）、块 5/6（搜索/`sk-` 全文检索）、块 9（`/:id/key` 本人 200 / 他人 404）、块 19（`allow_user_quota_query` + `cross_group_retry`） | ✔ 同名契约；本刀额外覆盖 `POST /batch/keys`、`/auto-groups`、批量删除与 7 类 `token.*` 审计（上游无同名测试） |
| 事务/并发 | `cache=shared` 单连接内存 DB，go-sqlite3 下 `db.Batch` 不适用；上游以 `db.Create/Find` 逐条为主 | node:sqlite 单连接 + `serialiseBatch()`（对照生产 D1 的连接池语义） | △ 本刀显式补齐了串行化，并用 R2 块证明其必要性 |

结论：051 的进程内形态与上游 `controller/token_test.go` **同构**（gin/httptest/内存 sqlite ≙ worker.fetch/node:sqlite），不存在"必须活体才能验证的契约"；本刀保留的本地增量是更严的认证链路、`/batch/keys` 与审计面。

---

## 9. 风险与遗留（R1/R2）

- R1（静默绿）：`t()` 保留"异常计入 failed"的原语义，**未新增任何 try/catch**；fixture 的登录是裸 `assert`（`login()` 内两处），失败即冒泡（本刀未改 `login()` 一行）。变异 A/C 均 rc=1，证明非假绿。
- R2（串行化）：见 §5.1。051 自身不产生 batch 并发（变异 B 如实登记），但 schema 预热 + 登录 + token 写入路径在 worker 内存在 `batch()` 调用面，故 wrapper 保留为预防层，且其语义由正/负对照硬断言固定。
- 遗留（不在本刀）：`tests/test_gap023_pat_wiring.mjs`（049）与 113/132 仍 SKIP —— 分别属 Q2 合入刀与后续两步；本刀**不合主头**，`FAIL` 集合与主头一致，无回归引入。

## 10. ls-remote 自证

```
$ git ls-remote origin refs/heads/migration/livesteps-051-impl-20261202 refs/heads/migration/colab-20261126
e43bcab1a10ff58e1e81d59b5e26d57dd2edf5ee\trefs/heads/migration/colab-20261126
5abf3dd7b981b2baaf6502923758063d80d192eb\trefs/heads/migration/livesteps-051-impl-20261202
```

- 本刀分支远端实测 `5abf3dd7…`，与本地 `git rev-parse HEAD` 同值；主头仍为 `e43bcab1…`（**未合入**，符合本刀约定：合入下一轮串行）
- 提交序列：`3b1419e`（开工自证）→ `5abf3dd`（本刀内容）；本报告的 ls-remote 段落是其后一次 append-only 提交（见最终 ls-remote 输出）
- 未读 `.git/config`、未输出任何 token/密钥；日志中的 URL 凭据一律以 `://***@` 打码

NEWAPI-LIVESTEPS-051-IMPL-DONE

