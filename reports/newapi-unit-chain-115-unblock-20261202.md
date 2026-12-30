# newapi 整链第 115 段断点解堵（分支-only · 只改测试/工具，不改 src）

- 工作分支：`migration/unit-chain-115-unblock-20261202`
- lane 目录：`/work/newapi/lane-chain115-20261202T1300Z`（独占，带本 lane 后缀；共享 `/work/newapi` 未开树）
- 取树：`git clone --filter=tree:0 --no-checkout --depth 1 --single-branch --branch migration/colab-20261126`
- 基线主头（开工 ls-remote 实测）：`migration/colab-20261126 @ 314bb5c8afc0b7ade644483516f43d942eb69891`
- 开工自证 commit：`4b20f39 chore(chain115): 开工自证 base=314bb5c8`
- 主头漂移（交付前复核发现，已登记）：`314bb5c8 → 399f503`（并行 lane 1954 合入凭证守卫 r2，改动面仅 `tests/test_credential_scan_guard.mjs` + `tools/scan-credentials.mjs`，**不触** `package.json` / 第 115 段；见 §6）
- 本刀改动面：`tests/test_subscription_payment.mjs`（+ 本报告与 `reports/artifacts/newapi-chain115-20261202/**` 证据件）。**未改** `src/**`、`wrangler.toml`、`schema.sql`、`package.json`，**未改**并行 lane 占用的 `tests/test_authz_gap024.mjs`、`tools/scan-credentials.mjs`、`tests/test_credential_scan_guard.mjs`

## TL;DR

整链 `npm run test:unit` 的止点由「第 115 段 `fetch failed` → rc=2 → 116–144 不可达」变为「第 115 段 `SKIP-ENV`（显式跳过 74 条已声明断言）→ 整链走到第 144 段 → rc=0」；144 段逐段 rc 向量双侧对照，除第 115 段（本刀有意改动）与第 107 段（并行 lane 已知 flake，文件逐字节未改，重跑 3/3 绿）外 142 段逐位相同；用「假服务」「强制 REQUIRED 服务」「清单漂移注入」四种方式证伪了假绿；并在**真服务**（`tests/verify_subscription_payment.mjs --server` 起 fresh D1 的 wrangler dev）下实测第 115 段 **74/74 通过**、且运行时执行的断言序列与跳过清单**逐字相同**——跳过清单不是缩水。

---

## F1 复现与取证

### F1.1 整链止点、rc、失败原文

```
$ cd /work/newapi/lane-chain115-20261202T1300Z && npm run test:unit    # 基底 314bb5c8
rc=2   real 2m05.9s   log 2959 行（reports/artifacts/newapi-chain115-20261202/base_chain.log）
```

第 115 段失败原文（tail，含第 114 段收尾以证明是「第 115 段」而非别处）：

```
== invoice numbers, amounts and credited quota per provider
  ok  - log content carries the upstream English template
  ok  - pagination + LIKE escaping

== 35/35 passed                      <- 第 114 段 test_subscription_payment_unit.mjs 收尾
== target http://127.0.0.1:8787      <- 第 115 段 test_subscription_payment.mjs 第一行
FATAL :: TypeError: fetch failed
    at node:internal/deps/undici/undici:15456:13
    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
    at async http (file:///work/newapi/lane-chain115-20261202T1300Z/tests/test_subscription_payment.mjs:139:11)
    at async file:///work/newapi/lane-chain115-20261202T1300Z/tests/test_subscription_payment.mjs:216:18
```

即：`http('GET','/api/status')` → `fetch http://127.0.0.1:8787/api/status` 连不上 → 顶层 `.catch` 打印 `FATAL` 并 `process.exit(2)`。整链因此在第 115 段断开，`&&` 链后面的 116–144（含第 142 段凭证守卫、143/144 段 SSRF）**一次都没执行**。落盘证据：`/tmp/ie-subscription-result.txt` 未被写出（本段在写结果文件前就退出了）。

