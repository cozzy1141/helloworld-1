# 活体步 113 进程内自足化实施 — `tests/test_gap013a_wiring.mjs`

- 分支：`migration/livesteps-113-impl-20261202`（自 `migration/colab-20261126 @ 00fdaea` 切出，**不合主头**，合入留给下一轮串行）
- 基线实测：`git ls-remote origin refs/heads/migration/colab-20261126` → `00fdaeae320952ff893977e3e45aec1a0f3615d6`，与任务书给定 `00fdaeae` 一致 → **无前移漂移**
- 开工自证：`9892fe7 chore(livesteps-113): kickoff self-attestation — 2026-12-01T22:00:04Z baseline 00fdaea`（已 push，先于任何代码改动）
- 取树：既有 `tree:0` 部分克隆（`remote.origin.partialclonefilter=tree:0`、promisor=true）+ sparse-checkout，无 `blob:none`、无全量 clone、未用 `git show <ref>:<path>` 读文件（基线原文用 `git cat-file -p 00fdaea:tests/test_gap013a_wiring.mjs` 落 `/tmp` 比对）
- 依据：1750 范围审计 `migration/livesteps-scope-20261202 @ 7c6aec1d`，`reports/newapi-livesteps-scope-20261202.md` §1.2 / §2.2 / §3.3 / §5 / §7.3 / §7.4 / §7.5；先例 1765（051，`migration/livesteps-051-impl-20261202 @ 134935c7`）
- 触及文件面：`tests/test_gap013a_wiring.mjs` + `reports/**`（`src/**`、`package.json`、`tests/live_gate.mjs`、`tests/fake_d1_node_sqlite.mjs` **零改动**；`git diff --stat` = 1 file changed, +116 / −12）

### 0.1 共享工作树污染与隔离（必须登记）

`/work/newapi` 是**多 lane 共用工作树**：本刀实施期间（22:08 / 22:10 UTC）另有 lane 在该树上 `git checkout -B` 切走 `migration/ssrf-baseurl-verify-20261202`、`migration/livesteps-132-verify-20261202`。因此：

1. 首次在共享树上取得的证据（V1/V2/V3 与两轮整链）**全部作废重测**；
2. 最终证据在独立 worktree `/work/wt113`（`git worktree add --no-checkout /work/wt113 migration/livesteps-113-impl-20261202` + `sparse-checkout set --cone tests src reports scripts`，`node_modules` 软链）内采集，期间该树无第二方写入；
3. 共享树上本刀残留（`M tests/test_gap013a_wiring.mjs`、暂存的审计报告副本）已清理：测试文件 `git checkout --` 复原、报告副本移出仓库，现 `git status` 只剩他方产物（`.pi/`、`tmp/`）。

---

## 1. 改写要点

`tests/test_gap013a_wiring.mjs`：**266 行 → 370 行**（`git diff --numstat` = 116 / 12，单文件 7 个 diff 段）。

| 类别 | 内容 |
|---|---|
| 删除 | `import { gateOrExit } from './live_gate.mjs'`（原 L19）；`BASE = process.env.BASE \|\| 127.0.0.1:8787`（L21）；`ADMIN/DEMO` 的 `process.env.*` 读取（L22–L23）；`await gateOrExit(BASE, …)`（L25） |
| 替换 | 唯一出网点 `fetch(BASE + path, {…redirect…})`（原 L52）→ `worker.fetch(new Request(ORIGIN + path, {…redirect…}), env, ctx)`。`redirect:'manual'` 原样透传（in-process 天然不跟随重定向，属安全冗余）；`call(method, path, {body, session, headers, redirect})` 签名与 `jar()`/`login()`/`t()` 一字未改 → 7 块 59 条断言行零改动 |
| 新增 fixture | import 10 行（`worker`/`db`/`hashPassword`/`applyAuthSchema`/`ensureBillingSchema` + `fs`/`path`/`url` 三件 + `createFakeD1`）+ `SCHEMA/SECRET/ORIGIN/ctx` 4 行 + `serialiseBatch()` 10 行（从 051 原样抄）+ stderr 捕获 3 行 + `DB/_exec/env` 3 行 + `applyAuthSchema`/`ensureBillingSchema` 2 行 + `redemptions('WELCOME-2026', 500000, status=1)` 一行 `_exec` + 两枚种子用户 6 行 + 惰性 schema 预热 4 行 |
| 种子 | `users` 两行：`admin` role 10 quota 50,000,000；`demo` role 1 quota 500,000（同 `scripts/seed.py` L44/L46 口径，admin 额度 ≥ 500,000 满足 §7.3 要求）。`aff_code` 用 `G013ADMIN`/`G013DEMO` 合成值，密码为文件内合成常量（不读 env）。`redemptions` 一行与 `scripts/seed.py` L53 同形（`WELCOME-2026` / 500000 / status 1） |
| 密钥 | `JWT_SECRET = 'dev-only-insecure-secret-change-me'`（合成值，不读 env、不入库） |
| 顺序敏感保留 | 未在 fixture 里提前确认合规（否则 L109 的 403 用例语义变化）；合规确认 → 计划 → 余额支付 → 金额预览 的执行序原样保留 |
| 一处刻意偏离（已登记） | 新增 `import { ensureBillingSchema } from '../src/billing/schema.js'`。原因：订阅/订单 7 张表不在 `schema.sql`，由 `src/index.js` 的 per-isolate 单例（`authSchemaOnce` + `billing/schema.js` 的 10s `ensured`）惰性创建；预热那次 `worker.fetch` 已把该 promise 花在 throwaway 绑定上，故主库必须先自建一次 DDL。**只取 DDL 函数，未 import 任何 billing handler**，文件头注释已同步改写（`dispatch` 断裂仍然可见）。 |

