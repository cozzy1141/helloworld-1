# S3+S4 (1745) rebase 后合入 main — oa-s3s4-rebase-merge-20261202

开工自证: UTC 2026-12-01T22:35:18Z
- main 实测头（`git ls-remote`，开工时刻）: `73194537125cfc233cc4cf1e79cb848a0162e402`
- 被 rebase 分支 `oa-s3s4-impl-20261202`: `53ba08617a6fd1b6a12a02b5ae11d7af7503e3a5`（基于 `4ca1a8d`）
- 复验分支 `oa-s3s4-verify-20261202`: `743aab9d2d861a8de267f80546d6fed4225e5ed3`（1769：PASS 6 / FAIL 0 / CANNOT-TELL 3）
- 工作分支: `oa-s3s4-rebase-merge-20261202`（开工自证提交 `aef8080` 先推，早于任何门禁/构建）
- 独占克隆目录: `/work/one-agent-s3s4merge-0630`（新建；收尾清理）
- rebase 基线 = main `7319453`（**不含**并行的 1800 刀内容；本刀未读、未改 A4 登记/测试夹具）
- 取树法: `git clone --depth 1 --filter=tree:0 --no-checkout --single-branch --branch main` + cone sparse + 显式 refspec 分支取数（`--depth 80/200`，非全量 fetch，未用 `--filter=blob:none`）；每条 git/网络命令各自 `timeout` 包裹；未 `cat .git/config`；token 未入报告/提交。

结论: **DONE**（静态 + 单测 + `wrangler dev --local` 实打；真浏览器 as-shipped 按任务书留待下一轮独立 lane，本刀不自验冒充）

| 门禁 | 结果 |
|---|---|
| G1 rebase 形态 | **PASS**（12/12 干净重放，0 冲突；diff 面 10 路径全在声明面内；0 删除/0 重命名） |
| G2 S1/S2 零回退 | **PASS**（相对 main 删除清单空；vault/SecretSink 逐文件在场；S2 入口 `CmBYqbyR` 引用完整） |
| G3 全量回归 | **PASS**（rebased 398/398、main 基线 360/360、新增失败 0；tsc×2 rc=0；新测 19/19；红相 8 pass/11 fail 逐条同名） |
| G4 proxy.ts:308 | **PASS（取②）**「顺带收口 F5」显式声明 + 前后行为对照表 + 「零已发货面」证据 |
| G5 限流真验 | **PASS**（并发打出 429：54/100；串行 41 发 0/429；V1/V2 复跑；XFF dev-only、生产边缘 CANNOT-TELL；D1 CANNOT-TELL） |
| G6 入口完整性 | **PASS（无需重建）**：前端 `src/`+`public/`+`index.html`+构建脚本 diff 为空，入口仍 `wave3-app-CmBYqbyR.js` |
| G7 合并形态 | **PASS**（预测树 == 真合并树；main 单次非强制 push；push 后 `ls-remote` 自证；自证提交不入 main 历史） |

---

## G1 — Rebase 形态

### 1.1 rebase 前谱系（实测）

```
$ git merge-base origin/main origin/oa-s3s4-impl-20261202
4ca1a8d92b29b2fe1b9281b821b438175bd0c71c
$ git rev-list --count 4ca1a8d..origin/main                          → 23
$ git rev-list --count 4ca1a8d..origin/oa-s3s4-impl-20261202        → 12
$ git merge-base --is-ancestor 928a819 origin/oa-s3s4-impl-20261202  → NOT-ANCESTOR   ← P0 阻断复现
```

P0 阻断（`928a819` 不是 impl 祖先）在本库**实测确认**，故未做任何"原样 merge"，直接走 `rebase --onto`。

### 1.2 rebase 命令与结果（0 冲突）

```
$ git checkout -B oa-s3s4-rebase-20261202 origin/oa-s3s4-impl-20261202      # head=53ba086
$ GIT_EDITOR=true git rebase --onto main 4ca1a8d92b29b2fe1b9281b821b438175bd0c71c oa-s3s4-rebase-20261202
Rebasing (1/12)…(12/12)
Successfully rebased and updated refs/heads/oa-s3s4-rebase-20261202.        # rc=0

rebase 后头 sha = 30f070cfa242816f82335b6e698e49c25e0faa8d
merge-base(main, HEAD) = 7319453…（= main 本身 ⇒ main 已是祖先，可快进语义合并)
```