### F1.2 第 115 段在等什么（逐条前置条件清单）

第 115 段不是单元测试：它整段通过 HTTP 打真 Worker（`$BASE`，默认 `http://127.0.0.1:8787`），并用 `wrangler d1 execute newapi-db --local` 直接读写同一个本地 D1 来种数据/校验落库。

| # | 前置条件 | 具体位置 | 性质 | 可 stub 性 |
|---|---|---|---|---|
| 1 | `$BASE`（默认 `http://127.0.0.1:8787`）有 TCP 监听 | `const BASE`/`http()` :23/:139 | 外部进程（wrangler dev） | **可本地 stub**（任意 listener；探测点） |
| 2 | `GET /api/status` 200 | :216 | 真 Worker 路由 | 可 stub 但会立刻在 #3/#5 露出，**实质需要真服务** |
| 3 | 本地 D1 可写且 `CREATE ... IF NOT EXISTS` 生效（`ensureTables()` 借 `/api/subscription/plans` 触发建表） | :93 | 真 Worker + D1 | 需真服务（或手工 `schema.sql`，见 §4.2-(c)） |
| 4 | `wrangler` CLI + 本地 D1 state（`.wrangler/state` 或 `$WRANGLER_VERIFY_PERSIST`） | `d1()` :87 | 工具链 + 状态目录 | 可本地 stub（seed/schema 可手工灌） |
| 5 | 种子用户 `admin`/`demo` 与 `users` 表 | :223–231 | D1 状态 | 可本地 stub（`scripts/seed.py`） |
| 6 | 付款渠道 stub HTTP API：`PAYMENT_API_BASE` / `PANCAKE_API_BASE` | wrangler vars（真服务侧） | 外部 HTTP | 可本地 stub（`tests/verify_subscription_payment.mjs` 已自带 fake provider） |
| 7 | 一次性密钥：`WAFFO_PRIVATE_KEY` / `WAFFO_PUBLIC_KEY` / `CREEM_WEBHOOK_SECRET` / `EPAY_KEY` / `STRIPE_WEBHOOK_SECRET` | :205/:36 等 | 环境变量（可随机生成） | 可本地 stub（随机生成即可，已实测） |
| 8 | dev var `BILLING_MAINTENANCE_ENABLED=true`（`/api/internal/maintenance`） | 第 13 节 | 真服务配置 | 可本地 stub（config vars） |
| 9 | `PUBLIC_BASE_URL`（缺省时 epay 订阅支付 2 条断言**按设计** skip，`SUBSCRIPTION_EPAY_PAY=1` 才跑） | :211 | 部署配置 | 需真服务 + 公网基址；不设也**不**算失败 |
| 10 | 竞态/速率：`AUTH_RATE_LIMIT_ENABLED=false` 等 | :400 附近 | 真服务配置 | 可本地 stub（config vars） |

结论：**1–10 全部「可 stub」的前提都是「先把 wrangler dev 拉起来 + fresh D1 + seed」**，也就是 `tests/verify_subscription_payment.mjs` 已经在做的事（本刀实测该 verifier 拉起 + 冷启 + seed ≈ 60–90s，整段跑完 ≈ 19 分钟，见 §3.4）。在 `test:unit` 的 144 段顺序链里为单段起一个 20 分钟级服务不现实，因此本刀不给第 115 段内嵌服务，而是给它加**可自判的环境门禁**（方案 A）。

---

## F2 解堵实现（选方案 A，理由如下）

### 选型理由（为什么不是 B）

1. **B 的前提（stub 会让断言失去意义 / A 不可行）不成立**：第 115 段的实质断言全部依赖「真 HTTP + 真 D1 落库」，A 在真服务可达时**原样跑全部 74 条断言**（§3.4 实测 74/74），跳过路径只在「服务确实不可达」时启用，且带清单+条数自证，断言本身一行未删。
2. **B 不动 package.json 就只能靠 CI 侧两段调用**，`test:unit` 仍是「到 115 就死」，主头门禁完整性缺口（1927/1945/1948/1950 登记）不会闭合；本刀目标正是让**同一条 `npm run test:unit`** 走到 144。
3. A 的代价可忽略：不可达时 18 次短探测共 ≈4.5s（`STAGE115_PROBE_MS` 可调），链路没有额外进程、没有端口占用、不改 `package.json`。