### 1.1 块/断言计数（增减逐条登记）

| 项 | 改写前 | 改写后 | 说明 |
|---|---|---|---|
| `await t(` 块 | 7 | **8** | +1 = R2 自证块（任务第 1 条第 3 项要求），无其他增减 |
| `assert.` 调用点 | 59 | **64** | +5 全部落在新 R2 块内（逐条见 §6）；**原 7 块 59 条零改动**（机检见 V1） |
| 顶层块外断言 | 4（`login()` 内 2 条 × admin/demo 两次调用） | 4 | `login()` 与两行顶层 `await login(...)` 逐字节未动（V1 机检 2） |

---

## V1 断言等价（机检 + 真跑全绿）

真跑（独立 worktree）：

```
$ node tests/test_gap013a_wiring.mjs
ok 1 - third-party billing routes are dispatched (never 404)
ok 2 - payment_compliance keeps the admin gate and unlocks the first batch
ok 3 - admin creates a plan, users see only enabled plans
ok 4 - balance purchase deducts exactly the charged quota
ok 5 - amount previews answer through billing (success envelope, not 404)
ok 6 - top-up history + admin order list are wired
ok 7 - POST /api/user/topup stays in handleUser (redemption) and options stay admin
ok 8 - R2: serialised batch keeps node:sqlite free of nested transactions

8/8 passed            rc=0   (real 5.9s / chain 内 3.2s)
```

机检（基线 = `git cat-file -p 00fdaea:tests/test_gap013a_wiring.mjs` → `/tmp/base_113.mjs`）：

| 机检项 | 区间 | 结果 |
|---|---|---|
| ① 7 块断言区间逐字节 | `await t('third-party billing routes` → `if (probePlanId) {` | **byte-identical: True（9,826 B = 9,826 B，sha256 前缀 `03c52cd6626893bd`）** |
| ② 顶层块外（`isOk` + 两次 `login()`） | `const isOk =` → `await t('third-party` | 逐字节相等 True（451 B） |
| ③ 善后块（`probePlanId` 关闭 / `probePlanId` 清理逻辑保留） | `if (probePlanId) {` → R2 块 | 逐字节相等 True（155 B） |
| ④ 辅助函数 `t()` / `jar()` / `login()` | 各函数体 | 3/3 逐字节相等 |
| ⑤ `call()` | 函数体 | **仅 2 类改动**：`fetch(BASE+path)` → `worker.fetch(new Request(ORIGIN+path), env, ctx)`；+2 行说明注释。共 6 个 diff 行（−1 / +5） |

diff 内容 = 门控删除（−8 行）+ 传输层替换（1 行 + 2 行注释）+ fixture/预热/种子/R2（+104 行）+ 文件头注释改写（+4 / −4）。**零断言行改动**。

---

## V2 自足（无 env、无 SKIP）

| 调用（worktree 内） | rc | `SKIP` 行 | 块数 | 尾部 |
|---|---|---|---|---|
| `env -u BASE -u ADMIN_USER -u ADMIN_PASSWORD -u DEMO_USER -u DEMO_PASSWORD node tests/test_gap013a_wiring.mjs` | 0 | **0** | 8/8 | `8/8 passed` |
| `BASE=http://127.0.0.1:1 node …` | 0 | **0** | 8/8 | `8/8 passed` |
| `BASE=http://127.0.0.1:59998 node …` | 0 | **0** | 8/8 | `8/8 passed` |