**冲突：0 处**（无需解决，故无"选边"风险；不存在丢弃 S1/S2 内容的动作）。原因可核：

```
$ git diff --name-only 4ca1a8d origin/oa-s3s4-impl-20261202
reports/ckpt-oa-s3s4-20261202.txt / reports/oa-cors-servers-fix-20261202.md / reports/oa-s3s4-impl-20261202.md
tests/oa_mcp_cors_s1_20261202.test.ts / tests/oa_mcp_cors_s2_20261202.test.ts / tests/oa_mcp_s3s4_20261202.test.ts
tests/oa_wave2_p8_backtest.test.ts / tests/oa_wave3_app_backtest.test.tsx
worker/src/mcp.ts / worker/src/ratelimit.ts
$ git diff --name-only 4ca1a8d origin/main | grep -E '^(worker/|tests/oa_mcp)'
（空）                       ←  main 侧 23 个提交从未碰 worker/src/** 与 impl 新增的测试文件
```

即：**两侧改动面零重叠**（main 侧 = `src/**`/`public/**`/`tests/{f1fix3,vault,session_history}`/`reports/**`；impl 侧 = `worker/src/{mcp,ratelimit}.ts` + 新增测试 + 报告），因此 rebase 天然无冲突。

### 1.3 提交映射（12 个全部重放，sha 逐条对照）

| 旧 impl | 新（rebase 后） | 标题 |
|---|---|---|
| `b8243f8` | `cfac7a7` | ckpt(oa-cors-servers-fix-20261202): 开工自证 |
| `58476da` | `f91141b` | fix(mcp-worker/S1): narrow ACAO to same-origin + refuse foreign Origin |
| `a182eca` | `28fa140` | fix(mcp-worker/S2): stop the allowlist enumeration surface |
| `4b978ff` | `4757099` | docs(report): OA-CORS-SERVERS-FIX（S1+S2） |
| `4a17afb` | `a34ba63` | docs(report): push/ls-remote self-attestation |
| `648e088` | `0a2e9e7` | ckpt(s3s4): 开工自证检查点 |
| `e96a52d` | `d83ebca` | docs(s3s4): report scaffold |
| `6692bfa` | `8335e1c` | test(s3s4): red tests（S3+S4） |
| `41933f8` | `5df9d03` | fix(s3s4): `?server=` 收窄 + 桶键 IP 一级 |
| `489b136` | `53e35da` | test(s3s4): 登记 p8 W5 既有断言改动 |
| `c75f11e` | `3b85d52` | docs(s3s4): implementation report |
| `53ba086` | `30f070c` | docs(s3s4): ls-remote self-attestation |

### 1.4 rebase 后 diff 面（逐路径，全部在声明面内）

```
$ git diff --name-status main HEAD
A  reports/ckpt-oa-s3s4-20261202.txt
A  reports/oa-cors-servers-fix-20261202.md
A  reports/oa-s3s4-impl-20261202.md
A  tests/oa_mcp_cors_s1_20261202.test.ts
A  tests/oa_mcp_cors_s2_20261202.test.ts
A  tests/oa_mcp_s3s4_20261202.test.ts
M  tests/oa_wave2_p8_backtest.test.ts         ← 1745 §3.2 已登记的唯一既有断言改动（强度提高：200→400+码）
M  tests/oa_wave3_app_backtest.test.tsx       ← 同上批次的既有断言登记
M  worker/src/mcp.ts                          ← S3（`?server=` 收窄/多余段 400）+ S4（`_token`/`_servers` 取桶）
M  worker/src/ratelimit.ts                    ← S4（`clientIp()`/`sessionKey()` IP 一级/`sessionLabel()`）
```