### 实现要点（diff 摘要：`tests/test_subscription_payment.mjs`，+205/−5）

- 新增 `stage115Probe()`：探测 `$BASE/api/status`，最多 `STAGE115_PROBE_MS`（默认 4500ms）/单次 1500ms。**任何 HTTP 应答都算「服务在」**（宁可让它跑断言红，也不把 500/半死服务误判成「不在」）。
- 新增 `STAGE115_LIVE_MANIFEST`（**74 条**）：真·绿跑观测到的断言名有序清单，作为「跳过清单」与「实跑清单」的同一份权威表。
- 新增 `STAGE115_CONDITIONAL`（1 条 `epay subscription pay: provider failure marks the order expired`，仅 `SUBSCRIPTION_EPAY_ERROR_PROBE=1` 时执行）。
- 新增 `stage115SkipEnv()`：打印 `SKIP-ENV stage115:` 缺哪个前置（含 `ECONNREFUSED` 等底层原因、尝试次数、耗时）+ 逐条 `skip - <断言名>` + `skipped 74/74 declared live assertions`，写 `/tmp/ie-subscription-result.txt`（`SKIP-ENV 0/0 skipped=74 drift=0`），**exit 0**。
- 新增 `stage115ManifestProblems()`（源码 ↔ 清单漂移检查）：从本文件源码抽取 `ta('…')` 声明（去掉 conditional），要求**条数与顺序与清单一致**；不一致 → 打印 `MANIFEST DRIFT` 并 **exit 2**（拒绝在清单过期时静默跳过）。
- 新增 `stage115ManifestGuard()`（实跑 ↔ 清单守卫）：真服务路径下把实际执行的断言名与清单逐位比对，不一致 → 记 1 条 `NOT OK`（真服务下的 PASS 数必须 ≥ 74+1）。
- `ta()` 记录执行名到 `liveNames`；3 条前置裸 `ok()`（`dev server reachable` / `admin login` / `demo login`）改为等价 `ta()` 包装，使它们**也进清单/也进跳过清单**（否则跳过会漏报 3 条）。这三条语义不变（`ok()` 判据一行未改）。
- `STAGE115_REQUIRE_SERVICE=1`：服务不可达时 **exit 2**（假绿证伪用，见 §3.3）。

**不变量**：`package.json` 段序列逐字节未动（144 段 / sha256 前 8 位 `4f0dbb6f`，全长 64-hex，**全文已脱敏**，核验方式见 §9.1 R1）；未用 `|| true`、未吞错、未放宽任何既有断言、未删任何实质断言。

---

## F3 效果验证

### 3.1 整链实测（改造后）

```
$ npm run test:unit        # 被测 992d974
rc=0    real 4m04.6s    log 4220 行（artifacts/patched_chain.log）
```

止点：**第 144 段**（最后一段 `tests/test_ssrf_r6_fix.mjs` 收尾 `19 passed, 0 failed`）。第 115 段在链内的输出：

```
SKIP-ENV stage115: no Worker answered http://127.0.0.1:8787/api/status (18 attempt(s), 4694ms) :: TypeError (ECONNREFUSED): fetch failed
SKIP-ENV stage115: missing prereq -> live Worker HTTP endpoint ($BASE, /api/status)
SKIP-ENV stage115: also unverified without it -> wrangler CLI + local D1 state, seeded users, provider stub (PAYMENT_API_BASE)
SKIP-ENV stage115: 74 declared live assertions are NOT run:
  skip - dev server reachable
  …（74 行，见 patched_chain.log:2958-3031）
SKIP-ENV stage115: skipped 74/74 declared live assertions (manifest == source)
SKIP-ENV stage115: plus 1 opt-in assertion(s) a default run never executes either: epay subscription pay: provider failure marks the order expired

== 0/0 passed, 74 skipped (SKIP-ENV http=http://127.0.0.1:8787)
```

