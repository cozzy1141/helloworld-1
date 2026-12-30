# NQ-02 ⑤ 串行合入 `migration/colab-20261126` — 合并报告（本轮唯一一刀，1534 重试）

> 状态：**已合入，五道门禁全过**。合并类任务，单刀，`--no-ff`，未 force-push，未合 NQ-02 ③④，未动 `package.json`（含 `:11` 单行链，0 行）。
> 依据：1492 §5.3 增量口径 + 1515（NQ-05 lane）门禁 2b 配方。本 lane 的 **1534 前次尝试**因环境故障（dev worker 在 824 行处停机，疑似 11:10 租约轮换）未产出任何 push，主头/分支均未被改动；本轮按"停机 reseed → 启动 worker → `--no-reseed`"配方重做，一次通过。
> 本 lane 只写盘：**本报告** + 合并结果（3 个文件，全部来自 `10ce9fac`）。
> 报告末行 marker：`NEWAPI-NQ02-ASSISTANT-FIRST-MERGE-DONE`

---

## 0. 一句话结论

`migration/nq02-assistant-first-20261201 @ 10ce9fac` 已用 **`--no-ff` 一次合并提交 `8cba88a0`** 合入主头 `90ef4772`，**0 冲突**（实合树 `4eb35918` 与合前 `git merge-tree` 预演树**逐字符相同**），文件面实测 **3 文件 +443/−0**（`src/protocol_convert.js` +14、`tests/test_responses_claude_first_user.mjs` +199、报告 +230）。五道门禁在合并树上实跑全过：新测试 **12 ok / 0 not ok**、整链 2a **全 1288 行 diff 0**、2b **失败名单 diff 0 + 归一化整链 diff 0**、全量回测 **1004 条名单 diff 0**、相邻回归 **35/12/43/57 全绿**、`package.json` blob **前后同 sha**。

---

## 1. 与 1534 前次尝试的差异（重试方法说明）

| 项 | 1534（失败，环境故障） | 本轮（1535） |
|---|---|---|
| 合并提交 | 曾算出 `0e99de12`（parents `90ef477`+`10ce9fac`），**未 push** | `8cba88a0`（同一对 parents，全新一次 `--no-ff`），**已 push** |
| 门禁 1/2a/3/4 | 通过 | 通过（逐项见 §4） |
| 门禁 2b | **post-run 在 824 行截断**（dev worker 死掉） | 通过：**3015 行，NOT OK 30，归一化 diff 0 行** |
| 配方差异 | 回测自动 reseed 与运行中 worker 抢同一 SQLite | **停机 reseed → 启动 worker → `--no-reseed`**（1515 配方），全程单个 worker 实例 |

**失败归因（承接 1534 的判定，不在本 lane 翻案）**：环境故障，非合并逻辑问题——合并 0 冲突、dry-run 树与实合树 identical，本轮重做复现了同样的 0 冲突结果。

---

## 2. 环境自举与隔离

- 控制面工具在本租约不存在（`command -v sync-interface` 无输出），故"远程一致性"证据面为 **`git ls-remote` + `git rev-parse` 头值**（与 1515 同口径）。
- 凭据：`credential.helper=/tmp/gh-cred-helper.sh`（脚本内读 `/tmp/.ghtok`），仓库 `.git/config` **无 token 明文**。
- 自建 clone：`/work/newapi/nq02-merge-20261201/repo`，**`--depth 1 --filter=tree:0 --single-branch`**（未用全量 clone、未用 `--filter=blob:none`），node_modules 由同租约既存 wrangler 拷贝，未联网重装。
- 浅克隆判不了 ancestry 时**只加深 4 层**：`wc -l < .git/shallow` = 2（非全量）。

```console
$ git merge-base 90ef4772 10ce9fac
318f9d4703098a8ff8baef0ab1910cda46ff0b6e
$ git merge-base --is-ancestor 90ef4772 10ce9fac ; echo rc=$?
rc=1                     # 非 ff 场景，--no-ff 名副其实
```

---

## 3. 合前核对与合并提交

```console
# 合并前一刻实测远端（合并后再次实测见 §6）
$ git ls-remote origin migration/colab-20261126 migration/nq02-assistant-first-20261201
90ef4772add9f81e787ec20a0c04c3afd8b0dc3e	refs/heads/migration/colab-20261126
10ce9fac2d5c8d697f11f27f9fd0663840c7f6fe	refs/heads/migration/nq02-assistant-first-20261201
# 头值与规格一致 => 主头未被并行 lane 推进，无需 rebase，未取新基线
```

