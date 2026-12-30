# square_usage 实施分支串行合入主头（merge-square-usage-20261201）

- **lane**：合并（只推 `migration/colab-20261126`，不合 `main`）
- **仓库**：`stickland1101/newapi`
- **合入源**：`migration/square-usage-impl-20261201 @ 44ad57ce0ffe6e926fc88113f87e6d3d080a7ab5`
- **主头（合前）**：`migration/colab-20261126 @ b4e494b3aca46cc655de1d4f8e6e3d3aabe390ef`（含 NQ02-⑥）
- **合并提交**：`68674cea3b4df7d5d41a3457829723a651c1cafc`（双父 `b4e494b` + `44ad57c`）
- **合并 tree**：`5285f667437347ccc2d81021ee9fa9b0c28ab952`（与 `merge-tree` 干跑 tree **逐字节同**）
- **结论一句话**：`GET /api/models/square_usage` 端点已串行合入主头；`merge-tree` 干跑 0 冲突、真合 0 冲突；五闸门按 1492 §5.3「增量 0」口径全部通过（新测试 18/18、`test:unit` 整链归一化 diff 0、回测 FAIL 名单 diff 0、相邻回归 35/12/43/57 全绿、`package.json` diff 0）；**未改 `package.json:11`，新测试未入链**。

---

## 0. 执行纪律自证

| 纪律项 | 状态 | 证据 |
|---|---|---|
| 网关预检（开工首条） | ✅ | `curl -s -o /dev/null -w "%{http_code} %{time_total}s" --max-time 10 https://gptload.stickland.top/v1/models` → **`401 0.650794s`** |
| 远端先验（ANTI-LOOP §7，独占任务） | ✅ | 开工 `git ls-remote origin refs/heads/migration/colab-20261126 refs/heads/migration/square-usage-impl-20261201` → `b4e494b…` / `44ad57c…`；主头**未含** `44ad57c`（`git merge-base --is-ancestor` 为假，impl 三文件 `src/model_square_usage.js` 等不在主头树内）→ 执行合并，非 ALREADY-MERGED |
| 干净 worktree 从远端头重做，未在脏树上合 | ✅ | `git worktree add --detach /tmp/sq-merge b4e494b`（`/work/newapi` 的 229 ahead / 10 behind 脏树**未触碰**；`/home/collin/newapi` 自身 ahead 3 的本地头亦未用作合并基点） |
| `merge-tree` 干跑后才真合 | ✅ | `git merge-tree --write-tree --name-only b4e494b 44ad57c` → `5285f66…`，rc=0，无冲突名输出 |
| 检查点推送（防瞬断，本轮方法变更③） | ✅ | 合并提交一生成即 push `migration/square-usage-merge-ckpt-20261201`（见 §2.1），随后才跑闸门 |
| 未 `--filter=blob:none` / 未全量 clone / 未本地打包 | ✅ | 全程仅在既有控制面仓 `git fetch origin <ref>:<ref>` 取两个分支；两个 worktree 复用同一 `node_modules`（`package-lock.json` 两侧同 sha `388e2ee…`，软链不新增依赖） |
| 禁 force-push / 不碰其它分支 / 不合 main | ✅ | 只 `push origin HEAD:refs/heads/migration/colab-20261126` 与检查点分支 |
| 回测覆写的 `reports/backtest-local.{json,md}` 不入提交 | ✅ | 两侧回测后 `git checkout -- reports/backtest-local.json reports/backtest-local.md`；`git status --porcelain` 仅剩 `?? node_modules`（软链） |
| 见 `Retrying (attempt x/3)` 即停 | ✅ | 全程未出现 |
| 单条命令输出 ≤40 行 | ✅ | 均 `tail -N` / `--oneline` / 计数 |

---

## 1. 合入内容（`git diff --stat HEAD^1 HEAD`）