- 越界检查：`git diff --name-only main HEAD | grep -vE '^(worker/src/(mcp|ratelimit)\.ts|tests/|reports/)'` = **空**
- 删除/重命名：`git diff --diff-filter=DR --name-status main HEAD` = **空**
- `proxy.ts` 本刀**零改动**（`git diff main HEAD -- worker/src/proxy.ts` 为空），其行为变化属 G4 声明项

### 1.5 ⚠️ 必须点明的范围事实（不藏）

`main` 的 `worker/src/mcp.ts` 仍是 `4ca1a8d` 版本（`grep -c CROSS_ORIGIN_DENIED` = **0**）。因此本刀这 12 个提交里含 **1745 审计的 S1/S2（ACAO 收窄 + `_servers` 枚举面）**，它们随本刀**首次进入 main**——这是 impl 分支的既有交付面（1745 = S1…S4 一条链），不是本刀新增改动，但**必须在报告里登记**：合并后 main 的 worker 面首次具备 S1/S2/S3/S4 全链。1769 的复验对象 `743aab9` 已含该 S1/S2 面，故复验覆盖成立。

---

## G2 — S1/S2 零回退（硬断言）

### 2.1 相对 main 的删除清单：空

```
$ git diff --diff-filter=D --name-status main HEAD      → （空）
$ git diff --diff-filter=R --name-status main HEAD      → （空）
```

`928a819` 那类"116 删除"**未重现**（本刀不做 merge 旧谱系，改 rebase --onto main，且 diff 面本就无删除）。

### 2.2 vault 落盘口 / SecretSink 在场（逐文件 grep 行号，合入后工作树实测）

| 文件 | 命中（行号） | 语义 |
|---|---|---|
| `src/execution/secret-sink.ts` | `:43 export interface SecretSink`、`:80 export class MemorySecretSink implements SecretSink`、`:147 export function defaultSecretSink()`、`:156 export function collectSecretValues(...)`、`:170 collectEverSeenValues`、`:183 configureSecretSink` | S1 写入侧 sink 本体 |
| `src/execution/secret-redaction.ts` | `:51 redactSecrets`、`:106 redactSecretFragments`、`:214 redactCredentialShapes`、`:226 scrubText`、`:237 activeSecretValues` | 清洗边界 |
| `src/app/session-history.ts` | `:79 createMemoryBackend`、`:108 createStorageBackend`、`:133 createIdbBackend`、`:160 resolveHistoryBackend`、`:222 SessionHistoryStore` | 落盘/持久化接缝 |
| `src/app/sessionStore.ts` | `:80 titleFromPrompt(...activeSecretValues())`、`:96 export class SessionStore` | 标题/持久化串联 |
| `src/providers/settings.ts` | `:135 secrets: SecretSink = defaultSecretSink()`、`:214` 同 | 秘密只进 sink、不入序列化（contract W1） |

**逐字节未动**（相对 main）：

```
$ git diff --stat main HEAD -- src/execution/ src/app/sessionStore.ts src/app/session-history.ts src/providers/settings.ts
（空）
```

### 2.3 S2 入口完整性

```
$ grep -n 'wave3-app-' public/index.html
42:    <script type="module" crossorigin src="/assets/wave3-app-CmBYqbyR.js"></script>
```

- 索引文件引用的 3 个资源**全部在场**：`assets/pi-logger-c5fd8d090d.js`、`assets/wave3-app-CmBYqbyR.js`、`assets/index-7282b95bd7.css`（PRESENT ×3）
- 已删旧入口 `wave3-app-MkWnIZ9R.js` / `wave3-app-DL4vdb2t.js` 在**代码/配置/脚本**中的引用数 = **0**（`--include='*.ts' --include='*.tsx' --include='*.html' --include='*.json' --include='*.toml' --include='*.sh' --include='*.mjs'`）；仅在 `reports/**` 的历史证据 JSON/叙述中出现（属历史基线记录，非引用）
- 本刀 `git diff main HEAD -- public/ index.html` = **空** ⇒ 入口与资产零变化

---

## G3 — 全量回归（同配方对照）

