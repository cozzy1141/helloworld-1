# newapi · Q2 `gap023` 第 49 步自足化实施（1 文件改写 + 验收 V1–V6）

- 日期：2026-12-02（UTC）
- lane 分支：`migration/q2-gap023-impl-20261202`（自基线切出，**只推本分支**，未合主头、未 force-push）
- 上位清单：`reports/newapi-q2-gap023-scope-20261202.md`（1740 只读审计，`migration/q2-gap023-scope-20261202` @ `58f8029`，437 行）§C5.1/C5.3/C5.5/C5.6
- 改动面：`tests/test_gap023_pat_wiring.mjs` **原地改写**（唯一代码文件）+ 本报告 + 开工检查点
- 末行 marker：唯一一次（见文末）

## 0. 基线、纪律自证

| 项 | 值 | 命令 / 证据 |
|---|---|---|
| 基线（开工实测） | `migration/colab-20261126` = `d9055f3` | `git log --oneline -1` → `d9055f3 docs(merge): disable_parallel 移植合入报告` |
| 独占目录 | `/work/newapi/q2-gap023-impl-20261202`（开工 `ls -d` 实测不存在） | `ls -d q2-gap023-impl-20261202` → 无输出 |
| 取树 | `timeout 300 git clone --depth 1 --filter=tree:0 --no-checkout --single-branch --branch migration/colab-20261126 <repo> q2-gap023-impl-20261202` → `git sparse-checkout set tests reports src` | 全程未用 `blob:none`，未做无界全量 clone/fetch |
| 补树（V4 需要真实链） | `git sparse-checkout disable && git checkout -- .`（链上有步骤读 `scripts/migrate.py`，缺目录会造成**假失败**，见 §4 教训 1） | `ls scripts/migrate.py` → 存在 |
| 90 秒检查点 | commit `6fc86eb` `reports/ckpt-q2-gap023-impl-20261202.txt` → push 成功 → 之后才开工 | ckpt 文件内容含 base/sha/plan/TODO |
| 凭据 | 未输出任何凭据；token 只在进程内内存中（测试自建的假 D1 PAT，非真实 secret），未落盘 | 报告/commit 内无 token 字面量 |
| 活体端口 | 验收全程**未占用** `:8787`、未起 wrangler | V3 反向证明：`BASE=http://127.0.0.1:1` 也绿 |
| 链步数 | `test:unit` = **141 步（不变）**，第 49/50 步归属不变 | 见 §3 V6 |

## 1. 改写内容（照 1740 §C5.1 清单，不自由发挥）

`tests/test_gap023_pat_wiring.mjs`：黑盒 HTTP → **进程内 Worker**。

| # | 改前（`d9055f3`） | 改后 | 依据 |
|---|---|---|---|
| 1 | `import { gateOrExit } from './live_gate.mjs'`；`await gateOrExit(BASE, …)` | **删除**（全文件无 `live_gate` / `gateOrExit`） | 1740 R1 |
| 2 | `const BASE = process.env.BASE \|\| 'http://127.0.0.1:8787'` | 删除；固定 `ORIGIN = 'http://gw.test'` | C5.1 |
| 3 | `ADMIN/DEMO` 取自 `process.env.ADMIN_USER` 等 | 固定测试常量（自建种子，口令与旧默认值一致） | C2.1 L3 |
| 4 | `fetch(BASE + path, ...)` | `worker.fetch(new Request(ORIGIN + path, ...), env, ctx)` | C5.1 |
| 5 | 依赖外部已 seed 的 D1 | `createFakeD1()`（`node:sqlite`）+ `schema.sql` + `applyAuthSchema` + `db.createUser`(`admin` role 10 / `demo` role 1) | C2.1 L2、C5.2 |
| 6 | 无 batch 处理 | `serialiseBatch()` wrapper（本文件内定义，作用于 warm DB 与主 DB） | 1740 **R2** |
| 7 | — | 尾部新增 1 个 `t()`：断言 stderr 无 `cannot start a transaction` / `failed open`，且套件跑完后 DB 仍可应答 | 1740 R2 自证 + §5 |