链内后续段落确实执行（抽点）：142 段 `credential-scan-guard: 17 项断言全部通过`（patched_chain.log:4169）、143 段 `16 passed, 0 failed`（:4194）、144 段 `19 passed, 0 failed`（:4220）。

### 3.2 144 段逐段 rc 向量双侧对照（基底 vs 被测）

```bash
# 基底树：git worktree add --detach /tmp/c115/base-tree 314bb5c8（由本 lane 的 tree:0 部分克隆派生，未额外全量 fetch）
bash rcvector.sh /tmp/c115/base-tree            /tmp/c115/vec_base.tsv
bash rcvector.sh /work/newapi/lane-chain115-...  /tmp/c115/vec_patched.tsv
```

| | 基底 314bb5c8 | 被测 992d974 |
|---|---|---|
| rc=0 | 142 段 | **144 段** |
| rc=1 | 107 段（`test_authz_gap024.mjs`） | 0 |
| rc=2 | 115 段（`test_subscription_payment.mjs`） | 0 |
| FAIL 集 | `{115}`（+ 向量单跑时 `107` flake） | `{}` |

差异**只有 2 段**（142/144 逐位相同）：

- **115**：本刀有意改动（`fetch failed` rc=2 → `SKIP-ENV` rc=0），逐段证据 `seg-vec_patched-115.log`。
- **107**：并行 lane 1953 正在修的已知 flake（`tests/test_authz_gap024.mjs` 第 107 段）。本刀**未碰该文件**（`git diff 314bb5c8..HEAD -- tests/test_authz_gap024.mjs` 为空，逐字节相同）；向量里它 1 次 16/17 失败后，同树连续重跑 **3/3 rc=0**（`artifacts/seg-vec_base-107.log`），且在两次整链实跑中均通过。故不构成本刀差异。

### 3.3 假绿证伪（承重证据）

| 组 | 注入 | 结果 | 红因 |
|---|---|---|---|
| (a) | 8787 上假服务，一切 500 | **rc=2**（`fake_service2.log`） | `NOT OK - dev server reachable :: status 500` + `FATAL :: wrangler d1 execute … DELETE FROM subscription_plans…` |
| (b) | 8787 上「半活」假服务：`/api/status` 200，其余 404 | **rc=2**（`fake_service3.log`） | 门禁判「服务在」→ `ok - dev server reachable` → 种数据阶段 `FATAL :: Command failed: wrangler d1 execute …`（无可用 D1） |
| (c) | (b) + 手工 `schema.sql` 灌入 `--persist-to` 假 D1 | **rc=2**（`fake_service4.log`） | 同上，`FATAL :: wrangler d1 execute … DELETE FROM subscription_plans …`（DELETE 批次失败，D1 与真 Worker 建表口径不一致） |
| (d) | `STAGE115_REQUIRE_SERVICE=1` + 无服务 | **rc=2** | `FATAL :: STAGE115_REQUIRE_SERVICE=1 but no Worker answered http://127.0.0.1:8787/api/status (TypeError (ECONNREFUSED): fetch failed)` |
| (e) | 清单漂移注入（临时加 1 条 `ta()`，测后删除） | **rc=2** | `MANIFEST DRIFT - source declares 75 live assertions, manifest lists 74` → `refusing to skip with a stale manifest` |
| (f) | 还原（无服务、无 force、清单未漂移） | **rc=0** | 回到 `SKIP-ENV` 路径 |

结论：门禁**不能**把「服务在但坏」变成绿；把清单改小也**不能**静默缩水（rc=2）。杀掉的临时文件（`tests/.tmp-stage115-drift.mjs`、`/tmp/c115/fake_halfdead.mjs`）均未入库。