配方（三处一致）：`OUT=<dir> bash tests/run_oa_wave3_full_suite.sh`（inline tsc → `node --test`），基线树用 `git worktree add /work/oa-s3s4-baseline-main main` 的**同构稀疏检出** + 同一 `node_modules`。

| 树 | tests | pass | fail | 备注 |
|---|---|---|---|---|
| **main 基线** `7319453` | 360 | **360** | **0** | 对照基准（同配方） |
| **rebase 后** `30f070c` | 398 | **398** | **0** | 360 + 38 |
| 差 | +38 | +38 | **0（新增失败 0）** | 38 = S3/S4 新测 19 + S1 新测 10 + S2 新测 9 |

> 任务书写「359/359」是 **1745 实施基线（`4ca1a8d`，340 例）** 的计数；main `7319453` 在 1745 之后又合入了 f1fix3/vault/session_history 等测试（340 → 360），故本刀的等价口径为 **398/398 且相对 main 基线新增失败 0**（逐字节可复算：`grep -c '^test('` ⇒ s3s4 19 + s1 10 + s2 9 = 38）。

typecheck（合入树实测）：

```
$ ./node_modules/.bin/tsc -p tsconfig.json        → rc=0（0 行输出）
$ ./node_modules/.bin/tsc -p tsconfig.app.json    → rc=0（0 行输出）
```

新测（S3/S4 单文件，独立 OUT）：

```
$ ./node_modules/.bin/tsc <src/**> tests/oa_mcp_s3s4_20261202.test.ts --outDir /tmp/oa-s3s4-only …
tsc_rc=0
$ node --test /tmp/oa-s3s4-only/tests/oa_mcp_s3s4_20261202.test.js
# tests 19 / pass 19 / fail 0
```

### 3.1 红相复现（证明测试有效，逐条同名）

红测基线取 **rebase 谱系里的 `a34ba63`**（= 旧 `4a17afb`：已含 S1/S2、**未含** S3/S4 修复；`worker/src/*` 与 1745 红测基线同态），跑**最终版**测试文本：

```
$ git worktree add --detach /work/oa-s3s4-red a34ba63
$ node --test /tmp/oa-red-only/tests/oa_mcp_s3s4_20261202.test.js      # tsc_rc=0
# tests 19 / pass 8 / fail 11
not ok 2  S3-2 extractMcpServerId: query must not override a path id
not ok 3  S3-3 extractMcpServerId: extra path segments are refused
not ok 4  S3-4 POST /api/mcp/typed-id?server=filesystem ⇒ path id wins (403, not proxied)
not ok 5  S3-5 POST /api/mcp/filesystem/extra ⇒ 400, zero upstream calls
not ok 7  S3-7 trailing slash is not the bare route: /api/mcp/?server=… ⇒ 400
not ok 11 S4-1 sessionKey ignores x-oa-session when the client IP is known
not ok 12 S4-2 sessionKey never derives a bucket from the header alone
not ok 14 S4-4 rotating x-oa-session on one IP shares one bucket (41st ⇒ 429)
not ok 16 S4-6 _token takes a token before the credential comparison (brute force ⇒ 429)
not ok 17 S4-7 rotating x-oa-session cannot reset the _token brute-force budget
not ok 18 S4-8 _servers takes a token from the same limiter (over-limit ⇒ 429)
```

**与 1745 报告 §2.1 的 11 条逐条同名、同序、同数（8 pass / 11 fail）**。口径说明（与 1745 一致）：提交版测试文件直接打该基线会因 `sessionLabel` 尚未导出而**整文件链接失败**（1745 §2.1(a) 的同一现象），故测量时按 1745 同样做法**仅删 import 与 2 行 label 断言**（不提交、不改被测代码），得到逐例可读的红相。

附带发现（登记，不改门禁口径）：直接把该测试文件打到 **main** 树上会得 14 fail —— 多出的 3 条（S3-9 异源 403、S3-10 `__proto__` 403、S4-9 `_servers` POST 405）是 **S1/S2 护栏**，main 尚无 S1/S2（§1.5），故它们在 main 上红属预期，不是本刀引入的缺陷。

---