| 项 | 值 |
|---|---|
| **合并提交 sha** | `8cba88a027b152a30982d462e9d4c9e36a12e96e` |
| **parents** | `90ef4772add9f81e787ec20a0c04c3afd8b0dc3e`（主头）+ `10ce9fac2d5c8d697f11f27f9fd0663840c7f6fe`（NQ-02 ⑤ 支） |
| 合并树 OID | `4eb3591891bfa1433d9b5f65c393f834faf82ce6` — 与 `git merge-tree --write-tree` 预演树**逐字符相同** |
| 预演结果 | `rc=0`，无 `CONFLICT` 段、无 unmerged 路径 |
| 文件面实测（`git diff --numstat HEAD^1 HEAD`） | `reports/nq02-assistant-first-20261201.md` 230/0 · `src/protocol_convert.js` 14/0 · `tests/test_responses_claude_first_user.mjs` 199/0 → **3 文件 +443/−0** |
| 越界检查（`git diff --name-only HEAD^1 HEAD`） | 仅上述 3 个文件；**不含** `package.json`、`src/billing_expr.js`、`src/channel_types.js`、`test_responses_claude_equiv.mjs` |

```console
$ git rev-list --parents -n1 HEAD
8cba88a027b152a30982d462e9d4c9e36a12e96e 90ef4772add9f81e787ec20a0c04c3afd8b0dc3e 10ce9fac2d5c8d697f11f27f9fd0663840c7f6fe
$ git rev-parse HEAD^{tree}
4eb3591891bfa1433d9b5f65c393f834faf82ce6
$ git rev-parse HEAD:src/protocol_convert.js 10ce9fac:src/protocol_convert.js
19964d689074777cfb569bd16623ee7f848198e4
19964d689074777cfb569bd16623ee7f848198e4   # 合并树内 = 分支侧 blob，未被主头覆盖、无隐性改动
```

---

## 4. 合后五道门禁（逐项实测；对照基线 = 合入前同一棵树 `90ef4772`，同一配方、同一 clone、同一端口 8799）

```bash
# 隔离 Worker（8799，不占 8787）+ 本 clone 自己的 .wrangler 状态；两次运行严格同配方
./node_modules/.bin/wrangler d1 execute newapi-db --local --file schema.sql
# worker 停机时 seed（避免与 dev 抢同一 SQLite）
python3 scripts/seed.py --local --reset --admin-password 'AdminPass123!'
./node_modules/.bin/wrangler dev --local --port 8799 --ip 127.0.0.1 &
```

| # | 门禁 | 口径 | 合入前（`90ef4772`） | 合入后（`8cba88a0`） | 判定 |
|---|---|---|---|---|---|
| 1 | `tests/test_responses_claude_first_user.mjs` | `ok` / `not ok` 计数 + rc | 文件不存在（支外新增） | **12 ok / 0 not ok，`12/12 passed`，rc=0** | ✅ |
| 2a | `npm run test:unit`（原链，无 `BASE`） | `not ok` 增量 + 逐行 diff | 1288 行，`ok` 961，`not ok` **0**，barrier 第 1266 行 `channel_priority: 30 passed, 0 failed`，第 1277 行 `ECONNREFUSED 127.0.0.1:8787` | 1288 行，`ok` 961，`not ok` **0**，**barrier 同在第 1266 行、同样文本**；**全 1288 行 diff 0 行** | ✅ |
| 2b | `BASE=http://127.0.0.1:8799 npm run test:unit`（越过 8787 墙） | 行数 + `NOT OK` 名单集 + 归一化整链 diff | 3015 行，`NOT OK` **30**，`not ok` 0，停在 `test_gap004_mj.mjs`（`== 41/71 passed, 2 skipped`） | 3015 行，`NOT OK` **30**，`not ok` 0，**同套件同汇总行停止** | ✅ 失败名单 **diff 0 行**；归一化整链 **diff 0 行** |
| 3 | 全量回测 `python3 tests/backtest.py --mode local --base http://127.0.0.1:8799 --no-reseed` | PASS/FAIL/SKIP 名单（去 `:: 详情`）逐行 diff | **879/1004 passed（3 skipped）**：PASS 879 / FAIL 122 / SKIP 3 | **879/1004 passed（3 skipped）**：PASS 879 / FAIL 122 / SKIP 3 | ✅ FAIL 名单 **diff 0 行**；全 1004 条名单 **diff 0 行** |
| 4 | 相邻回归（逐个跑） | 末行计数 | `test_protocol_convert` 35/0 · `test_channel_types` 12/0 · `test_channel_health` 43/0 · `test_billing_expr_gap037` 57/0 | **完全相同**：35/0 · 12/0 · 43/0 · 57/0（两侧摘要逐行 diff 0） | ✅ |
| 5 | 一致性 | parents / 树 / 文件面 / `package.json` blob | — | 两父 = `90ef4772`+`10ce9fac`；树 `4eb35918` = 预演树；文件面 3 个与预检一致；`package.json` blob `bc46e08d…` 与 `:11` sha256 `b6e1e646…75069f3` 前后同值 | ✅ |

