# 串行合入：D1 respdir 修复 + square_usage 入链（merge-respdir-squarechain-20261201）

- **lane**：合并（只推 `migration/colab-20261126`，不合 `main`）
- **后端**：**pi-remote（Colab 远端）**
- **仓库**：`stickland1101/newapi`
- **主头（合前）**：`migration/colab-20261126 @ 30a51e39e5c4fea43ca9f2717f04c9df4cee3c5a`（`ls-remote` 复核一致，未前移）
- **合入源（串行，先后固定）**
  1. `migration/nq02-respdir-fix-20261201 @ 9c6820b3db7cbf44e586125d0f573faa148efb44`（D1 跨协议非流式响应方向修复，1602 DONE）
  2. `migration/testchain-square-20261201 @ d3df83659f9939b3d21b6a5112321826f51a7b43`（`square_usage` 入 `test:unit` 链，1605 DONE）
- **合并提交**：`81520ccaf08ee8b41dfb6525451c11ce76b509b4`（刀 1）→ `2ae6cc09f2c81be9e8ce6fe46b7903316dc52554`（刀 2，最终合并头）
- **结论一句话**：两刀均 `merge-tree` 干跑 0 冲突后 `--no-ff` 真合；五闸门按 1492 §5.3「增量 0」口径全部通过（新测试 2/2 + 18/18、`test:unit` 整链归一化 diff 0、回测 FAIL 名单 diff 0、相邻回归 35/12/43/57、`src`/`package.json` 改动面与规格逐项吻合）。

---

## 0. 执行纪律自证

| 纪律项 | 状态 | 证据 |
|---|---|---|
| 网关预检（开工首条命令） | ✅ | `curl -s -o /dev/null -w "%{http_code} %{time_total}" --max-time 10 https://gptload.stickland.top/v1/models` → `401 1.104795`（首连 TLS 冷启动）→ 复测 3 次 `401 0.645197` / `401 0.254580` / `401 0.267109`，均 <1s；全程无 `Retrying` |
| 远端先验（开工 `ls-remote` 复核） | ✅ | `30a51e3…` / `9c6820b…` / `d3df836…` 三者与规格逐字相同；`migration/colab-20261126` 未前移、两源分支均**未**在树内 → 执行合并，非 ALREADY-MERGED |
| 干净 worktree（脏树不触碰） | ✅ | `git worktree add --detach /home/collin/wt-rsmerge 30a51e3`、`/home/collin/wt-rsbase 30a51e3`；`/work/newapi` 脏树（`public/i18n/*.json` 等未提交改动）**全程只读未触碰** |
| sparse 清单含 `public/` | ✅ | 两 worktree 均 `git sparse-checkout set --no-cone '/*' '!/*/' '/.github/' '/public/' '/reports/' '/scripts/' '/src/' '/tests/'`（`public/` 在列，`ls` 可见） |
| 串行（同一 lane 依次两刀，不并行） | ✅ | 刀 1 完成后才做刀 2 的 `merge-tree` 干跑与真合 |
| `merge-tree` 干跑 0 冲突后才真合 | ✅ | 刀 1 预演树 `bd611804…` rc=0；刀 2 预演树 `2714fe2c…` rc=0；实合 tree 与预演**逐字节相同** |
| 检查点先推（开工 15 min 内） | ✅ | 合并提交一生成即推 `migration/respdir-square-merge-ckpt-20261201`（开工 17:35 CST → 检查点 17:45 CST），之后才跑五闸门 |
| 无全量 clone / 无 `--filter=blob:none` / 无本地打包 | ✅ | 全程仅用既有 `tree:0` 控制面仓；两 worktree 复用同一 `node_modules`（软链，不新增依赖） |
| 未 force-push / 未碰其它分支 / 未合 `main` | ✅ | 只推 `migration/colab-20261126` 与检查点分支 |
| 回测覆写的 `reports/backtest-local.{json,md}` 不入提交 | ✅ | 两侧回测后 `git checkout --`，`git status --porcelain` 干净 |
| 凭据不落盘 | ✅ | 所有 push 输出经 `sed` 打码；本报告不含任何 token |

---

## 1. 刀 1：D1 跨协议非流式响应方向修复

```console
$ git merge-tree --write-tree --name-only 30a51e3 9c6820b3
bd611804e47357a254409478fce8ac24ffef1982      # rc=0，无冲突名输出
$ git merge --no-ff 9c6820b3                    # → 81520cc
$ git rev-list --parents -1 81520cca
81520ccaf08ee8b41dfb6525451c11ce76b509b4 30a51e39e5c4fea43ca9f2717f04c9df4cee3c5a 9c6820b3db7cbf44e586125d0f573faa148efb44
$ git rev-parse 81520cca^{tree}
bd611804e47357a254409478fce8ac24ffef1982      # == 预演树
```

