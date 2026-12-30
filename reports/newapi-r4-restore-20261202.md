# TESTCHAIN-R4 恢复（13:51 裁决 #16）—— 实施报告

- lane: `r4-restore-r1`（独占克隆 `/work/newapi/lane-r4-restore-r1-20261202-093447`，**未**在共享根 `/work/newapi` 开树）
- 工作分支: `migration/r4-restore-20261202`（分支-only；**未** push `migration/colab-20261126`，**未** force push）
- 实测主头基线: `migration/colab-20261126 @ d71953e8d8b917d0bdff813c1d7122671f4194c2`
- 裁决依据: 2026-12-02 13:51 #16 —— **R4 = 恢复**；先做 `TESTCHAIN-R4` 检查点；`package.json` `test:unit` 行单 lane 纪律。

> **会话注记（基础设施）**：本 lane 期间容器被重置两次（网关/租约迁移，`/tmp` 与工作树曾全部丢失）。
> 恢复源 = 已推送分支远端 `origin/migration/r4-restore-20261202`，**未重做**已完成的动作：
> `43a1ef2` 开工自证 → `dbf7034` 基线校正 → `7ed1495` 检查点。本报告所有数字均为重置后**重新实测**。

---

## §1 R4 定义与定位证据

### 1.1 定义

**R4 = 把 NQ-02 的 ③④⑥ 三个「已实现、可跑、但未入链」的测试套件登记进 `scripts.test:unit`。**

| 段位 | 套件 | 覆盖面 |
| --- | --- | --- |
| ③ | `tests/test_respdir_registry.mjs` | registry `response()` 方向：Anthropic 客户端 ← OpenAI 通道（D1） |
| ④ | `tests/test_responses_input_file.mjs` | Responses `input_file`（base64 / `file_data`）→ Claude document block |
| ⑥ | `tests/test_reasoning_effort.mjs` | `reasoning.effort` → `thinking.budget_tokens`（含空 effort 80% 兜底） |

### 1.2 原文证据（逐条可复核）

**(a) 定义出处 —— 提交 `2820766`（分支 `migration/testchain-r4-ckpt-20261201`，2026-12-01T12:09:56+00:00）**

```
$ git log -1 --format='%H%n%ad%n%s' --date=iso-strict 2820766
28207665bc8ff36143e2cfdbad9c44de1db237ff
2026-12-01T12:09:56+00:00
test(chain-r4): wire NQ-02 ③④⑥ suites into scripts.test:unit (package.json:11, one line)
```

提交正文原句：

```
- test_respdir_registry.mjs      (③ respdir registry direction)
- test_responses_input_file.mjs  (④ Responses input_file base64)
- test_reasoning_effort.mjs      (⑥ reasoning.effort -> thinking.budget_tokens)

chain 140 -> 143 steps; no src/, no expectations changed.
```

**(b) 该提交实际加的三段（自己算，不抄结论）**

```
added_count=3
  seg#141  node tests/test_respdir_registry.mjs
  seg#142  node tests/test_responses_input_file.mjs
  seg#143  node tests/test_reasoning_effort.mjs
removed=[]
parent=140 -> 2820766=143
```

插入位置 = 紧随段 #140 `node tests/test_endpoint_types.mjs`，**追加链尾**。

**(c) 为何被移除 / 现在是 skip 还是被删 —— 实测：两者都不是**

```
$ git merge-base --is-ancestor 2820766 origin/migration/colab-20261126
→ NO(未合入)                    # 2820766 从未进入主头

$ 主头 d71953e 树上：
tests/test_respdir_registry.mjs            exists=Y inChain=0
tests/test_responses_input_file.mjs        exists=Y inChain=0
tests/test_reasoning_effort.mjs            exists=Y inChain=0
```

**结论：三套件文件在 `tests/` 里存在且可跑，只是 `test:unit` 里没有调用点。**
既无 `skip` 标记，文件也未被删除 —— 是**链上登记丢失**（`2820766` 的登记只存在于侧分支，未合入主头；
主头主线随后被 SSRF R2/R3/R6 的 3 个段位（#143/#144/#145）占用，R4 的登记被挤掉后一直未补）。

**(d) 旁证（他人报告，仅作交叉校验，不替代上表实测）**

| 出处 | 原句 |
| --- | --- |
| `reports/nq02-const-verify-20261202.md` §9 残留风险 O3 | “新套件未入链（R4）” |
| 同文件 §7.2 合入前置第 3 条 | “R4 段登记写 **146**（紧随既有 `test_reasoning_effort.mjs` 插入），登记后该段必须 rc=0。” |
| `reports/live-suite-selfgate-merge-20261201.md:32` | “1686 在跑分支 = `migration/testchain-r4-ckpt-20261201 @ 2820766`（`test(chain-r4): wire NQ-02 ③④⑥ suites into scripts.test:unit (package.json:11)`）” |