**门禁 1 原始摘录**（该文件用自带 `t()` 断言器 + 末尾 `12/12 passed` 汇总；`node --test` 只见 1 个顶层"test"条目，故以直跑计数为准，二者都贴）：

```console
$ node tests/test_responses_claude_first_user.mjs ; echo rc=$?
ok 1 - ⑤ assistant first → rendered roles start with user
…
ok 12 - ⑤ injected prefix is a fresh object per request (no shared mutable state)

12/12 passed
rc=0
$ grep -c '^ok ' gate1-post-direct.log        # 12
$ grep -c '^not ok' gate1-post-direct.log     # 0
$ node --test tests/test_responses_claude_first_user.mjs | tail -8
1..1
# tests 1
# pass 1
# fail 0        # 顶层 harness 条目；12 条断言明细见上（日志 gate1-post.log 内含 # ok 1 … # ok 12）
```

**门禁 2a 原始摘录**：

```console
$ wc -l gate2a-baseline.log gate2a-post.log
1288 1288
$ grep -cE '^[[:space:]]*ok[[:space:]]'  gate2a-baseline.log   # 961  (post 同为 961)
$ grep -cE '^[[:space:]]*not ok'         gate2a-baseline.log   # 0    (post 同为 0)
$ diff gate2a-baseline.log gate2a-post.log | wc -l
0                                   # 全 1288 行逐行相同（含末尾 barrier 崩溃栈）
1266:channel_priority: 30 passed, 0 failed
1277:  [cause]: Error: connect ECONNREFUSED 127.0.0.1:8787
```

**门禁 2b 原始摘录**：

```console
$ wc -l gate2b-baseline.log gate2b-post.log
3015 3015
$ grep -c 'NOT OK' gate2b-baseline.log   # 30   (post 同为 30)
$ tail -2 gate2b-post.log
== 41/71 passed, 2 skipped
gate2b_rc=1
$ diff f2b-base.txt f2b-post.txt | wc -l       # 30 条 NOT OK 名单集
0
$ bash norm.sh gate2b-baseline.log > n2b-base.txt ; bash norm.sh gate2b-post.log > n2b-post.txt
$ diff n2b-base.txt n2b-post.txt | wc -l
0
$ diff gate2b-baseline.log gate2b-post.log | wc -l
192                                # 全部为易变 token，见下
```

> 归一化口径（本 lane 的 `norm.sh`，与 1515 同类）：`(node:<PID>)`→`(node:PID)`、`Ran N tests in Xs`、`duration_ms`、`in Nms`、`src/index.js:<行>`→`LINE`、`sk-*`、`reqid`、ISO 时间戳、`0xHEX`、随机 `task_<hex>`。归一化前 192 行差异的构成：`(node:PID)` 各 34、`duration_ms` 各 12、随机 `task_<hex>` 1、`Ran N tests in Xs` 1，以及 `ExperimentalWarning: SQLite` 的**输出行序漂移**（同一行文本，位置不同）。**无任何断言结果差异**。这 30 条 `NOT OK` 全是环境类（支付凭据未设、`invoice`/`subscription` 需外部密钥、provider 出网被拒），基线逐条同名单。

**门禁 3 原始摘录**：

```console
$ tail -2 gate3-baseline.log ; tail -2 gate3-post.log
==> 879/1004 passed（3 skipped）. reports: …/reports/backtest-local.json
gate3_rc=1
==> 879/1004 passed（3 skipped）. reports: …/reports/backtest-local.json
gate3_rc=1
$ diff fail-baseline.txt fail-post.txt | wc -l     # 122 条 FAIL 名单
0
$ diff all-baseline.txt all-post.txt | wc -l       # 全 1004 条 PASS/FAIL/SKIP 名单
0
```