### 3.4 真服务等价性（证明「跳过清单 == 实跑清单」）

用 `tests/verify_subscription_payment.mjs --server` 起 **fresh D1 的 wrangler dev + fake provider**（本刀实测 `BASE=http://127.0.0.1:42153`），把**改造后的**第 115 段直接打上去（密钥从该 verifier 的临时 config 取出，仅在进程环境与 `chmod 600` 临时文件里使用，未落仓库/未打印）：

```
BASE=http://127.0.0.1:42153 WRANGLER_VERIFY_PERSIST=<fresh d1> node tests/test_subscription_payment.mjs
…
  ok  - subscription orders listing scopes to the caller
  ok  - stage115 manifest guard: live sequence == declared manifest (74)

== 74/74 passed, 2 skipped
```

- **74/74 全绿**（+ 2 条按设计 skip 的 epay 公网基址断言），`stage115ManifestGuard` 明确输出「实跑序列 == 声明清单（74）」→ 跳过清单既不缩水也不多报。
- 同服务器上**改造前**（基底文件 + 注入同一批密钥）跑出 `70/71 passed, 2 skipped`，唯一失败 `topup info reports compliance and channel state` 是**复用同一 D1 目录的残留**（上一轮遗留的渠道 option 让第 5 个标志位变 true，非产品缺陷；fresh D1 上改造后同断言绿）——这条如实登记，避免把「70/71」误读成产品红。
- 真服务整段耗时 ≈ 19 分钟（本机 2 vCPU，与并行 lane 争 CPU）；verifier 冷启 ≈ 60–90s。
- 说明：验证过程中有一次命令因 shell 工作目录未切换，误在共享 `/work/newapi` 树里跑了**未改造**的第 115 段一次；该次在第一条断言（`/api/status`）即退出，未写 D1、未写 `/tmp` 结果文件、未改共享树任何文件（`ls -l`/`git status` 复核干净），此后所有取数均在 lane 目录内完成，不作为本报告任何结论的证据。

### 3.5 关键套件独立复跑（逐段方式，不受整链门禁影响）

| 套件 | 结果 |
|---|---|
| `node tests/test_gap020_security.mjs` | **27 passed, 0 failed**，rc=0 |
| `node tests/test_ssrf_residual_fix.mjs` | **16 passed, 0 failed**，rc=0 |
| `node tests/test_ssrf_r6_fix.mjs` | **19 passed, 0 failed**，rc=0 |
| `node tests/test_credential_scan_guard.mjs`（第 142 段） | rc=0，`credential-scan-guard: 17 项断言全部通过` |

---

## F4 守恒自证

| 项 | 基底 314bb5c8 | 被测 992d974 | 结论 |
|---|---|---|---|
| `src/index.js` git blob | `b70ed0379575342c294814eaa30709a202894643` | 同 | 逐位相同 |
| `src/index.js` 值域行 `:6189`（`return relayErr('user disabled', …)`）逐字 sha256（同行既有报告口径：不含行尾换行；前 8 位 `63508b9c`，全长 64-hex，**全文已脱敏**，核验 §9.1 R2） | 双侧前 8 位同 | 同 | 逐位相同 |
| `src/**` 全量 diff | — | `git diff --stat 314bb5c8 -- src` **空** | 零改动 |
| `wrangler.toml` / `schema.sql` | — | diff **空**（sha256 `38c359f0…` / `ed240177…` 双侧同） | 零改动 |
| `package.json` `test:unit` 段数组 | 144 段 / sha256 前 8 位 `4f0dbb6f`，全长 64-hex（**全文已脱敏**，核验 §9.1 R1） | 同 | 逐字节相同 |
| 改动文件清单 | — | `tests/test_subscription_payment.mjs`、`reports/**` | 仅 tests/reports |
| 禁改文件 | — | `tests/test_authz_gap024.mjs` / `tools/scan-credentials.mjs` / `tests/test_credential_scan_guard.mjs` diff 均**空** | 未碰 |

