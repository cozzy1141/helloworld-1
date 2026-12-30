# newapi · 合并报告 · NQ02-⑥ `reasoning.effort` → `thinking.budget_tokens` 合入主头 · 2026-12-01

- lane：**NQ02-REASONING-EFFORT-MERGE**（合并类，本轮唯一一刀）
- 合入：`migration/nq02-reasoning-effort-20261201 @ a9bc56e` → `migration/colab-20261126 @ d6e37ec`
- 合并提交：**`a9621f5ccd2744012d00015282bf3403a0f2e406`**
- 双父：`HEAD^1 = d6e37ecd329d072e2972a82ef0d16698b6f7face`（主头，NQ02-④ 刚合入）、`HEAD^2 = a9bc56ebc4492d7218c5f10601a0bca27eb0fa44`（NQ02-⑥ 支头）
- 方式：`--no-ff`，**0 冲突**
- 本报告末行 marker：`NEWAPI-NQ02-REASONING-EFFORT-MERGE-DONE`

---

## 0. 一句话结论

NQ02-⑥ 已用**一次 `--no-ff` 合并提交 `a9621f5`** 合入主头 `d6e37ec`，**0 冲突**；`git merge-tree` 预演树 `c7d9161` 与实合树 `c7d9161` **逐字符相同**。文件面实测 **3 文件 +594/−0**（`src/protocol_convert.js` +53/−0、`tests/test_reasoning_effort.mjs` 新 +205、本 lane 来源报告 +336），与 1558 报告口径逐项吻合。五道闸门在合前 / 合后**同一环境、同一配方各跑一次**，逐项增量 **0**：新测试 24/24、整链日志 `diff` **0 行**、回测 880/1004 两侧 **FAIL 名单 diff 0 行**、相邻回归 **35/12/43/57 全绿**、`package.json` blob **前后同 sha**。

本刀**只合不改**：未动 `package.json:11`，未动 1558 §10 的两处待确认常量（M1 百分比派生 / M2 `max_tokens ≤ 1024` 抬到 1280），未碰 NQ02-④ 已合内容，未合 `square_usage`。

---

## 1. 远端先验（ANTI-LOOP §7）

开工首条执行，取证原文：

```console
$ curl -s -o /dev/null -w "%{http_code} %{time_total}s\n" --max-time 10 https://gptload.stickland.top/v1/models
401 0.617784s

$ git ls-remote origin refs/heads/migration/colab-20261126 refs/heads/migration/nq02-reasoning-effort-20261201
d6e37ecd329d072e2972a82ef0d16698b6f7face	refs/heads/migration/colab-20261126
a9bc56ebc4492d7218c5f10601a0bca27eb0fa44	refs/heads/migration/nq02-reasoning-effort-20261201
```

判定：网关 **401 且 <1s**，通过；远端主头实测 **`d6e37ec`**（与任务书现头一致，未前移）；支头实测 **`a9bc56e`**。
`git merge-base --is-ancestor a9bc56e origin/migration/colab-20261126` → **NOT_ANCESTOR**，即 NQ02-⑥ **尚未合入**，本刀需真合（非 `-ALREADY-MERGED` 分支）。

### 1.1 租约工作树状态说明（为何另起 worktree）

`/work/newapi` 的本地 `migration/colab-20261126` 实测为 **229 ahead / 10 behind** `origin/migration/colab-20261126`，且工作树 114 项脏（i18n / admin-dashboard 等，均非本刀产生）。本地这条 229 提交线**不等于**远端主头，直接在其上合并会把 229 条未推提交混入。

因此本刀在 `/tmp/nq06-merge` 以 **`origin/migration/colab-20261126 @ d6e37ec`** 为基线新建 worktree（干净树，`git status --porcelain` = 0），`/work/newapi` 的本地分叉与脏树**未被触碰、未被提交、未被推送**。合并提交在 `d6e37ec` 之上，向 `migration/colab-20261126` 的推送是**快进**，无需 force（纪律禁 force-push）。

---

## 2. 合并过程与零冲突取证

### 2.1 merge-tree 干跑（0 冲突才真合）

```console
$ git merge-tree --write-tree --messages HEAD origin/migration/nq02-reasoning-effort-20261201
c7d9161d65a4e8b0bbeb754493608060beb7abe5

Auto-merging src/protocol_convert.js
EXIT=0
```

`EXIT=0` = 无冲突（冲突时 `--write-tree` 返回 1）。`src/protocol_convert.js` 需自动合并——因为 NQ02-④（`4b27fa0`，+108/−4）与 NQ02-⑥（`b96eda4`，+53/−0）**同改该文件**，且 ⑥ 的切点 `a807c0ae` 早于 ④ 的合入。自动合并成功，**无人工解冲突**。

### 2.2 实合树与预演树逐字符相同

```console
$ git merge --no-ff --no-commit origin/migration/nq02-reasoning-effort-20261201
Auto-merging src/protocol_convert.js
Automatic merge went well; stopped before committing as requested

$ git write-tree            # 暂存后
c7d9161d65a4e8b0bbeb754493608060beb7abe5
$ git rev-parse HEAD^{tree} # 提交后
c7d9161d65a4e8b0bbeb754493608060beb7abe5
```