### 1.3 主头段号实测（与任务书「144 段」口径的差异，如实登记）

```
$ node -e 'console.log(require("./package.json").scripts["test:unit"].split("&&").length)'
145
```

主头 `d71953e` 的 `test:unit` 已是 **145 段**；第 141–145 段为
`test_parallel_tool_calls` / `test_credential_scan_guard` / `test_ssrf_residual_fix` / `test_ssrf_r6_fix` / `test_ssrf_ops_hatches`。

任务书写的「144 段」对应更早基线（`06d496c` 合入 SSRF R2/R3 之前，即 143→144 那一步），属**段位漂移**，
非本 lane 引起。故本报告一律用实测值，**不套用 144**：

- 改前整链 **N₀ = 145**
- R4 登记 +3 → 改后整链 **N₁ = 148**（R4 段号 **146 / 147 / 148**，与 §7.2 「写 146」起点一致）
- 账法：`PASS + FAIL + SKIP == N`，`SKIP` 集合只允许 `{115}`
  （段 115 = `node tests/test_subscription_payment.mjs`，活服务/支付配置依赖，见 §4.3）

### 1.4 检查点提交

`7ed1495 检查点：R4 现状取证 —— R4 = NQ-02 ③④⑥ 三套件未入 test:unit（文件在、调用点缺，非 skip 非删）；2820766 未合主头；主头 145 段实测 → R4 段号 146/147/148`

（该提交只加本报告，**未动** `package.json`；随后才在下一个提交动 `test:unit` 行 —— 满足「检查点先行」。）

---

## §2 改动面与逐行 diff 自证

### 2.1 改前取证（单 lane 纪律）

```
$ sha256sum package.json
db618ef74320f6bf952e8ce5826368b1d1d2a36afd4451a99ce25e90312bf949  package.json
$ git rev-parse HEAD:package.json
cf63428c2c21198df384281664f0783bc8a43ff8
$ sed -n '12p' package.json | sha256sum          # test:unit 行
13b24bdff0773051a2ff05c11904b6844f534e8f6251593deb9e095889c9b664  -
```

> 任务书写 `package.json:11`；主头实测该行在 **:12**（`scripts` 上方多了一行 `description` 漂移）。**行号漂移，非行内容漂移。**

### 2.2 改后与逐行 diff

```
$ sha256sum package.json
a2024407ecfa39ab30f1f96a8d633b8fe4421084b606ddf883fd2ac692efdd49  package.json   (after)

$ git diff --numstat package.json
1	1	package.json          # 单行：第 12 行
```

```
$ git diff --unified=0 package.json     # 只列改动行
@@ -12 +12 @@
-    "test:unit": "… node tests/test_ssrf_ops_hatches.mjs"
+    "test:unit": "… node tests/test_ssrf_ops_hatches.mjs && node tests/test_respdir_registry.mjs && node tests/test_responses_input_file.mjs && node tests/test_reasoning_effort.mjs"
```

机器比对（不靠肉眼）：

```
oldN=145 newN=148
prefix(1..145) 逐段相同 = true
appended = ["node tests/test_respdir_registry.mjs",
            "node tests/test_responses_input_file.mjs",
            "node tests/test_reasoning_effort.mjs"]
scripts 其余键是否逐字节同 = true   keys=dev,deploy,test,test:ssrf-residual
```

### 2.3 零改动面

```
$ git diff --stat d71953e -- src/    → （空）   # src 零改动
$ git diff --stat d71953e -- tests/  → （空）   # tests 零改动（未放宽任何断言、未加 try/catch）
$ git diff --name-status d71953e..HEAD
M	package.json
A	reports/.lane-r4-restore-start.txt
A	reports/newapi-r4-restore-20261202.md
A	reports/newapi-r4-restore-20261202/scripts/{fresh_side.sh,run_chain.sh,verify_chain.mjs}
A	reports/newapi-r4-restore-20261202/logs/*
```

### 2.4 单 lane 纪律（并行 lane 互斥核验）

```
$ git diff --numstat origin/migration/colab-20261126 origin/migration/flaky-merge-20261202 -- package.json
（空）                                  # flaky-merge lane 的 package.json 与主头逐字节相同
$ git show origin/migration/flaky-merge-20261202:package.json → test:unit 145 段
```