主头：开工 `314bb5c8`；交付前复核 **`399f503`**（并行 lane 1954 合入 `凭证守卫收紧 r2`）。漂移登记：`git diff --name-only 314bb5c8 399f503` 中除 `reports/**`、`.pi/`、`CKPT-*` 外仅 `tests/test_credential_scan_guard.mjs` + `tools/scan-credentials.mjs`；`package.json`、`tests/test_subscription_payment.mjs`、`tests/test_authz_gap024.mjs` 均未变（diff 空），与本刀改动面**无重叠**，可无冲突合入。**本刀未推主头**。

---

## F5 三选一处置建议（均不改主头，由下一刀执行）

### ① 采用本刀门禁（推荐，作为第一刀）

- 做法：合入 `migration/unit-chain-115-unblock-20261202`（仅 `tests/test_subscription_payment.mjs`）。CI 解析规则（必须写进流水线，否则就是假绿）：
  - 出现 `SKIP-ENV stage115:` 且进程 rc=0 → 该段记 **SKIP**，**不得计入 PASS**；
  - 阶段汇总要求 `PASS + FAIL + SKIP == 144`，且 `SKIP` 仅允许 `{115}`；
  - `skipped` 条数必须等于 `74`（跳过清单长度），出现 `MANIFEST DRIFT` → 该段记 **FAIL**（脚本 rc=2）；
  - 真服务门禁（`nightly`/e2e 车道）跑 `tests/verify_subscription_payment.mjs`，其 `74/74` 才算第 115 段的实质 PASS。
- 收益：主头门禁恢复 **143/144 段可达**（唯一 SKIP 即第 115 段），116–144（含第 142 段凭证守卫、143/144 段 SSRF）重新受整链保护；零运行时成本。
- 风险：SKIP 若被流水线当 PASS 计入，等于把「一段真实覆盖」变成「一段账面绿」——故规则必须机器可判（本刀已让脚本打印机器可解析的 `SKIP-ENV`/`skipped 74/74`/`drift=` 三件套）。
- 下一刀名：`chain115-skip-accounting-ci`（改 CI 段汇总解析 + 断言 144 段账本；不动产品代码）。

### ② 若判定「第 115 段必须活服务」才放行（第二刀，代价最高）

- 最小服务方案：链前起一份 **fresh** 服务，直接复用现成 verifier：
  `node tests/verify_subscription_payment.mjs --server`（它自带 fake provider stub、fresh D1 目录、`schema.sql`+seed、随机一次性密钥），拿到 `BASE`/`WRANGLER_VERIFY_PERSIST` 后把第 115 段按 `$BASE` 跑；跑完 `SIGTERM` 收摊（verifier 的 group kill 已做干净）。
- 成本（本机实测）：wrangler dev 冷启+seed ≈ **60–90s**；第 115 段本体 ≈ **19 分钟**（2 vCPU、与并行 lane 争 CPU 时；独占机器预计 8–12 分钟）；1 个 loopback 端口 + workerd/esbuild 二进制约 300MB RSS；整链预算需 ≥ 25 分钟。
- 失败判据：`BASE` 探测失败或第 115 段 rc≠0 → **FAIL**（不得降级为 SKIP）；服务起不来也要 FAIL 并附 wrangler dev 日志。
- 风险：CI 需要 workerd 二进制与端口权限、时长翻数倍、易受宿主负载影响产生 flake；当前环境已实测过一次 suite 触发 verifier 的 15 分钟硬超时（65/75 时被 kill）。
- 下一刀名：`chain115-live-service-ci`（把 verifier 接进 CI 的 e2e 作业，不接进 `test:unit`）。

### ③ 若两者都不成立：116–144 独立成「尾段链」（兜底）