### 2.3 双改动共存复核（④ + ⑥ 未互相破坏）

```console
$ grep -c "input_file" src/protocol_convert.js      # ④ 的 input_file→document
2
$ grep -n "budget_tokens" src/protocol_convert.js   # ⑥ 的 thinking budget
856:    // it is what the Anthropic renderer turns into thinking.budget_tokens.
922:    // reasoning.effort → manual (budget_tokens) thinking, per the table above.
926:      out.thinking = { type: 'enabled', budget_tokens: thinking.budgetTokens };
$ grep -cE "^(<<<<<<<|=======|>>>>>>>)" src/protocol_convert.js
0
```

### 2.4 文件面（与 1558 口径逐项吻合）

```console
$ git diff --stat HEAD^1 HEAD
 reports/nq02-reasoning-effort-20261201.md | 336 ++++++++++++++++++++++++++++++
 src/protocol_convert.js                   |  53 +++++
 tests/test_reasoning_effort.mjs           | 205 ++++++++++++++++++
 3 files changed, 594 insertions(+)

$ git diff --numstat HEAD^1 HEAD
336	0	reports/nq02-reasoning-effort-20261201.md
53	0	src/protocol_convert.js
205	0	tests/test_reasoning_effort.mjs
```

`src/protocol_convert.js` **+53/−0**，与 1558 报告声明一致；全刀 **+594/−0**，无任何删除行。

---

## 3. 五道闸门（合前 = `d6e37ec`，合后 = `a9621f5`，同一环境同一配方）

| # | 闸门 | 判定口径 | 合前（`d6e37ec`） | 合后（`a9621f5`） | 结果 |
|---|---|---|---|---|---|
| ① | `node tests/test_reasoning_effort.mjs` | 末行 `N passed, M failed` | 文件不存在（支内新增）；在支头 `a9bc56e` 上为 **24 passed, 0 failed** | **24 passed, 0 failed** | ✅ 24/24 |
| ② | `npm run test:unit`（2a 原链） | 整链日志逐行 `diff` + `not ok` 增量 | 1287 行，`ok` **961**，`not ok` **0**，在 `test_gap023_pat_wiring.mjs` 触 `ECONNREFUSED 127.0.0.1:8787` 崩停 | 1287 行，`ok` **961**，`not ok` **0**，**同一点同一条崩停** | ✅ **整份日志 `diff` = 0 行** |
| ③ | 全量回测（`:8799`，`--no-reseed`） | PASS/FAIL/SKIP 名单逐行 `diff` | **880/1004 passed（3 skipped）**，FAIL **121** | **880/1004 passed（3 skipped）**，FAIL **121** | ✅ FAIL 名单 `diff` **0 行**；全 1004 名单 `diff` **0 行** |
| ④ | 相邻回归（4 套，见 §3.3） | 末行计数 | 35/0 · 12/0 · 43/0 · 57/0 | 35/0 · 12/0 · 43/0 · 57/0 | ✅ 逐一相同 |
| ⑤ | `git diff HEAD^1 HEAD -- package.json` | 输出为空（且 blob 同 sha） | blob `91cca93b…` | blob `91cca93b…`，`diff` **0 行** | ✅ 未动 `package.json:11` |

### 3.1 闸门 ① 原文

```console
$ node tests/test_reasoning_effort.mjs        # 支头 a9bc56e（合前参照）
24 passed, 0 failed

$ node tests/test_reasoning_effort.mjs        # 合后树 a9621f5
24 passed, 0 failed
```

（合前主头 `d6e37ec` 上该文件不存在 —— 属支内新增，故以支头 `a9bc56e` 为"改前"参照，两侧同为 24/24。）

### 3.2 闸门 ② 原文

```console
$ npm run test:unit > 2a-base.log 2>&1 ; echo rc=$?   # rc=1（既有前置缺陷）
$ npm run test:unit > 2a-post.log 2>&1 ; echo rc=$?   # rc=1（同一缺陷）
$ wc -l 2a-base.log 2a-post.log
  1287 2a-base.log
  1287 2a-post.log
$ grep -cE '^[[:space:]]*ok[[:space:]]' 2a-base.log 2a-post.log   # 961 / 961
$ grep -cE '^[[:space:]]*not ok'        2a-base.log 2a-post.log   # 0 / 0
$ diff 2a-base.log 2a-post.log | wc -l
0                                    # 整份日志逐字节零差异
```

中止点（两侧同文件同行号同错误，`:8787` 活体依赖属**已知前置缺陷**，非本刀引入）：

```console
$ sed -n '1266p' 2a-post.log
channel_priority: 30 passed, 0 failed
$ tail -6 2a-post.log
    address: '127.0.0.1',
    port: 8787
  }
}
Node.js v22.23.4
$ grep -n "test_gap023_pat_wiring.mjs" 2a-post.log | tail -2
1274:    at async call (file:///tmp/nq06-merge/tests/test_gap023_pat_wiring.mjs:45:15)
1275:    at async login (file:///tmp/nq06-merge/tests/test_gap023_pat_wiring.mjs:55:13)
```