```
 src/auth/access_token.js              |   2 +
 src/model_admin_route.js              |  14 ++
 src/model_square_usage.js             | 129 ++++++++++++++++++
 tests/test_square_usage.mjs           | 247 ++++++++++++++++++++++++++++++++++
 reports/square-usage-impl-20261201.md | 新增（675 行，实施报告）
 5 files changed, 589 insertions(+)
```

- 新增 3 文件 + 2 文件各 +2/+14 行，**无删除、无既有行改写** → 与 NQ02-④/⑥ 已合内容零交叠（`src/protocol_convert.js` 两侧均未在本次 diff 内出现）。
- 实施事实基础取自 `migration/square-usage-impl-20261201:reports/square-usage-impl-20261201.md`（1576）：按上游 `c27abf3626` 契约实现（`days` 精确比对 `{"1","7","30"}`、400 文案逐字、`omitempty` 键集与键序、scope `log:read`）。
- `package.json` **未被本刀修改**（闸门 ⑤），新测试 `test_square_usage.mjs` **未入 `test:unit` 链**，留待后续 chain lane。

### 1.1 合并提交原文

```console
$ git rev-list --parents -1 HEAD
68674cea3b4df7d5d41a3457829723a651c1cafc b4e494b3aca46cc655de1d4f8e6e3d3aabe390ef 44ad57ce0ffe6e926fc88113f87e6d3d080a7ab5

$ git rev-parse HEAD^{tree}
5285f667437347ccc2d81021ee9fa9b0c28ab952      # == merge-tree 干跑 tree
```

### 1.2 检查点分支

```console
$ git push origin HEAD:refs/heads/migration/square-usage-merge-ckpt-20261201
 * [new branch]      HEAD -> migration/square-usage-merge-ckpt-20261201
```

（合并提交 `68674ce` 先落在检查点分支上，之后才跑闸门；五闸门全过后再 push 目标分支 `migration/colab-20261126`。）

---

## 2. 五闸门实测（1492 §5.3「增量 0」口径，改前改后同一环境各跑一次）

| # | 闸门 | 判据 | 合前（`b4e494b` = `/tmp/sq-base`） | 合后（`68674ce` = `/tmp/sq-merge`） | 结论 |
|---|---|---|---|---|---|
| ① | 新测试单跑 | `18 passed, 0 failed` | n/a（测试文件不在合前树） | **18 passed, 0 failed**（rc=0） | ✅ 18/18 |
| ② | `npm run test:unit` 原链 | 整链日志逐行 diff | 1287 行，`ok` **961**，`not ok` **0**，rc=1（`test_gap023_pat_wiring.mjs:56` 需活体 `:8787` 中止） | 1287 行，`ok` **961**，`not ok` **0**，rc=1（**同文件同行号同错误**中止） | ✅ 路径归一化后 **diff = 0 行** |
| ③ | 全量回测（`:8799`，`--no-reseed`） | FAIL 名单逐行 diff | **880/1004 passed（3 skipped，FAIL 121）** | **880/1004 passed（3 skipped，FAIL 121）** | ✅ FAIL 名单 `diff` **0 行**；1004 全名单 `diff` **0 行** |
| ④ | 相邻回归（1492 配方 4 套） | 末行计数 | 35/0 · 12/0 · 43/0 · 57/0 | 35/0 · 12/0 · 43/0 · 57/0 | ✅ 逐一相同 |
| ⑤ | `git diff HEAD^1 HEAD -- package.json` | 输出为空 | blob `91cca93b…` | blob `91cca93b…`，diff **0 行** | ✅ 未动 `package.json:11` |

### 2.1 闸门 ① 原文

```console
$ cd /tmp/sq-merge && node tests/test_square_usage.mjs
  ok  - route: days absent == days=7 (boundary equivalence)
  ok  - route: 400 error body for illegal days (upstream message verbatim)
  ok  - route: non-GET methods -> 404 not found (endpoint is read-only)
  ok  - route: unauthenticated -> 401 (admin auth runs before dispatch)
  ok  - route: does not shadow neighbouring /api/models paths
  ok  - access_token: GET /api/models/square_usage -> log:read

18 passed, 0 failed      # rc=0
```