本 lane 占有 `test:unit` 行期间（`d71953e` → 本分支头部），`migration/flaky-merge-20261202 @ 26ae31f8`
**未**改动该行 → 同一时刻只有一个 lane 改该行，纪律成立。本 lane 只追加链尾 3 段，未触碰任何既有段。

---

## §3 单套件门禁（R4 三套件真跑）

改前即在主头树上单独真跑（**它们当时不在链上**，故这是「恢复前的现状」而非「本 lane 的功劳」）：

```
$ node tests/test_respdir_registry.mjs          → rc=0   == RESULT: 2 passed, 0 failed
$ node tests/test_responses_input_file.mjs      → rc=0   # tests 18 / # pass 18 / # fail 0 / # skipped 0
$ node tests/test_reasoning_effort.mjs          → rc=0   24 passed, 0 failed
```

改后（作为链上段 146/147/148 由整链跑，rc 全 0，见 §4）：

```
seg146 rc=0 :: node tests/test_respdir_registry.mjs
seg147 rc=0 :: node tests/test_responses_input_file.mjs
seg148 rc=0 :: node tests/test_reasoning_effort.mjs
```

**R4 恢复期间 0 次改实现、0 次改测试口径**（三段在基线即绿；红只出现在 §6 的消融里）。

---

## §4 整链门禁（真跑 + 逐段扫描）

### 4.1 装置（两个环境都跑，两侧各一套独立 state）

- 无服务侧：`run_chain.sh <tree>`（逐段独立 `timeout 240`）
- 有服务侧：`fresh_side.sh <tree> <state> <port> <insp>`
  = fresh `--persist-to` state → `schema.sql` → `scripts/seed.py::build_sql('AdminPass123!')` → `wrangler dev`
  （装置参数沿用 `reports/nq02-const-verify-20261202` §6.2 已登记口径：`SSRF_PROTECTION_ENABLED:false`、
  OAuth/邮件 mock、`JWT_SECRET` dev 值），探测 `/api/status`=200 后才起跑。
- 环境变量：`BASE` / `GAP_E2E_BASE` / `BILLING_E2E_BASE` / `WRANGLER_VERIFY_PERSIST` 指向同一实例。

### 4.2 实测账法（**有服务侧**，post = 本分支）

```
$ node reports/newapi-r4-restore-20261202/scripts/verify_chain.mjs . logs/chain-post-srv.json 148
PASS A 整链段数 == 148 :: 实测 148
PASS B R4 三段在链上（③④⑥ 连续） :: 段号 [146,147,148]
PASS C PASS+FAIL+SKIP == 段数 且 SKIP ⊆ {115} :: PASS=147 FAIL=0 SKIP=1 total=148 hardFail=[]
PASS D 逐段内部 skip 扫描为空（SKIP-ENV 不计 PASS） :: []
PASS E R4 三段真跑 rc==0 :: rc=[0,0,0]
LEDGER segs=148 ran=148 PASS=147 FAIL=0 SKIP=1 skipSet=[115]
RESULT: GREEN
```

**账法：`PASS 147 + FAIL 0 + SKIP 1 == 148`，`SKIP 集合 = {115}`（唯一），一致性成立。**

### 4.3 段 115 的登记（不静默 skip）

```
$ grep '^115 ' chain-post-srv.json.tmp
115 124 node tests/test_subscription_payment.mjs     # 124 = timeout(240s)
$ grep -c '^  ok  -' logs/seg-115.txt
24                                                    # 前 24 条断言真跑全绿
$ tail -2 logs/seg-115.txt
  ok  - admin confirmation is idempotent; option recorded with actor
  info - POST /api/option/payment_config -> {"success":true,…}
```

= 段 115 在**有服务**下跑到「支付配置注入」一步后挂起（等待外部支付提供方/回调），
`timeout` 杀掉 → `rc=124`。**不是断言失败**，是**环境阻断**：登记为 `SKIP / BLOCKED-ENV`，
**不计 PASS**（账法里 SKIP 单列）。无服务侧同段为 `rc=2`（`fetch failed` @ `test_subscription_payment.mjs:139`）。

### 4.4 无服务侧（对照，证明 R4 三段不依赖服务）

```
$ node …verify_chain.mjs . logs/chain-post-noservice.json 148
tag=post segs=148 ran=148 fail_set=[115] internal_skip=[{seg63…},{seg119…},{seg121…}]
```

无服务侧 `FAIL={115}`、`PASS+FAIL+SKIP==148` 同样成立；但有 3 段出现**套件内部 skip 标签**
（#63 billing e2e 未接线、#119/#121 `route_matrix_e2e` 的 `BASE unreachable → live assertions not run`）。
按「`SKIP-ENV` 不得计 PASS」口径，**无服务侧不能作为整链结论**，故本报告以**有服务侧**为门禁口径
（§4.2 内部 skip 扫描为空）。这一点是本 lane 对 144 段旧口径的**收紧**，非放宽。