- 最小改动面（二选一）：
  - **不动 `package.json`**：新增 `tools/run-unit-tail.mjs`（读 `package.json` 的 `test:unit` 段数组，切 116–144 逐段跑，输出 rc 向量与 FAIL 集，主链仍由 CI 调两次）；代价是段表有两处消费者。
  - **动 `package.json`**：加 `test:unit:tail`（116–144）并让 `test:unit` 只跑 1–115；**必须登记**段数组 sha 变化（现 `4f0dbb6f…` → 新值）与「主链段数由 144 变 115」这件事，否则下游所有以 144 段为基线的门禁口径全部失效。
- 风险：段表/口径双维护，容易出现「加了测试但没进任一条链」的静默漏跑；且第 115 段自身覆盖仍未解决（只是把断点挪到两段之间）。
- 下一刀名：`chain115-tail-chain-split`。

**推荐组合**：先做 ①（立即恢复 143 段可达 + 机器可判账法），把 ② 作为 nightly/e2e 的实质覆盖（第 115 段的真绿证据），③ 仅在 ① 被否时启用。

---

## 复现与工件

```bash
# 整链（被测）
cd /work/newapi/lane-chain115-20261202T1300Z && npm run test:unit ; echo rc=$?
# 第 115 段单跑（无服务 → SKIP-ENV/rc=0；强制 → rc=2）
node tests/test_subscription_payment.mjs
STAGE115_REQUIRE_SERVICE=1 node tests/test_subscription_payment.mjs ; echo rc=$?
# 真服务等价性（约 20 分钟）
node tests/verify_subscription_payment.mjs --server     # 取 BASE / WRANGLER_VERIFY_PERSIST
BASE=<BASE> WRANGLER_VERIFY_PERSIST=<persist> node tests/test_subscription_payment.mjs
```

工件（`reports/artifacts/newapi-chain115-20261202/`）：

| 文件 | 内容 |
|---|---|
| `base_chain.log` | 基底整链实测（rc=2，止于 115，2959 行） |
| `patched_chain.log` | 被测整链实测（rc=0，走到 144，4220 行） |
| `vec_base.tsv` / `vec_patched.tsv` | 144 段逐段 rc 向量（段号 / rc / 耗时ms / 命令） |
| `live_patched.log` | 真服务下改造后第 115 段：74/74 + manifest guard |
| `live_base2.log` | 真服务下改造前（复用 D1）70/71，残留失败如实登记 |
| `fake_service2/3/4.log` | 假绿证伪 (a)(b)(c) |
| `seg-vec_base-107.log` | 第 107 段 flake 原文（并行 lane 1953 负责） |
| `key-test_*.log` | gap020 27/27、residual 16/16、R6 19/19、第 142 段守卫 rc=0 |

## ls-remote 三值复核（交付前，UTC 2026-12-02T07:0x）

| ref | sha | 说明 |
|---|---|---|
| `migration/colab-20261126`（主头） | `399f503b0ca94b6132355af32a9c0856b63bee14` | 开工 `314bb5c8…` → 已被并行 lane 1954 推进（已登记，未由本刀推进） |
| `migration/unit-chain-115-unblock-20261202`（本刀） | `562644decea438e491bbe2799c022ab5b2c937cf`（代码+报告提交，已 push 并 ls-remote 复核一致；其后仅追加 docs-only 回执 `CKPT-unit-chain115-unblock-20261202.txt`） |
| `migration/cred-guard-tighten-r2-20261202`（并行 lane 1954） | `b808a7f87bf75c51081a79639d9a02f1575fd4a6` | 前后同值，本刀未触碰 |

## 9. 凭据形态脱敏（1962 合入准备 · 报告卫生最小修复，UTC 2026-12-02T11:3xZ）

本节由 **1962 合入准备 lane** 追加：合入候选被第 142 段守卫（`tests/test_credential_scan_guard.mjs` + `tools/scan-credentials.mjs`，主头收紧 r2 版）判红，唯一真命中来自**本报告自身**的 64-hex 摘要文本（报告内容，非 `src/**` 改动）。按最小面脱敏：只把 3 处 64-hex 换成「前 8 位 + 全长」形态，语义、上下文与可核查性保留。