保留不动的部分：`t()` 计数器、`jar()`/`call()`/`login()`/`issue()` 的形状、末尾 `if (failed) process.exit(1)`、16 个 `t()` 名称与断言文本。**没有** 把断言包 `try/catch` 吞掉（R6 口径）。

## 2. 断言面逐条对照表（65 → 65 + 2）

同一脚本抽取每块 `assert.` 计数（`/tmp/blocks.mjs`，按 `\nawait t(` 切块）：

```
$ node /tmp/blocks.mjs /tmp/base_test.mjs tests/test_gap023_pat_wiring.mjs
## /tmp/base_test.mjs total_assert 65 blocks 16
## tests/test_gap023_pat_wiring.mjs total_assert 67 blocks 17
# 逐块：1:4 2:4 3:3 4:5 5:4 6:3 7:3 8:3 9:5 10:6 11:4 12:4 13:3 14:2 15:3 16:5 —— 两版完全相同
```

| # | `t()` 名称 | 改前 assert | 改后 assert | 迁移方式 |
|---|---|---|---|---|
| 1 | access-token management requires a dashboard session | 4 | 4 | 原样（匿名 401 / PAT 403 session-only ×2） |
| 2 | catalog lists grantable scopes and limits | 4 | 4 | 原样（`max_tokens=20`、`default_expiry_days=30`） |
| 3 | scope dictionary exposes resources | 3 | 3 | 原样 |
| 4 | creation returns the raw token exactly once, scopes normalized | 5 | 5 | 原样（`^pat-[A-Za-z0-9]{44}$`、排序去重、hint 不泄密、`expires_at=0`） |
| 5 | list hides hashes and reports metadata | 4 | 4 | 原样（无 `token`/`token_hash` 键） |
| 6 | PAT authenticates and is tracked | 3 | 3 | 原样（`last_used_at > 0` 真读库） |
| 7 | PAT fails closed on undeclared / session-only routes | 3 | 3 | 原样（DELETE 403 + `/api/user/login` via PAT 403） |
| 8 | scope check enforces the missing scope | 3 | 3 | 原样（`usage:read` 缺失 403） |
| 9 | malformed and unknown tokens are rejected before routing | 5 | 5 | 原样（`pat-short` / 未知 44 字符 / `sk-`） |
| 10 | creation validates name and expiry | 6 | 6 | 原样（NAME/EXPIRY/SCOPE 三类 400） |
| 11 | a non-admin cannot grant itself admin scopes | 4 | 4 | 原样（提升权 403 + 签发禁权 scope 403） |
| 12 | owner can rename and re-scope a token | 4 | 4 | 原样（改名重 scope 即时生效） |
| 13 | deletion is owner-scoped and returns 404 for foreign ids | 3 | 3 | 原样 |
| 14 | a deleted token stops working immediately | 2 | 2 | 原样（`AUTH_TOKEN_INVALID`） |
| 15 | expiring tokens are issued with their expiry | 3 | 3 | 原样（带 `expires_at` 签发 / 无 scope 403） |
| 16 | PAT identity wins over the cookie and never falls back | 5 | 5 | 原样（PAT>cookie、cookie-only 不变、坏 PAT 不回落） |
| **小计** | 16 块 | **65** | **65** | **逐块 1:1，无一条删除或弱化** |
| 17 | serialised batch keeps node:sqlite free of nested transactions | — | **+2** | 新增（R2 自证：stderr 无 nested-tx/fail-open + DB 仍可答） |
| **合计** | 17 块 | 65 | **67** | 只增不减 |

块外的 4 个 assert（`login()` 内 2、`issue()` 内 2）两版完全一致，未计入上表。

## 3. 验收 V1–V6（逐条实测）

### V1 单跑第 49 步：rc=0 且断言全跑