---

## §5 双侧对照（与基线主头同输入各跑一次）

| 侧 | 树 | 段数 | rc!=0 段 | FAIL 集 | 内部 skip |
| --- | --- | --- | --- | --- | --- |
| base | `d71953e`（主头，worktree `wt-base`，端口 8832） | 145 | `[115]` | `{115}` | `[]` |
| post | 本分支（端口 8830） | 148 | `[115]` | `{115}` | `[]` |

逐段比对（共同段 1..145）：

```
common(1..145) rc diff = []            # 逐段 rc 完全一致
base fail=[115]  post fail=[115]
FAIL 集对称差 = []                     # 必须为空 → 空
R4 segs 146-148 rc = 0,0,0
```

**FAIL 集 diff = ∅**；同时给出更强的 **rc 向量逐段相等**（1..145 全等）作为佐证。

---

## §6 消融（回退恢复点 → 必红；还原 → 全绿）

### A1 登记点消融（把 R4 恢复点整段回退 = 用主头 145 段树）

```
$ node …/verify_chain.mjs wt-base logs/chain-base-srv.json 148 ; echo rc=$?
FAIL A 整链段数 == 148 :: 实测 145
FAIL B R4 三段在链上（③④⑥ 连续） :: 段号 [0,0,0]
PASS C PASS+FAIL+SKIP == 段数 且 SKIP ⊆ {115} :: PASS=144 FAIL=0 SKIP=1 total=145
PASS D 逐段内部 skip 扫描为空 :: []
FAIL E R4 三段真跑 rc==0 :: rc=[null,null,null]
RESULT: RED      rc=1

$ node …/verify_chain.mjs . logs/chain-post-srv.json 148 ; echo rc=$?
… 全 PASS …
RESULT: GREEN    rc=0
```

→ 回退后整链**仍然全绿（144 PASS）但账法断言红**：这正是 R4 的害处所在（**绿而盲**），恢复点负载成立。

### A2/A3/A4 被守护代码单点消融（各 1 行，跑完即还原）

| 消融 | 单点改动（`src/protocol_convert.js`） | 对应段 | 红 | 还原后 |
| --- | --- | --- | --- | --- |
| A2（③） | `:2320` `convertReply(to, from, …)` → `convertReply(from, to, …)`（即 D1 原 bug） | `test_respdir_registry.mjs` | **rc=1，0 passed / 2 failed** | rc=0，2/2 |
| A3（④） | `const raw = typeof fields.file_data === 'string' ? … : '';` → `const raw = '';`（丢弃 inline file） | `test_responses_input_file.mjs` | **rc=1，# pass 8 / # fail 10** | rc=0，18/18 |
| A4（⑥） | `THINKING_EFFORT_PERCENT` 的 `high: 80` → `high: 70` | `test_reasoning_effort.mjs` | **rc=1，4 failed** | rc=0，24/24 |

消融后 `git status --porcelain src/` 为空（已逐字节还原），且 `git diff d71953e -- src/` 仍为空。

---

## §7 复现命令

```bash
# 0) 独占克隆 + 分支（不在共享根开树）
git clone --filter=blob:none --no-single-branch https://github.com/stickland1101/newapi <lane>/repo
cd <lane>/repo && git checkout migration/r4-restore-20261202
git ls-remote origin refs/heads/migration/r4-restore-20261202     # 期望 = 本分支头部

# 1) R4 定位（§1）
git merge-base --is-ancestor 2820766 origin/migration/colab-20261126; echo "未合入期望: 1"
node -e 'const p=require("./package.json");console.log(p.scripts["test:unit"].split("&&").length)'   # 148

# 2) 单套件
node tests/test_respdir_registry.mjs        # 2 passed
node tests/test_responses_input_file.mjs    # 18 pass / 0 fail
node tests/test_reasoning_effort.mjs        # 24 passed

# 3) 有服务侧整链（装置）
cp -al <shared>/node_modules ./node_modules          # 仅取依赖，不开共享树
bash reports/newapi-r4-restore-20261202/scripts/fresh_side.sh "$PWD" /tmp/st-r4 8830 8831
BASE=http://127.0.0.1:8830 GAP_E2E_BASE=http://127.0.0.1:8830 BILLING_E2E_BASE=http://127.0.0.1:8830 \
WRANGLER_VERIFY_PERSIST=/tmp/st-r4 \
  bash reports/newapi-r4-restore-20261202/scripts/run_chain.sh "$PWD" /tmp/chain-post-srv.json post-srv

# 4) 账法校验（§4.2 / §6-A1）
node reports/newapi-r4-restore-20261202/scripts/verify_chain.mjs . /tmp/chain-post-srv.json 148

# 5) 双侧对照（§5）
git worktree add --detach wt-base d71953e8 && cp -al <shared>/node_modules wt-base/node_modules
bash reports/newapi-r4-restore-20261202/scripts/fresh_side.sh "$PWD/wt-base" /tmp/st-base 8832 8833
BASE=http://127.0.0.1:8832 GAP_E2E_BASE=http://127.0.0.1:8832 BILLING_E2E_BASE=http://127.0.0.1:8832 \
WRANGLER_VERIFY_PERSIST=/tmp/st-base \
  bash reports/newapi-r4-restore-20261202/scripts/run_chain.sh "$PWD/wt-base" /tmp/chain-base-srv.json base-srv

# 6) 消融（§6）—— 单点改、跑、`git checkout -- src/` 还原
sed -i '2320s/convertReply(to, from, reply, opts)/convertReply(from, to, reply, opts)/' src/protocol_convert.js
node tests/test_respdir_registry.mjs; rc=$?; git checkout -- src/protocol_convert.js   # 期望 rc=1
```