### 9.1 脱敏对照表（登记口径，不落新摘要全文）

| 标记 | 原位置（脱敏前行号） | 摘要对象 | 脱敏后保留形式 | 全长 |
|---|---|---|---|---|
| R1 | 第 84 行（§F2 不变量） | `package.json` `test:unit` 原始字符串（144 段）sha256 | 前 8 位 `4f0dbb6f` + 标注「全长 64-hex」 | 64 |
| R2 | 第 181 行（§守恒表） | `src/index.js:6189` 值域行逐字（不含行尾换行）sha256 | 前 8 位 `63508b9c` + 标注「全长 64-hex」 | 64 |
| R3 | 第 184 行（§守恒表） | 同 R1（同一摘要第二次引用） | 前 8 位 `4f0dbb6f` + 标注「全长 64-hex」 | 64 |

- R1 与 R3 是**同一个摘要**（`package.json` 段序列 / 段数组）在原文两次出现；因此 **3 处脱敏 ↔ 2 个不同摘要**。
- 脱敏形态：`<64-hex 全文>` → `sha256 前 8 位 \`xxxxxxxx\`，全长 64-hex（全文已脱敏，核验 §9.1 R1/R2）`。
- **不落任何新摘要全文**（本报告内摘要只许前缀形式）：脱敏后报告仍不含可用作凭据的完整摘要串，同时保留前缀可用于回归对表。
- 改动面：仅这 3 行（± 局部替换），报告其余文本、章号、结论未动。

### 9.2 可核查性：不落全文也能对回原摘要

两条摘要均给出**可复算配方**，任何人在本报告的提交树内重算并**只比对前 8 位**（输出已截断，不打印全文），即可验证脱敏未篡改事实：

**R1（`package.json` `test:unit` 原始字符串 sha256，144 段）**

```
node -e 'const p=require("./package.json");const s=p.scripts["test:unit"];\
const h=require("crypto").createHash("sha256").update(s).digest("hex");\
console.log(s.split(" && ").length, h.slice(0,8))'
# 在本报告的提交（4083a144）上 → `144 4f0dbb6f`
```

> 注意：主头（`ede9ab9c`）的 `package.json` 已被并行 lane 追加到 145 段，其 sha256 与 R1 **不同且不是 R1 的替代值**；核对 R1 必须用 `4083a144:package.json`（或 `git show 4083a144:package.json > /tmp/p.json` 后同法计算）。

**R2（`src/index.js:6189` 值域行逐字 sha256，不含行尾换行）**

```
git show 4083a144:src/index.js | node -e 'let d="";process.stdin.on("data",c=>d+=c)\
.on("end",()=>{const l=d.split("\n")[6188];\
const h=require("crypto").createHash("sha256").update(l).digest("hex");\
console.log(l.trim().slice(0,40), h.slice(0,8))})'
# → `return relayErr('user disabled', ...) 63508b9c`
```

两条配方都是**只读重算**：不需要恢复原摘要全文，也不需要任何凭据；把算出的前 8 位与 §9.1 表对照即可判定「摘要未变」。若审计需要完整值，按同一配方在本地重算并在 lane 内比对，**不得**写回报告。

### 9.3 脱敏后的守卫结论（详见 1962 合入准备报告）

- 合入候选（rebase 到 `ede9ab9c`）：段 142 守卫 **52/52**、`--self-test` `SELF-TEST-OK`、`scan-credentials` 真形态 **0**、整链 **rc=0 跑到第 145 段**。
- 脱敏前同树：守卫 **47 ok / 5 fail**、`SELF-TEST-FAIL(1)`、整链 rc=1 —— 隔离证明红点只由本报告 3 处摘要触发（见 1962 报告 G4 消融）。

NEWAPI-UNIT-CHAIN-115-UNBLOCK-DONE