**门禁 4 原始摘录**：

```console
--- tests/test_protocol_convert.mjs ---   == RESULT: 35 passed, 0 failed ==
--- tests/test_channel_types.mjs ---      == RESULT: 12 passed, 0 failed ==
--- tests/test_channel_health.mjs ---     43 passed, 0 failed
--- tests/test_billing_expr_gap037.mjs --- billing_expr: 57 passed, 0 failed
# 两次运行的摘要行 diff 0 行
```

**门禁 5 原始摘录**：

```console
$ git rev-parse HEAD^1 ; git rev-parse HEAD^2
90ef4772add9f81e787ec20a0c04c3afd8b0dc3e
10ce9fac2d5c8d697f11f27f9fd0663840c7f6fe
$ for r in 318f9d47 90ef4772 10ce9fac HEAD; do printf '%s %s\n' "$r" "$(git rev-parse $r:package.json)"; done
318f9d47 bc46e08d38b98d5cc98dd42ee055fdf9b630b9b4
90ef4772 bc46e08d38b98d5cc98dd42ee055fdf9b630b9b4
10ce9fac bc46e08d38b98d5cc98dd42ee055fdf9b630b9b4
HEAD     bc46e08d38b98d5cc98dd42ee055fdf9b630b9b4
$ git hash-object package.json
bc46e08d38b98d5cc98dd42ee055fdf9b630b9b4
$ sed -n '11p' package.json | sha256sum
b6e1e6460b18d9e157dd216b447a8666a3eb3a1c44a0fd76fb0955f7a75069f3  -
```

### 环境类截止点与偏差登记（按 1492 §5.3 口径判，不计回归）

1. **门禁 2a 的 8787 截止点**：`tests/test_gap023_pat_wiring.mjs` 需活 Worker；本 lane 两次跑时 8787 均无人监听 → 第 1277 行 `ECONNREFUSED 127.0.0.1:8787`。两侧 **全 1288 行 diff 0**，`not ok` 均为 0，故按"`not ok` 增量 0 + 截至 barrier（第 1266 行）逐行 diff 0"判绿（本轮比 1515 更干净：连末尾崩溃栈都逐字相同）。
2. **门禁 3 的基线是 `879/1004`（FAIL 122），不是任务书引用的 `880/1004`（FAIL 121）**。差异是**唯一一条** `redeem welcome code`：

   ```console
   $ grep -n "redeem welcome code" gate3-baseline.log gate3-post.log
   gate3-baseline.log:55:  FAIL redeem welcome code :: {'success': False, 'message': '兑换码已被使用'}
   gate3-post.log:55:      FAIL redeem welcome code :: {'success': False, 'message': '兑换码已被使用'}
   $ diff <(FAIL名单 1515 lane) <(FAIL名单 本 lane 基线)
   114a115
   >   FAIL redeem welcome code
   ```

   原因：该用例兑换**固定种子码 `WELCOME-2026`**，而本 lane 的门禁**顺序**为 2b（`npm run test:unit`，其中的 topup 套件在 8799 上真的兑换了该码）→ 3（回测），故回测时该码已被消费。**这是 D1 状态序列效应，与代码无关，且两棵树的行为逐字相同**（同一条 FAIL 名、同一条中文消息）。门禁判定按增量口径：**FAIL 名单 diff 0 行、全 1004 条名单 diff 0 行**，通过；本报告**不宣称"880/1004"或"1004 全绿"**。
3. **门禁 2b 的 30 条 `NOT OK`** 与门禁 3 的 122 条 `FAIL` 均为本环境不可复现项（支付/邮件密钥缺失、`miniflare` 端口白名单、provider 出网被拒、dev var 未开），基线与合并树**逐条同名单**。
4. **Worker 稳定性（本轮重点）**：严格按 1515 配方——**worker 停机时 `seed --reset`，再启动 worker，回测/整链全程 `--no-reseed`**；两次运行各只有一个 `wrangler dev` 实例、各自独立的 `.wrangler` SQLite。**2b post-run 未再截断**（3015 行完整跑完到 `== 41/71 passed, 2 skipped`），无需"fresh worker 重试一次"的备用路径。
5. 回测会覆写被跟踪的 `reports/backtest-local.{json,md}`；两次跑完均 `git checkout --` 复原，**未把回测产物带进任何提交**。

---

## 5. 变更语义与残余（只登记，不改别人文件）