---

## §8 已知边界 / 未做项

1. **段号口径漂移**：任务书「144 段」= 主头 `06d496c` 之前的基线；实测主头 `d71953e` = **145 段**，
   本分支 = **148 段**（R4 = 146/147/148）。报告全程用实测值，未套 144。若合并刀按 144 校验会误判，
   请以 `verify_chain.mjs` 的实测账法为准。
2. **段 115 仍为 BLOCKED-ENV**：有服务侧 `rc=124`（timeout，卡在支付配置注入后的外部回调），
   前 24 条断言真跑绿。**本 lane 未解除该阻断**（需真实支付提供方 / `PAYMENT_API_BASE`），
   只保证它被**显式登记为 SKIP 且不计 PASS**。它与 R4 无关。
3. **无服务侧不能作整链结论**：#63/#119/#121 会出现套件内部 skip（live 断言未跑）。
   本报告采用有服务侧，并在 §4.4 保留该对照。
4. **未跑回测 1004 用例**：本 lane 改动面只有 `package.json` 一行（+ 报告/脚本），
   `src/**`/`tests/**` 与主头逐字节相同（§2.3），故回测不构成本刀的证据增量；
   如需，合并刀在合并后统一跑（`python3 tests/backtest.py --mode local`）。
5. **未合并**：分支-only，未 push `migration/colab-20261126`、未 force push。合并另派合并刀；
   合并前请复核主头是否继续漂移（本 lane 收尾实测 `d71953e`）。
6. **`flaky-merge` lane 的 `package.json` 并行动作**：收尾核验时 `26ae31f8` 的 `package.json`
   与主头逐字节相同（未动 `test:unit`）；合并刀若在其后改动，需重新比对第 12 行。
7. **日志文件名**：仓库 `.gitignore` 含 `*.log`，故原始日志统一以 `.txt` 交付
   （`reports/newapi-r4-restore-20261202/logs/*.txt`），内容为原始 stdout/stderr 未加工。
8. **报告内凭据**：无。正文出现的 `AdminPass123!` / `dev-only-insecure-secret-change-me` 为
   仓库既有 dev 字面量（测试夹具），非真凭据。

---

## §9 判定

| 项 | 结果 | 关键证据 |
| --- | --- | --- |
| R4 定位 | **PASS** | 定义 `2820766` 原文 + `merge-base` 未合入 + 主头三套件 `exists=Y inChain=0` |
| 检查点先行 | **PASS** | `7ed1495`「检查点：R4 现状取证」先于 `f1a08d7`（改 `test:unit`） |
| 改动面 | **PASS** | `package.json` 单行；`git diff --numstat` = `1 1`；前缀 145 段逐段相同 |
| 单套件 | **PASS** | 2/18/24 全绿（基线即绿，未改实现/口径） |
| 整链账法 | **PASS** | `PASS 147 + FAIL 0 + SKIP 1 == 148`，`SKIP={115}`，内部 skip 空 |
| 双侧对照 | **PASS** | FAIL 集对称差 ∅；共同段 rc 向量逐段相等 |
| 消融 | **PASS** | A1 账法红/还原绿；A2 0/2、A3 8p10f、A4 4f → 还原 2/2、18/18、24/24 |
| 分支纪律 | **PASS** | 仅 push `migration/r4-restore-20261202`；主头未动；无 force push |

NEWAPI-R4-RESTORE-DONE