静态度量（对目标文件，全部计 0）：

```
grep -cE "process\.env|127\.0\.0\.1|localhost|gateOrExit|live_gate|SKIP" tests/test_gap013a_wiring.mjs   → 0
grep -n "fetch(" tests/test_gap013a_wiring.mjs → 3 命中，全部 worker.fetch（文件头注释 1 + 预热 1 + call() 1）
```

三态输出**逐行全等**（各 10 行，含 8 个 `ok` 与尾部计数行）：

```
$ diff <(env -u BASE …) <(BASE=http://127.0.0.1:1 …)        → IDENTICAL（10 行）
$ diff <(env -u BASE …) <(BASE=http://127.0.0.1:59998 …)    → IDENTICAL（10 行）
```

即三条互不相同的 `BASE` 给出同一份输出且都无 `SKIP` → 门控已死，`BASE` 已成为纯噪声环境变量。

---

## V3 门控已死 + 变异必红（反假绿）

| 变异 | 手法 | 结果 |
|---|---|---|
| **M1（必红，已达成）** | 把 R2 核心断言 `assert.equal(quotaBefore - Number(after…quota), Number(paid…charged_quota))` 改成 `assert.notEqual(...)`（余额差额必须精确等于 `charged_quota`） | **rc=1**，`not ok 4 - balance purchase deducts exactly the charged quota`，`7/8 passed`；恢复后 `8/8` |
| M2（补充负结果，登记） | 把 `const DB = serialiseBatch(createFakeD1())` 改成 `createFakeD1()`（摘掉串行化） | rc=0 / 8/8 —— **不红**。原因已实测：见 §6 的重叠探针 `OVERLAP_PROBE max=1`（本套件全程 `batch()` 最大并发度 = 1，本就不触发嵌套 BEGIN）→ 串行化 wrapper 在本套件属**防御性冗余**，非本套件绿的充分条件；R2 的真正证据是 §6 的机制自证 + stderr 阴性对照 |

恢复校验：变异后均以 `cp` 回滚并 `cmp` 确认与原实施文件逐字节一致（`SAME`），再进入下一项。

---

## V4 整链增量 0（141 步，同一 head 前后对照）

两轮均在独立 worktree `/work/wt113` 内以 `package.json scripts.test:unit` 原文逐步执行（`/tmp/run_chain_wt.mjs`，`split('&&')` 141 段，逐段独立进程 + 300s 上限）：

| 轮次 | 被测 113 | STEPS | FAILRC | FAIL SET | 113 段 | SKIP 段 |
|---|---|---|---|---|---|---|
| 基线（`git cat-file` 原文回填） | 改写前 | **141** | 4 | `[77, 81, 89, 115]` | `113 rc=0 notok=0 skip=1 0.9s` | 113 / 119 / 121 / 132 |
| 实施后 | 改写后 | **141** | 4 | `[77, 81, 89, 115]` | `113 rc=0 notok=0 skip=0 3.2s` | 119 / 121 / 132 |

- **FAIL SET 完全相等 → 零新增失败**；`NOTOK_TOTAL=0`；步数 141 不变；`package.json` 零改动（`git diff --stat` 只有测试文件）。
- 步 113 由「`skip=1`、断言 0 条执行」变为「`skip=0`、8 块 64 断言全执行且全绿」。
- 整链耗时 128s → 198s（**+70s**）。范围审计 §3.3/§7.5 预估 +50s，实测偏高（PBKDF2 两次哈希 + billing 惰性 DDL + 订阅/订单事务），属**预期增量，非回归**。SKIP 由 4 段降为 3 段（剩 119/121 真 e2e，132 属独立任务）。
- 结论：`FAIL ⊆ 基线 ∖ {113}` 成立（113 本就在基线中 rc=0，此处为「由遮蔽绿变真绿」），且**本步 SKIP 计数 = 0**。

---

## V5 无端口 / 无凭据（网络面为零）

| 证据 | 命令 | 结果 |
|---|---|---|
| 无监听端口 | 跑套件前后 `ss -ltn \| wc -l` | 14 → 14（**零新增监听**；宿主其余 14 条为他 lane/Colab 自带） |
| 无出网（强证据） | `node --import /tmp/no_net.mjs tests/test_gap013a_wiring.mjs`，其中 `globalThis.fetch = () => { throw … }` | **rc=0，8/8 passed** —— 全套件从未调用全局 `fetch()`，即零出网 |
| 不读凭据/不指端口 | 静态 grep（同 V2） | `process.env`/`127.0.0.1`/`localhost`/`gateOrExit`/`live_gate`/`SKIP` **0 命中**；无 `:8787` 出现 |
| 未落 local | 无 wrangler/workerd 进程、无 `.wrangler/` 写入 | 全部请求经 `worker.fetch()` 进程内直调 |