```
$ timeout 120 node tests/test_gap023_pat_wiring.mjs
ok 1 - access-token management requires a dashboard session
...
ok 16 - PAT identity wins over the cookie and never falls back
ok 17 - serialised batch keeps node:sqlite free of nested transactions

17/17 passed
V1_RC=0
```

判据（1740 C5.3）：`rc=0` 且尾行 `N/N passed`、`N ≥ 16` → 实测 `17/17`，`rc=0`。**改前同命令是 `rc=0` + 一行 `SKIP:` + 0 条断言**（假绿），改后是真跑 67 个 assert。

### V2 无 SKIP 通道（核心）

```
$ node tests/test_gap023_pat_wiring.mjs 2>/dev/null | grep -c '^SKIP:'
0
$ grep -c 'gateOrExit\|live_gate\|process\.env\.BASE' tests/test_gap023_pat_wiring.mjs
gate_refs=0
$ grep -c 'SKIP' tests/test_gap023_pat_wiring.mjs
0
```

R1 三连闸：输出无 `SKIP:` 行、源码无门控 import/调用、源码连 `SKIP` 字面量都没有（不存在任何短路出口）。

### V3 死 BASE 也绿（不随环境漂移）

```
$ BASE=http://127.0.0.1:1 timeout 120 node tests/test_gap023_pat_wiring.mjs  → V3_RC=0
$ diff -q /tmp/v1.out /tmp/v3.out   → 输出逐行一致（V3_OUTPUT_IDENTICAL=yes）
```

自足化后 `BASE` 已不被读取，给一个必然 `ECONNREFUSED` 的地址结果与 V1 完全相同。

### V4 整链 `test:unit`：跑过第 49 步、not ok 增量 0

同克隆、同离线环境（无 `:8787`、无 `node_modules`、无 `external/`），**两次各跑一次整链**，唯一差异是把第 49 步换回基线版：

| 项 | 基线（第 49 步 = `d9055f3` 版本） | 改后（本分支） |
|---|---|---|
| 命令 | `timeout 1800 npm run test:unit > /tmp/chain-base.log` | `… > /tmp/chain-new.log` |
| 中止点 | 第 **115** 步 `test_subscription_payment.mjs` | 第 **115** 步（同） |
| 中止原文 | `FATAL :: TypeError: fetch failed`（`test_subscription_payment.mjs:139`） | 同（逐字一致） |
| 整链 rc | **2** | **2** |
| `^not ok` 行数 | **0** | **0** |
| `^SKIP:` 行数 | **3**（gap023 / gap034 / gap013a） | **2**（gap034 / gap013a） |
| `  PASS` 计数 | 125 | 125 |
| `^ok ` 计数 | 285 | 302（+17 = 第 49 步真跑） |
| 日志行数 | 2905 | 2925 |

语义 diff（归一化 PID/`duration_ms`/`Ran N tests in x s`/随机 `task_<hex>` 后取 diff）：

```
$ diff <(filt chain-base.log) <(filt chain-new.log) | grep -c '^[<>]'
1        # 残留 1 行空行（cat -s 挤压所致），实质差异 0 行
```

即：**第 49 步从「1 行 SKIP + 0 断言」变为「17 行 ok」是唯一差异**，链后续步的既有失败名单 **diff 0**，`not ok` 增量 **0**，中止步未前移也未后移（仍 115，与 1740 §C1.4 预测一致）。

### V5 第 50 步不回归

```
$ timeout 180 node tests/test_gap023_access_tokens.mjs
  PASS DELETE /legacy is session-only and cleans a legacy column when present
10/10 passed
V5_RC=0
```

`tests/test_gap023_access_tokens.mjs:97` 的存在性断言（读 `tests/test_gap023_pat_wiring.mjs` 且 `length > 100`）仍成立：**文件名保留、文件仍被链引用**。

### V6 改动面（只含该测试文件 + reports；package.json 零改动）