改动面（`git diff --stat 30a51e3 81520cca`）：

```
 reports/fix-respdir-20261201.md | 150 ++++++++++++++++++++++++++++++++++++++++
 src/protocol_convert.js         |   8 ++-
 tests/test_respdir_registry.mjs |  76 ++++++++++++++++++++++++++
 3 files changed, 233 insertions(+), 1 deletion(-)
```

核心 diff（`src/protocol_convert.js`，registry `response()`）：

```diff
     response(reply, opts = {}) {
-      return convertReply(from, to, reply, opts);
+      // Registry keys are (from = client wire, to = channel wire), but a
+      // non-streaming reply arrives in the *channel* wire and must be
+      // converted to the client wire. ...
+      return convertReply(to, from, reply, opts);
     },
```

`src/protocol_convert.js` blob：`a541b627…` → `9227c495…`（+7/−1，与规格「protocol_convert.js +7/-1」逐字吻合）。

## 2. 刀 2：`square_usage` 入 `test:unit` 链

```console
$ git merge-tree --write-tree --name-only 81520cca d3df8365
2714fe2cda3eedd05807a083cd7055e9dc85f8ce      # rc=0，无冲突名输出
$ git merge --no-ff d3df8365                    # → 2ae6cc0
$ git rev-list --parents -1 2ae6cc09
2ae6cc09f2c81be9e8ce6fe46b7903316dc52554 81520ccaf08ee8b41dfb6525451c11ce76b509b4 d3df83659f9939b3d21b6a5112321826f51a7b43
$ git rev-parse 2ae6cc09^{tree}
2714fe2cda3eedd05807a083cd7055e9dc85f8ce      # == 预演树
```

改动面：`package.json | 2 +-`、`reports/chain-square-usage-20261201.md | 188 +++`（新增报告）。

`package.json:11` 唯一一行变化（插入点紧邻 `test_channel_priority.mjs`）：

```
-test_channel_priority.mjs && node tests/test_gap023_pat_wiring.mjs
+test_channel_priority.mjs && node tests/test_square_usage.mjs && node tests/test_gap023_pat_wiring.mjs
```

## 3. 合并后总改动面（`git diff --numstat 30a51e3 HEAD`）

```
1	1	package.json
188	0	reports/chain-square-usage-20261201.md
150	0	reports/fix-respdir-20261201.md
7	1	src/protocol_convert.js
76	0	tests/test_respdir_registry.mjs
```

`src/` 下仅 `src/protocol_convert.js` 一个文件 → 规格「src 仅 respdir 修复面」成立。

---

## 4. 五闸门实测（1492 §5.3「增量 0」口径；改前 = `/home/collin/wt-rsbase @ 30a51e3`，改后 = `/home/collin/wt-rsmerge @ 2ae6cc0`）

| # | 闸门 | 判据 | 改前（30a51e3） | 改后（2ae6cc0） | 结论 |
|---|---|---|---|---|---|
| ① | 新单测单跑 | 全绿 | n/a（两测试文件均不在改前树） | `test_respdir_registry.mjs` **2 passed, 0 failed**；`test_square_usage.mjs` **18 passed, 0 failed** | ✅ 2/2 + 18/18 |
| ② | `npm run test:unit` 整链 | 日志归一化 diff 0，中止点同文件同行 | 1286 行（归一化后 1285），`ok` **961**，`not ok` **0**，rc=1（`test_gap023_pat_wiring.mjs:57` 断言中止） | 1306 行（归一化 1285，剔除本刀新入链 20 行），`ok` **979** = 961+18，`not ok` **0**，rc=1（**同文件同行**中止） | ✅ diff **0 行** |
| ③ | 全量回测（`:8799`/`:8798`，`--no-reseed`） | FAIL 名单逐行 diff | **880/1004 passed（3 skipped，FAIL 121）** | **880/1004 passed（3 skipped，FAIL 121）** | ✅ FAIL 名单 diff **0 行**（全 1001 名单 diff 亦 0） |
| ④ | 相邻回归（1492 配方 4 套） | 末行计数 | 35/0 · 12/0 · 43/0 · 57/0 | 35/0 · 12/0 · 43/0 · 57/0 | ✅ 逐一相同 |
| ⑤ | 改动面 | `src/` 仅 respdir 面；`package.json` 仅 square 一行 | — | `src/protocol_convert.js` +7/−1（无其它 src）；`package.json` 1/1（单行改写）；余为 2 报告 + 1 新测试 | ✅ |