| 项 | 内容 |
|---|---|
| 行为变更 | **窄修 1 处、纯追加**：`src/protocol_convert.js` 的 `openAIMessagesToAnthropic` 末尾 +14 行 —— 当渲染出的 messages 非空且首条不是 `user` 时，`unshift({ role:'user', content:[{ type:'text', text:'...' }] })`，逐字取自上游 `ensureClaudeMessagesStartWithUser`（`bea3616473`）。空会话仍返回 `messages: []`（1445 §3.2-2.8 DIFF-OK 行为不变）；其余消息不重排、不合并、不改写。 |
| 未改 | `package.json`（含 `:11` 单行链，0 行）、`tests/test_responses_claude_equiv.mjs`（其 2 条红断言是 NQ-03 合入后已知状态，另案处理，本 lane 不翻期望值）、`src/billing_expr.js`、`src/channel_types.js`、`src/index.js`。 |
| 未入链 | `tests/test_responses_claude_first_user.mjs` 尚未接入 `package.json:11` 链（按 A 表串行纪律，本 lane 不得改 `:11`）。零保护窗口延续到**专门的链 lane** 串行追加为止；期间靠本报告的手动复跑（12/12）保护。 |
| 回滚 | `git revert -m 1 8cba88a027b152a30982d462e9d4c9e36a12e96e`（单刀撤回 3 文件），不影响 NQ-03/04/05。 |

---

## 6. 纪律合规自检 + 收尾自证

| 检查 | 实测 |
|---|---|
| 只推主头 | `git push origin HEAD:refs/heads/migration/colab-20261126`（合并提交 + 本报告 docs 提交，同一分支） |
| 不 force-push | 推送为普通快进 `90ef477..8cba88a`（无 `+`/`--force`） |
| push 前实测主头/支头 | `git ls-remote` 见 §3：`90ef4772` / `10ce9fac`，与规格一致 |
| 零冲突、一次合并 | `merge-tree` 预演 `rc=0`；单次 `git merge --no-ff` 产出唯一合并提交，无二次修正提交 |
| 不合 NQ-02 ③④ | 合并提交仅两父（`90ef4772`、`10ce9fac`） |
| 不动 `package.json` | blob `bc46e08d…` 前后同值；`:11` sha256 同值；numstat 0 行 |
| 不改无关文件 | `git diff --name-only HEAD^1 HEAD` = 3 个文件（全部来自 `10ce9fac`） |
| 不落密钥 | 报告与提交信息无 token；凭据仅以 helper 路径形式引用；`.git/config` 无明文 |
| 不生成 parquet / 不调 rclone | 未执行 |

```console
# 收尾自证（推送后实测）
$ git ls-remote origin migration/colab-20261126
8cba88a027b152a30982d462e9d4c9e36a12e96e	refs/heads/migration/colab-20261126
$ git log --oneline -3
8cba88a merge: NQ-02 assistant-first (ensure Claude messages start with user)
90ef477 docs(merge): NQ-05 deepseek endpoints merged into migration/colab-20261126 (gate report)
8111161 merge: NQ-05 deepseek endpoints
```

> 注：上文 `git log --oneline -3` 取于**报告提交之前**；报告提交推送后的新主头与 log 见本仓 `git log --oneline -2`（顶层为 `docs(merge): NQ-02 assistant-first … gate report`，其下为 `8cba88a`），远端头值以最后一次 `git ls-remote` 为准，逐条贴在交付消息中。

---

## 7. 复跑配方（可复制）

```bash
cd /work/newapi/nq02-merge-20261201/repo
./node_modules/.bin/wrangler d1 execute newapi-db --local --file schema.sql
python3 scripts/seed.py --local --reset --admin-password 'AdminPass123!'   # worker 必须停机
./node_modules/.bin/wrangler dev --local --port 8799 --ip 127.0.0.1 &
node tests/test_responses_claude_first_user.mjs                          # 12/12, rc=0
npm run test:unit                                                        # 1288 行，not ok 0（8787 墙处截止）
BASE=http://127.0.0.1:8799 npm run test:unit                             # 3015 行，NOT OK 30
python3 tests/backtest.py --mode local --base http://127.0.0.1:8799 --no-reseed  # 879/1004（3 skipped）
node tests/test_protocol_convert.mjs      # 35/0
node tests/test_channel_types.mjs         # 12/0
node tests/test_channel_health.mjs        # 43/0
node tests/test_billing_expr_gap037.mjs   # 57/0
```

NEWAPI-NQ02-ASSISTANT-FIRST-MERGE-DONE