```
$ git diff --name-only d9055f3 HEAD
reports/ckpt-q2-gap023-impl-20261202.txt
tests/test_gap023_pat_wiring.mjs
$ git diff d9055f3 HEAD -- package.json | wc -l
0
$ node -e '…package.json.scripts["test:unit"].split("&&")…'  → steps 141 / 49 = pat_wiring / 50 = access_tokens
$ git diff --name-only d9055f3 HEAD -- src | wc -l   → 0（未改 src/**）
```

## 4. R1 / R2 处置自证

**R1（忘删门控 → 永久静默绿）**：门控与 `SKIP` 出口整段删除，三处 grep 全 0（§V2）。另加一条结构性证据：改前跑法 A 是「rc=0、0 断言」，改后 rc=0 但 67 断言全跑 —— 若门控残留，本机（无活体）不可能出现 17 条 `ok`。

**R2（`node:sqlite` 单连接 batch 嵌套）**：本文件新增 `serialiseBatch()`，对 warm DB 与主 DB 都生效。**反证实验**（临时副本 `tests/.r2_probe.mjs`，跑完即删，未进仓）：

```
$ sed 's/const DB = serialiseBatch(createFakeD1());/const DB = createFakeD1();/' … > tests/.r2_probe.mjs
$ node .r2_probe.mjs
ensure auth/billing schema failed Error: cannot start a transaction within a transaction
17/17 passed          ← 无 wrapper 时：报错被 fail-open 吞掉，套件仍是「绿」
$ rm -f tests/.r2_probe.mjs
```

有 wrapper 的正常运行时该串出现次数 **0**，且第 17 个 `t()` 把「stderr 无 `cannot start a transaction` / `failed open`」+ 「DB 跑完整套件后仍可应答」变成**硬断言**，R2 不再靠人眼。

## 5. 教训与偏差记录（据实）

1. **稀疏检出漏目录会造出假失败**：首轮基线整链因 sparse 只含 `tests,reports,src`，链中读 `scripts/migrate.py` 的步骤（实测尾部为 `GAP-031 unit: 6 passed, 6 failed`，全部 `ENOENT: … scripts/migrate.py`）报错，整链 rc=1 且**与代码无关**。按 1740 的做法 `git sparse-checkout disable && git checkout -- .`（本仓小）后，基线整链回到 1740 记载的「中止于第 115 步」，两次日志才可同口径对比。→ V4 的两次数据均在整树检出后取得。
2. 未使用 `blob:none`、未全量 clone；shallow+tree:0 补树为按需取 blob（一次性，非无界 fetch）。
3. 与 1731（Q1 `sql.js` 实施）零交集：本刀只碰 `tests/test_gap023_pat_wiring.mjs` 与 `reports/**`，`package.json` / `src/**` diff 均为 0（§V6）。
4. 断言面只增不减：16 块 65 条逐块 1:1（§2），另加 1 块 2 条 R2 自证；无一条被删除、改写为弱断言或包进 `catch`。与 1740 清单无冲突项，故未报 PARTIAL。

## 6. 边界与未做项

- 未改 `src/**`、`package.json`、`wrangler.toml`、`schema.sql`、其余 `tests/**`；未合主头；只推 `migration/q2-gap023-impl-20261202`。
- 未起 `wrangler dev`、未写任何真实 D1、未部署；全部数据库为进程内 `:memory:` 假 D1。
- 未输出任何凭据/token 字面量；测试内 PAT 为运行期随机生成，仅存内存。
- 本报告是唯一新增文档（+  §0 的开工检查点），克隆目录 `/work/newapi/q2-gap023-impl-20261202` 在 push 后 `rm -rf`。
- CANNOT-TELL（沿用 1740 口径）：链第 116–141 步的真实语义本机未验证（整链仍在第 115 步中止，属 115/130 的另一类依赖，非本刀范围）。

NEWAPI-Q2-GAP023-IMPL-DONE