### 4.1 闸门 ① 原文

```console
$ cd /home/collin/wt-rsmerge && node tests/test_respdir_registry.mjs
  ok  - registry response(): OpenAI client <- Anthropic channel keeps text and OpenAI shape
  ok  - registry response(): Anthropic client <- OpenAI channel keeps text and Anthropic shape

== RESULT: 2 passed, 0 failed          # rc=0

$ node tests/test_square_usage.mjs
  ...
  ok  - route: does not shadow neighbouring /api/models paths
  ok  - access_token: GET /api/models/square_usage -> log:read

18 passed, 0 failed                    # rc=0
```

### 4.2 闸门 ② 原文

```console
$ cd /home/collin/wt-rsbase  && npm run test:unit > /tmp/rs-2a-base.log 2>&1 ; echo rc=$?   # rc=1
$ cd /home/collin/wt-rsmerge && npm run test:unit > /tmp/rs-2a-post.log 2>&1 ; echo rc=$?   # rc=1
$ wc -l < /tmp/rs-2a-base.log ; wc -l < /tmp/rs-2a-post.log
1286
1306
$ grep -cE '^[[:space:]]*ok[[:space:]]'  /tmp/rs-2a-base.log /tmp/rs-2a-post.log     # 961 / 979（+18 = 本刀新入链套件）
$ grep -cE '^[[:space:]]*not ok'         /tmp/rs-2a-base.log /tmp/rs-2a-post.log     # 0 / 0
$ sed -e 's#/home/collin/wt-rsbase#WT#g'  -e '3d' /tmp/rs-2a-base.log > /tmp/rs-2a-base.norm.log
$ sed -e 's#/home/collin/wt-rsmerge#WT#g' -e '3d' /tmp/rs-2a-post.log > /tmp/rs-2a-post.norm.log
$ diff /tmp/rs-2a-base.norm.log /tmp/rs-2a-post.norm.log
1265a1266,1285         # 唯一差异 = test_square_usage.mjs 的 18 ok + 空行 + `18 passed, 0 failed`（本刀意图内增量）
$ sed '1266,1285d' /tmp/rs-2a-post.norm.log > /tmp/rs-2a-post.stripped.log
$ diff /tmp/rs-2a-base.norm.log /tmp/rs-2a-post.stripped.log | wc -l
0                      # 归一化（路径 + 命令行 + 意图内增量）后逐字节零差异
```

两侧同点中止（**同文件同行号同断言**）：

```console
    at login (file://WT/tests/test_gap023_pat_wiring.mjs:57:10)
    at async file://WT/tests/test_gap023_pat_wiring.mjs:61:15 {
  code: 'ERR_ASSERTION', actual: false, expected: true,
```

说明（避免后续 lane 误判）：`test_gap023_pat_wiring.mjs` 需**特定状态**的活体 `:8787`；本轮该端口存在前序 lane 遗留的 dev server（库/凭据状态与该用例不匹配），故中止形态是 `:57` 的 `ERR_ASSERTION` 而非 `ECONNREFUSED`。两侧**同一时刻、同一环境、同一中止点**，归一化后 diff 0 —— 属既有前置缺陷，非本刀引入。

### 4.3 闸门 ③ 原文

```bash
# 每侧：(独立 worktree 的 .wrangler)
rm -rf .wrangler
./node_modules/.bin/wrangler d1 execute newapi-db --local --file schema.sql
python3 scripts/seed.py --local --reset --admin-password 'AdminPass123!'
./node_modules/.bin/wrangler dev --local --port <8799|8798> --ip 127.0.0.1 &
python3 tests/backtest.py --mode local --base http://127.0.0.1:<port> --no-reseed
```

```console
$ tail -1 /tmp/rs-bt-base.log ; tail -1 /tmp/rs-bt-post.log
==> 880/1004 passed（3 skipped）. reports: /home/collin/wt-rsbase/reports/backtest-local.json
==> 880/1004 passed（3 skipped）. reports: /home/collin/wt-rsmerge/reports/backtest-local.json
# json 计数：base total 1004 / passed 880 / failed 121 / skipped 3
#            post total 1004 / passed 880 / failed 121 / skipped 3
$ echo "fail_name_diff=$(diff /tmp/fname-base.txt /tmp/fname-post.txt | wc -l)"
fail_name_diff=0        # 121 vs 121
$ echo "all1004_name_diff=$(diff /tmp/aname-base.txt /tmp/aname-post.txt | wc -l)"
all1004_name_diff=0     # 1001 vs 1001（3 skipped 不计名）
```