### 2.2 闸门 ② 原文

```console
$ cd /tmp/sq-base  && npm run test:unit > /tmp/2a-base.log 2>&1 ; echo rc=$?   # rc=1（既有前置缺陷）
$ cd /tmp/sq-merge && npm run test:unit > /tmp/2a-post.log 2>&1 ; echo rc=$?   # rc=1（同一缺陷）
$ wc -l < /tmp/2a-base.log ; wc -l < /tmp/2a-post.log
1287
1287
$ grep -cE '^[[:space:]]*ok[[:space:]]' /tmp/2a-base.log /tmp/2a-post.log      # 961 / 961
$ grep -cE '^[[:space:]]*not ok'         /tmp/2a-base.log /tmp/2a-post.log      # 0 / 0
$ diff /tmp/2a-base.log /tmp/2a-post.log | wc -l
20     # 全部为 worktree 绝对路径差异（/tmp/sq-base vs /tmp/sq-merge）出现在两处堆栈行
$ sed 's#/tmp/sq-base#WT#g' /tmp/2a-base.log > /tmp/2a-base.norm.log
$ sed 's#/tmp/sq-merge#WT#g' /tmp/2a-post.log > /tmp/2a-post.norm.log
$ diff /tmp/2a-base.norm.log /tmp/2a-post.norm.log | wc -l
0      # 归一化后整份日志逐字节零差异
```

两侧同点中止（`test_gap023_pat_wiring.mjs:56` 需活体 `:8787`，**已知前置缺陷**，非本刀引入）：

```console
TypeError: fetch failed
    at async call (file://WT/tests/test_gap023_pat_wiring.mjs:45:15)
    at async login (file://WT/tests/test_gap023_pat_wiring.mjs:55:13)
    at async file://WT/tests/test_gap023_pat_wiring.mjs:61:15 {
  [cause]: Error: connect ECONNREFUSED 127.0.0.1:8787
```

### 2.3 闸门 ③ 原文（配方与 `merge-nq02-reasoning-effort-20261201.md` §3.3 同）

```bash
rm -rf .wrangler
./node_modules/.bin/wrangler d1 execute newapi-db --local --file schema.sql
python3 scripts/seed.py --local --reset --admin-password 'AdminPass123!'
./node_modules/.bin/wrangler dev --local --port 8799 &      # 隔离端口，不占 8787
python3 tests/backtest.py --mode local --base http://127.0.0.1:8799 --no-reseed
```

```console
$ tail -1 /tmp/bt-base.log ; tail -1 /tmp/bt-post.log
==> 880/1004 passed（3 skipped）. reports: …/reports/backtest-local.json
==> 880/1004 passed（3 skipped）. reports: …/reports/backtest-local.json
# json 计数：base total 1004 / passed 880 / failed 121 / skipped 3
#            post total 1004 / passed 880 / failed 121 / skipped 3
$ echo "fail_name_diff=$(diff /tmp/fname-base.txt /tmp/fname-post.txt | wc -l)"
fail_name_diff=0
$ echo "all1004_name_diff=$(diff /tmp/aname-base.txt /tmp/aname-post.txt | wc -l)"
all1004_name_diff=0
```

口径声明：基线即 **880/1004，121 条 FAIL 为环境类**，**不宣称 1004 全绿**；本刀只需 FAIL 名单增量 0 —— 实测 **0 行**。

> 记录一处测量细节（避免后续 lane 误判）：直接对 json 的 `fail` 条目做 `json.dumps` 全字段比对会得到 66 行差异，差异全部落在 `detail` 字段的**请求 id / 上游耗时**等运行期噪音上；按测试 `name` 逐行比对（`/tmp/fname-*`、`/tmp/aname-*`）才是「名单」口径，结果为 0。

### 2.4 闸门 ④ 原文