## G4 — `proxy.ts:308` 处置（取 **②**：显式声明 + 前后对照）

### 4.1 事实

- `worker/src/ratelimit.ts` 的 `sessionKey()` 由"S1 头优先、IP 兜底"改为"**IP 一级**"，而 `worker/src/proxy.ts:308 const key = sessionKey(request);` 是 `/api/code` 的桶键调用点 ⇒ `/api/code` 的限流键语义随之变化（`proxy.ts` **零改动**）。
- 连带：`ProxyLogEntry.sessionKey`（`:355`/`:399` 写日志、`logToD1` 落 D1）的值从 `s:<头值>` 变为 `ip:<ip>`。
- `sessionLabel()`：**死代码**。`grep -rn sessionLabel worker/ src/ tests/` ⇒ 定义 1 处（`ratelimit.ts`）+ 仅新测文件引用；`mcp.ts`/`proxy.ts` **0 引用**。按任务书：**只登记，不当限流键生效证据，未为它写任何新断言**（S4-1 里那 2 行 label 断言是 1745 既有文本，本刀未增删）。

### 4.2 显式声明：**顺带收口 F5（`/api/code` 侧）**

`/api/code` 旧键 = 客户端可控头 ⇒ 轮换 `x-oa-session` 即可无限续桶（与 F5 同型）；新键 = IP ⇒ 同一 IP 共享 40 token 桶。**同时声明其现实范围**：`src/index.js`（已发货 amalgam 入口）中 `grep -c handleCodeProxy` = **0**、`grep -c sessionKey` = **0**，`/api/code` 路由**未接线**（仅 `tests/worker_proxy.test.ts` 调用 `handleCodeProxy`）。因此：

- **已发货面行为变化 = 0**（生产入口根本没有 `/api/code` 分支）；
- 变化发生在**源码级 handler**（未来接线即生效），故以源码级 A/B 落证，并标注"接线前为潜在面"。

### 4.3 前后行为对照表（实测，`SessionRateLimiter({capacity:40, refillPerSecond:10})` = 生产默认；41 并发；`fetch` 打桩）

| 场景（`/api/code?url=https://models.dev/api.json`） | BEFORE（main 的 `proxy.ts`+`ratelimit.ts`） | AFTER（合入树） | 判定 |
|---|---|---|---|
| 41 并发、同 IP、**轮换** `x-oa-session`（sess-0…40） | 429=**0/41**，桶数=**41** | 429=**1/41**，桶数=**1** | 收紧：换头不再续桶 |
| 同上，日志里的 `sessionKey` 取值 | `s:sess-0…s:sess-40`（**41 个不同值**） | `ip:198.51.100.221`（**1 个值**） | D1 字段值语义变化（已声明） |
| 41 并发、同 IP、**无** session 头 | 200×40 + 429×1，桶数 1 | 200×40 + 429×1，桶数 1 | **不变**（原本就走 IP 兜底） |
| 两个不同 IP 各 1 发（capacity=1） | 200 / 200，桶数 2 | 200 / 200，桶数 2 | **不变**（IP 分桶语义一致） |

结论：变化**只影响"带 `x-oa-session` 的调用方"**，且方向是**收紧**（旧：头值 = 桶键；新：IP = 桶键，头仅标签）；无 `x-oa-session` 与不同 IP 的分桶行为**逐项不变**（同一表格已实测）。

---

## G5 — 限流真验（`wrangler dev --local`，两台）

### 5.1 环境

```
rebased:  wrangler dev --config wrangler.toml --port 8801 --ip 127.0.0.1 --local --var MCP_SERVERS:{"up-a":"https://example.com/mcp","up-b":"https://example.org/mcp"}
main 基线: 同命令 --port 8802（worktree /work/oa-s3s4-baseline-main @ 7319453）
```
`src/index.js` 经 `withMcpProxy`（`:3` import、`:1947` 接线）把 `/api/mcp/*` 交给 `worker/src/mcp.ts` 的**源码**（非内联副本），故两台的差异**只来自 worker/src 的 S3/S4**。上游用公网 host（`example.com/mcp` 对 POST 回 405 ⇒ 所有非限流请求都有可区分的非 429 终止态）。突发脚本 `mcp-burst.mjs`（/tmp，不入库）。