---

## V6 R2 自证块 + stderr 阴性对照

新块（`ok 8`，5 条断言，逐条）：

1. `assert.ok(boom, 'unwrapped concurrent batch() must reject')` —— 裸 `createFakeD1()` 并发两次 `batch()` 必有一侧 reject；
2. `assert.match(String(boom.reason?.message), /cannot start a transaction/)` —— 失败原因必须是嵌套事务（证明机制真实存在，不是环境巧合）；
3. `assert.deepEqual(wrappedRuns.map(s => s.status), ['fulfilled','fulfilled'], 'the wrapper serialises the same overlap')` —— `serialiseBatch()` 包过的同一重叠必须双双 settle；
4. `assert.deepEqual(noisy, [], 'no nested transaction / fail-open log line')` —— 全程捕获的 Worker stderr 中 `cannot start a transaction` / `failed open` 计数为 **0**（捕获在**任何请求之前**安装，覆盖预热、DDL、种子与全套件）；
5. `assert.equal(alive.status, 200, 'database still answers after the whole suite')` —— 善后（probe 计划置停）之后主库仍可用（`GET /api/user/self` 200）。

stderr 实测：整套件仅 2 行，均为 Node 的

```
(node:XXXXX) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created.)
```

即 **Worker 自身 0 行**、嵌套事务 0 行、fail-open 0 行（与范围审计 §3.3「stderr 0 行」同口径；`node:sqlite` 警告是 Node 22 运行时告警，非 Worker 输出）。

补充证据（§V3 M2 的解释）：把 `DB` 换成未包装的 `createFakeD1()` 并插桩统计 `batch()` 并发度 →

```
OVERLAP_PROBE max=1     （全程 batch 最大重叠 1）
```

→ 本套件不产生 `batch()` 重叠，wrapper 是防御性的；留它是为了与 051/132 同构并防未来新增并发写入回归。

---

## 2. 验收自检（对任务书 V1–V6 逐项）

| 判据 | 要求 | 实测 | 结论 |
|---|---|---|---|
| V1 断言等价 | 块 7 / 断言 59 不动，diff 只含三类 | 7 块区间 9,826 B 逐字节相等；59 → 64（+5 全在新 R2 块）；diff +116/−12 | PASS |
| V2 自足 | 无 env 也 rc=0、无 `SKIP` | 三态均 rc=0 / 8/8 / SKIP=0，静态 grep 0 命中 | PASS |
| V3 死端口三态 + 变异必红 | 死端口仍绿；≥1 处变异变红 | :1 / :59998 / 无 BASE 输出逐行全等；M1 → rc=1 `not ok 4` | PASS |
| V4 整链 141 段零新增失败 | FAIL 集合不增 | 前后 FAIL SET 均 `[77,81,89,115]`；步数 141；113 段 skip 1→0 | PASS |
| V5 无端口/无凭据 | 不监听、不读 env | 监听 14→14；`fetch` 被 stub 成抛异常仍 8/8；grep 0 | PASS |
| V6 R2 自证 | 捕获 stderr、断无嵌套事务/fail-open | `ok 8` 5 条断言全过；Worker stderr 0 行 | PASS |

未做/不做（明确排除）：不改 `src/**`、不改 `package.json`、不改 `tests/live_gate.mjs`、不抽公共 helper、不合主头、不部署、不写真实 D1、不写任何密钥。

## 3. 残留与移交

- R1 静默绿：转换后无 `BASE`/`gateOrExit`/`SKIP` 任何路径，`t()` 异常一律计入 `failed`；fixture 未用 `try/catch` 包裹 `login()`（顶层裸 `assert` 保留），合规/建计划失败会冒泡。
- R2 单连接：见 §6；本套件实测无 `batch()` 重叠，wrapper 为同构防御。
- 时间：整链 +70s（128s → 198s），需在合入轮次接受。
- 合入顺序：051 已入主头（`00fdaea`），132 在跑；本分支须**排在 132 之后**串行合入，合入时只需 `tests/test_gap013a_wiring.mjs` 一个文件面。

分支头提交见 `git log -1 migration/livesteps-113-impl-20261202`（实施提交 + 本报告共同落定）。

NEWAPI-LIVESTEPS-113-IMPL-DONE