```console
$ node tests/test_protocol_convert.mjs      → == RESULT: 35 passed, 0 failed ==
$ node tests/test_channel_types.mjs         → == RESULT: 12 passed, 0 failed ==
$ node tests/test_channel_health.mjs        → 43 passed, 0 failed
$ node tests/test_billing_expr_gap037.mjs   → billing_expr: 57 passed, 0 failed
```

合前 / 合后逐行相同（35/0 · 12/0 · 43/0 · 57/0）。

### 2.5 闸门 ⑤ 原文

```console
$ git diff HEAD^1 HEAD -- package.json | wc -l
0
$ git rev-parse HEAD^1:package.json HEAD:package.json
91cca93b90307416ef184bbeee906df3393d8b78
91cca93b90307416ef184bbeee906df3393d8b78
```

---

## 3. 边界（本刀未做 / 明确不做）

| 项 | 状态 |
|---|---|
| 改 `package.json:11`（把 `test_square_usage.mjs` 塞进 `test:unit`） | **未做**（按规格，本刀不入链；闸门 ⑤ 为证），留待后续 chain lane |
| NQ02-④/⑥ 已合内容 | **未触碰**（本刀 diff 只含 3 新增 + 2 文件各 +2/+14 行，`src/protocol_convert.js` 不在 diff 内） |
| 前端对齐（`public/` 调 `square_usage`） | **未做**（实施报告 §5 已列，属另一 lane） |
| 上游 5 min 进程内缓存（`modelUsageCache`） | **未移植**（Worker 无长驻进程，实施报告 §5.1 已说明） |
| 其它分支 | **未碰**；只推 `migration/colab-20261126` + 检查点分支，**未合 `main`** |
| `/work/newapi` 脏树（229 ahead / 10 behind） | **未触碰、未提交、未推送** |
| `/home/collin/newapi` 本地 ahead 3 头 | **未用作合并基点**，未推送其本地提交 |
| 回测覆写的 `reports/backtest-local.{json,md}` | 两侧跑完即 `git checkout --` 复原，未进提交 |
| `test_gap023_pat_wiring.mjs:56` 需活体 `:8787` | **已知前置缺陷**，两侧同点中止、归一化日志 diff 0；非本刀范围 |

---

## 4. 交付

| 项 | 值 |
|---|---|
| 合并提交 | `68674cea3b4df7d5d41a3457829723a651c1cafc`（双父 `b4e494b` + `44ad57c`，tree `5285f66`） |
| 报告提交 | 本文件所在提交（合并提交的下一提交，只加 `reports/merge-square-usage-20261201.md`） |
| 检查点分支 | `migration/square-usage-merge-ckpt-20261201`（= 合并提交，报告提交后可按需删除；删不掉则在 §5 注明） |
| 目标分支 | `migration/colab-20261126`（push 后 `git ls-remote` 自证见 §5） |

NEWAPI-SQUARE-USAGE-MERGE-DONE

---

## 5. `git ls-remote` 自证（push 后实测）

```console
$ git ls-remote origin refs/heads/migration/colab-20261126 \
                     refs/heads/migration/square-usage-impl-20261201 \
                     refs/heads/migration/square-usage-merge-ckpt-20261201
e51e362cfb56f20161b62a653d671718c334fe74	refs/heads/migration/colab-20261126
44ad57ce0ffe6e926fc88113f87e6d3d080a7ab5	refs/heads/migration/square-usage-impl-20261201
68674cea3b4df7d5d41a3457829723a651c1cafc	refs/heads/migration/square-usage-merge-ckpt-20261201
```

- 目标分支 `migration/colab-20261126`：`b4e494b` → `68674ce`（合并提交）→ `e51e362`（本报告提交），两次均为 fast-forward push，**无 force-push**。
- 检查点分支 `migration/square-usage-merge-ckpt-20261201` = 合并提交 `68674ce`，**保留**作为回溯点（与已发布报告的 §4 表述一致，未删除）。
- `migration/square-usage-impl-20261201 @ 44ad57c` 未被改写（仍为合入源）。