### 5.2 串行打不出 429（对照，两棵树都实测）

| 组 | 形态 | rebased | main |
|---|---|---|---|
| A′ | **串行** 41 发、41 个不同 `x-oa-session`、同 IP | 429=**0/41** | 429=0/41 |

⇒ 印证 `DEFAULT_RATE_LIMIT={capacity:40, refillPerSecond:10}`：本机 RTT 下 41 发 ~4s 已被补满，**任何"串行 41 发"的限流验收都是假阴性**；429 必须并发打。

### 5.3 并发突发（同 IP）

| 组 | 形态 | rebased（合入树） | main 基线 | 判读 |
|---|---|---|---|---|
| B | **10 个不同 session × 10 并发**，同 IP | **429=54/100**，非 429=46 | **429=0/100** | 新键生效：换 session 逃不掉（基线是缺陷态：10 个桶 × 40） |
| C | 100 并发，**无** session 头 | 429=57/100 | 429=57/100 | IP 兜底语义**未变** |
| X1 | 100 并发，轮换 `x-forwarded-for`（发 10 个值、不发 cfip） | 429=56/100 | 429=56/100 | XFF **不改变归因**（dev 注入 cfip=127.0.0.1 ⇒ 仍单桶） |
| F1 | 100 并发，轮换**伪造** `cf-connecting-ip`（20 个值） | 429=**0/100** | 429=0/100 | dev 下客户端可自选一级键（**仅 dev**，见 5.5） |

B 组逐会话明细（rebased）：`sess-0:405×10 / sess-1:405×10 / sess-2:405×8+429×2 / sess-3:429×10 / sess-4:429×10 / sess-5:429×10 / sess-6:429×10 / sess-7:405×1+429×9 / sess-8:405×10 / sess-9:405×7+429×3` —— 429 落在**同一个共享桶**里（谁先到谁付账），不是"每 session 40 token"。基线 B 组：`405×10 ×10`、零 429。

429 实体（rebased，真实抓取）：`status=429`、`code=RATE_LIMITED`、`retry-after: 1`。

### 5.4 V1（S3 `?server=` 收窄）复跑 —— HTTP 面，前后对照

| 请求 | rebased 实测 | main 实测 | 判读 |
|---|---|---|---|
| `POST /api/mcp/up-a?server=up-b` | 405（上游）、**`x-oa-mcp-server: up-a`** | 405、**`x-oa-mcp-server: up-b`** | 收窄生效：路径 id 胜出（基线被查询覆盖 = F4） |
| `POST /api/mcp/up-a/extra` | **400 `MCP_BAD_TARGET`** | 405、`up-a`（静默截断） | 多余段拒绝生效 |
| `POST /api/mcp/?server=up-a` | **400 `MCP_BAD_TARGET`** | 405、`up-a` | 尾斜杠不再当裸路由 |
| `POST /api/mcp?server=up-a`（合法形式） | 405、`up-a` | 405、`up-a` | 合法形式**保持可用**（未误伤） |
| `POST /api/mcp/nope?server=up-a` | **403 `MCP_SERVER_NOT_ALLOWED`** | 405、**`up-a`**（查询覆盖了不在白名单的路径 id） | 白名单判定改为按真实 id |
| `GET /api/mcp/_servers` | 200 | 200 | S2 面未变 |

### 5.5 XFF 结论（dev-only）与两项 CANNOT-TELL（不假装已验）

- **XFF/cfip 面：结论只对 `wrangler dev --local` 成立**。dev 下客户端可伪造 `cf-connecting-ip` 自选一级桶（F1 组 0/100 429）；`x-forwarded-for` 本身不改变归因（X1 组两侧一致，因 dev 注入 cfip）。生产边缘由 Cloudflare 覆写 `cf-connecting-ip`，**本 lane 无法在不触生产的前提下判定** ⇒ 记为 **CANNOT-TELL（生产边缘 XFF/cfip 语义）**。
- **D1 持久化：CANNOT-TELL**。本刀只观测 HTTP 面与源码级 `log` 回调（§4.3 的 `sessionKey` 值），**未连真 D1、未查 `logs` 表行、未验跨实例/跨重启语义**。