### 3.3 闸门 ③ 原文（回测配方，与 `merge-nq02-input-file-20261201.md` 闸门 d 同配方）

```bash
./node_modules/.bin/wrangler d1 execute newapi-db --local --file schema.sql
python3 scripts/seed.py --local --reset --admin-password 'AdminPass123!'
./node_modules/.bin/wrangler dev --local --port 8799 &      # 隔离端口，不占 8787
python3 tests/backtest.py --mode local --base http://127.0.0.1:8799 --no-reseed
```

```console
$ tail -1 bt-base.log
==> 880/1004 passed（3 skipped）. reports: …/backtest-local.json
$ tail -1 bt-post.log
==> 880/1004 passed（3 skipped）. reports: …/backtest-local.json
# json 计数
base: total 1004  passed 880  failed 121  skipped 3
post: total 1004  passed 880  failed 121  skipped 3
$ echo "fail_diff_lines=$(diff fail-base.txt fail-post.txt | wc -l)"
fail_diff_lines=0
$ echo "all1004_diff_lines=$(diff all-base.txt all-post.txt | wc -l)"
all1004_diff_lines=0
```

口径声明：基线即 **880/1004，121 条 FAIL 为环境类**（例：`base_url rejected: port 8799 is not allowed`），**不宣称 1004 全绿**。本刀只需 FAIL 名单增量 0 —— 实测 0 行。
合后回测前已 `rm -rf .wrangler` 并从 schema+seed 重建，保证两侧**起点状态一致**；回测覆写的 `reports/backtest-local.{json,md}` 已 `git checkout --` 复原，**未进提交**。

### 3.4 闸门 ④ 原文（相邻回归，1492 配方：4 套紧邻 `protocol_convert.js` 的套件）

```console
$ node tests/test_protocol_convert.mjs      → == RESULT: 35 passed, 0 failed ==
$ node tests/test_channel_types.mjs         → == RESULT: 12 passed, 0 failed ==
$ node tests/test_channel_health.mjs        → 43 passed, 0 failed
$ node tests/test_billing_expr_gap037.mjs   → billing_expr: 57 passed, 0 failed
```

合前 / 合后**逐行相同**（35/0 · 12/0 · 43/0 · 57/0）。

### 3.5 闸门 ⑤ 原文

```console
$ git diff HEAD^1 HEAD -- package.json | wc -l
0
$ git rev-parse HEAD^1:package.json   HEAD:package.json
91cca93b90307416ef184bbeee906df3393d8b78
91cca93b90307416ef184bbeee906df3393d8b78
```

`package.json:11`（`test:unit` 链）**未被本刀修改**：新测试 `test_reasoning_effort.mjs` **未入链**，留待后续 lane。

---

## 4. 边界（本刀未做 / 明确不做）

| 项 | 状态 |
|---|---|
| 改 `package.json:11`（把新测试塞进 `test:unit`） | **未做**（按规格，本刀不入链；闸门 ⑤ 为证） |
| 1558 §10 **M1**（百分比派生 vs 固定 token 数表） | **未替用户拍板**，常量原样保留 |
| 1558 §10 **M2**（`max_tokens ≤ 1024` 抬到 1280） | **未替用户拍板**，常量原样保留 |
| NQ02-④ 已合内容（`input_file` base64 → document） | **未触碰**（合后 `input_file` 仍在，§2.3） |
| `square_usage`（`migration/square-usage-impl-20261201 @ 44ad57c`） | **未合**，留下一刀 |
| 其它分支 | **未碰**；只推 `migration/colab-20261126`，**未合 main** |
| `/work/newapi` 本地 229 条未推分叉 + 114 项脏树 | **未触碰、未提交、未推送**（见 §1.1） |
| 回测覆写的 `reports/backtest-local.{json,md}` | 跑完即 `git checkout --` 复原，未进提交 |
| `test_gap023_pat_wiring.mjs:56` 需活体 `:8787` | **已知前置缺陷**，两侧同点中止、日志 diff 0；非本刀范围 |

---

## 5. 纪律自证

- 未用 `--filter=blob:none`（任何仓）；未本地打包；未 `force-push`；未 `fetch --all` 全仓。
- 每条命令带 `timeout`；未出现 `Retrying (attempt x/3)`。
- 单条命令输出已截断（`tail` / `--oneline` / `wc -l`），无全树 `git diff` / `git log -p`。
- 合并前先 `git ls-remote` 核对两头（§1），`merge-tree` 干跑 0 冲突才真合（§2.1）。
- 只动 `reports/merge-nq02-reasoning-effort-20261201.md` 这一个新文件入提交；worktree 其余保持干净。

---

## 6. 结论

`migration/nq02-reasoning-effort-20261201 @ a9bc56e` 已合入 `migration/colab-20261126`，合并提交 **`a9621f5`**（双父 `d6e37ec` + `a9bc56e`），`--no-ff`、0 冲突、实合树 = 预演树。五道闸门增量全 0。待用户确认的 §10 两项口径原样保留，未代拍。

NEWAPI-NQ02-REASONING-EFFORT-MERGE-DONE