口径声明：基线即 **880/1004，121 条 FAIL 为环境类**，**不宣称 1004 全绿**；本刀只需 FAIL 名单增量 0 —— 实测 **0 行**。

### 4.4 闸门 ④ 原文

```console
$ node tests/test_protocol_convert.mjs     → == RESULT: 35 passed, 0 failed ==
$ node tests/test_channel_types.mjs        → == RESULT: 12 passed, 0 failed ==
$ node tests/test_channel_health.mjs       → 43 passed, 0 failed
$ node tests/test_billing_expr_gap037.mjs  → billing_expr: 57 passed, 0 failed
```

两侧逐行相同（35/0 · 12/0 · 43/0 · 57/0）。

### 4.5 闸门 ⑤ 原文

```console
$ git diff --name-only 30a51e3 HEAD -- src
src/protocol_convert.js
$ git diff --numstat 30a51e3 HEAD -- src/protocol_convert.js
7	1	src/protocol_convert.js
$ git diff --numstat 30a51e3 HEAD -- package.json
1	1	package.json
$ git rev-parse 30a51e3:src/protocol_convert.js HEAD:src/protocol_convert.js
a541b6273400b5fd4f5e62feb635e53d7ad9a658
9227c4958da222f4d4272ca8c855f33e72311ec6
$ git rev-parse HEAD:package.json
3968e3723639f2296b3e2c71dc1ebd525789039d
```

---

## 5. 边界（本刀未做 / 明确不做）

| 项 | 状态 |
|---|---|
| `/work/newapi` 脏树（`public/i18n/*.json` 等未提交改动） | **未触碰、未提交、未推送** |
| `/home/collin/newapi` 本地头 | 未作为合并基点、未推送其本地提交（本轮另起 `wt-rsmerge` / `wt-rsbase` 两个干净 worktree） |
| 任何 `public/` 改动 | 未做（sparse 仅保证 `public/` 可见） |
| 其它分支 / `main` | 未碰、未合 |
| 回测覆写的 `reports/backtest-local.{json,md}` | 两侧跑完即 `git checkout --` 复原，未进提交 |
| `test_gap023_pat_wiring.mjs` 需特定状态活体 `:8787` | **既有前置缺陷**，两侧同点中止、归一化 diff 0；非本刀范围 |

---

## 6. 交付

| 项 | 值 |
|---|---|
| 刀 1 合并提交 | `81520ccaf08ee8b41dfb6525451c11ce76b509b4`（双父 `30a51e3` + `9c6820b`，tree `bd61180`） |
| 刀 2 合并提交 | `2ae6cc09f2c81be9e8ce6fe46b7903316dc52554`（双父 `81520cc` + `d3df836`，tree `2714fe2`） |
| 检查点分支 | `migration/respdir-square-merge-ckpt-20261201` = `2ae6cc0`（保留作回溯点） |
| 目标分支 | `migration/colab-20261126`（push 后 `ls-remote` 自证见 §7） |
| 报告提交 | 本文件所在提交（合并头之上的单文件提交，仅加本报告） |

NEWAPI-RESPDIR-SQUARECHAIN-MERGE-DONE

---

## 7. `git ls-remote` 自证（push 后实测）

```console
$ git ls-remote origin refs/heads/migration/colab-20261126 \
                     refs/heads/migration/nq02-respdir-fix-20261201 \
                     refs/heads/migration/testchain-square-20261201 \
                     refs/heads/migration/respdir-square-merge-ckpt-20261201
```

2ae6cc09f2c81be9e8ce6fe46b7903316dc52554	refs/heads/migration/colab-20261126
9c6820b3db7cbf44e586125d0f573faa148efb44	refs/heads/migration/nq02-respdir-fix-20261201
2ae6cc09f2c81be9e8ce6fe46b7903316dc52554	refs/heads/migration/respdir-square-merge-ckpt-20261201
d3df83659f9939b3d21b6a5112321826f51a7b43	refs/heads/migration/testchain-square-20261201
```

（上表为刀 2 合并头 `2ae6cc0` push 到 `migration/colab-20261126` 后的实测；本报告提交随后以 fast-forward 追加上去，主头随即移至本报告提交 SHA —— 该次 push 后的 `ls-remote` 原文见终报。）

- 目标分支 `migration/colab-20261126`：`30a51e3` →（刀 1 `81520cc` → 刀 2 `2ae6cc0`）→ 本报告提交，均为 fast-forward push，**无 force-push**。
- 两个合入源分支 SHA 与规格逐字相同，未被改写。