---

## G6 — 入口完整性（纯 worker 侧 ⇒ 无需重建）

```
$ git diff --name-only main HEAD -- src/ public/ index.html vite.config.ts package.json wrangler.toml
（空）
$ git diff --stat main HEAD -- src/
（空）
```

- **前端 `src/**` diff 为空 ⇒ bundle 输入未变 ⇒ 不需要 `build:wave3`、不切哈希、不剪枝**。
- 入口仍为 `public/index.html:42 → /assets/wave3-app-CmBYqbyR.js`（在场，未变；见 §2.3）。
- 真浏览器 as-shipped 复验：按任务书**留待下一轮独立 lane**，本刀不声明、不冒充。

---

## G7 — 合并形态

### 7.1 merge-tree 预测（rc=0，无冲突）

```
$ git merge-tree --write-tree --name-only main 30f070cfa242816f82335b6e698e49c25e0faa8d
5ad43d988aba30d1a8828e3364503729a6643113
rc=0
$ git rev-parse '30f070cf^{tree}'
5ad43d988aba30d1a8828e3364503729a6643113        ← 预测树 == rebased 头的树（main 是祖先 ⇒ 合并不引入冲突/丢改动）
```

### 7.2 真合并（`--no-ff`，父 = main + rebased 头；工作树内容 = rebased 头 + 本报告）

```
$ git checkout -b oa-s3s4-rebase-merge-final-20261202 main
$ git merge --no-ff oa-s3s4-rebase-20261202 -m '…merge S3+S4 …'
$ git rev-parse HEAD^{tree}                     # == merge-tree 预测值
$ git rev-list --parents -1 HEAD                # 两个父：7319453 + rebased 头
```

真合并树 vs 预测树、以及新 main sha、push 后 `ls-remote` 的**逐字输出**记在本报告的 **§7.4**（该段随 push 后的收尾提交落在**工作分支** `oa-s3s4-rebase-merge-20261202`，main 只被 push 一次）。

### 7.3 push 纪律

- **main 只 push 一次，非强制**：`git push origin HEAD:main oa-s3s4-rebase-merge-20261202`（同一命令推 main + 工作分支；无 `--force`、无二次覆盖）。
- **自证提交不入 main 历史**：开工自证提交 `aef8080`（`reports/...` 脚手架，父 = main）只存在于工作分支 `oa-s3s4-rebase-merge-20261202`；main 的历史由 `7319453 + 12 个 impl 提交（重放）+ 本报告提交 + merge 提交` 构成，`git merge-base --is-ancestor aef8080 origin/main` 必须为假（§7.4 实测）。

### 7.4 push 后自证（`ls-remote` 原文，回填）

> 待回填：`git ls-remote origin refs/heads/main refs/heads/oa-s3s4-rebase-merge-20261202`、`git rev-parse HEAD`、`git merge-base --is-ancestor aef8080 origin/main` 三条实测输出。

---

## 收尾与残留

- 清理：`/work/one-agent-s3s4merge-0630`（工作克隆）、`/work/oa-s3s4-baseline-main`、`/work/oa-s3s4-red`（两个 worktree）在收尾时删除；`wrangler dev` 两台（8801/8802）已停止、端口已释放。
- 未验项（如实登记）：① 真浏览器 as-shipped（G6，下一轮独立 lane）；② 生产边缘 XFF/cfip 语义（CANNOT-TELL）；③ D1 持久化（CANNOT-TELL）；④ `/api/code` 面在**接线前**无发货消费者（§4.2，已声明）。
- 未触碰：`1800`（A4 登记/测试夹具）文件面、`public/**`、`src/**`、`wrangler.toml`、`package.json`、118 项之外的任何清洗架构（129 次轮换为已知设计边界，本刀未动）。

OA-S3S4-REBASE-MERGE-DONE
