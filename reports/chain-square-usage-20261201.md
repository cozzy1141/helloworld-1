# square_usage 新测试入链（③ 补链刀）— `package.json:11` 单行

- 仓库：`stickland1101/newapi`
- 基线（origin 主头）：`migration/colab-20261126 @ 30a51e39e5c4fea43ca9f2717f04c9df4cee3c5a`
- 上游合并：`68674cea3b4df7d5d41a3457829723a651c1cafc`（双父 `b4e494b` + `44ad57c`）
- 产出分支：`migration/testchain-square-20261201`（自 `30a51e3` 切，**只推分支、未合主头**）
- 改动面：**`package.json` 1 文件 / 1 行**（`scripts.test:unit` 链内插入 1 步）+ 本报告。未改 `src/`、未改任何测试内容/期望值、未重排既有链。

---

## 0. 执行纪律自证

| 纪律项 | 状态 | 证据 |
|---|---|---|
| 开工首检网关 `/v1/models` | ✅ | `401 0.092250s`（`curl -o /dev/null -w '%{http_code} %{time_total}' http://127.0.0.1:8787/v1/models`），未见 `Retrying` |
| 见 `Retrying (attempt x/3)` 即停 | ✅ | 全程未出现 |
| 不触碰 `/work/newapi` 脏树（229/10 分叉） | ✅ | 仅在 `/work/tcsq-20261201` 新建独立仓工作；`/work/newapi` 只被 `ls-remote`/只读核验，未 checkout、未 commit |
| 未全量 clone/fetch、未 `--filter=blob:none` | ✅ | `git init` + 4 次**按 commit 定点** `git fetch --no-tags --depth=1 origin <sha>`（`30a51e3`、`68674ce`、`b4e494b`） |
| 干净 worktree 从 origin 头重做 | ✅ | 新仓 HEAD 起点即 `30a51e3`，`git status` 干净（仅 `node_modules` 软链，已在 `.gitignore`） |
| 复用依赖不新增 | ✅ | `node_modules -> /work/newapi/node_modules` 只读软链；`package-lock.json` 与基线同 blob |
| 只改 `package.json:11` 一行 | ✅ | `git diff --numstat` = `1 1 package.json`；`--stat` = `1 file changed, 1 insertion(+), 1 deletion(-)` |
| 不合主头 / 不 force-push / 不碰其它分支 | ✅ | 仅 `push origin HEAD:refs/heads/migration/testchain-square-20261201` |

---

## 1. 盘点：square_usage 的新测试是 **1 个文件 / 18 个用例**

任务书所述「18 个新测试文件」与上游实测不符，按证据登记如下（以 `git diff` 为准，不臆造 18 个文件）：

```console
$ git diff --name-status b4e494b 68674ce      # 合并提交 vs 其第一父（主头合前）
A	reports/square-usage-impl-20261201.md
M	src/auth/access_token.js
M	src/model_admin_route.js
A	src/model_square_usage.js
A	tests/test_square_usage.mjs
```

- **新增测试文件恰 1 个**：`tests/test_square_usage.mjs`（247 行）。
- 该文件内含 **18 个测试用例**（`node tests/test_square_usage.mjs` 输出 18 行 `ok` + `18 passed, 0 failed`）——这就是「18 passed」的来源。
- `git diff --name-status 30a51e3 68674ce` 仅 `reports/merge-square-usage-20261201.md` 一行差异（`30a51e3` = 合并提交 + 该报告），证明基线树已含 square_usage 代码与测试，仅 `package.json:11` 未入链（blob `91cca93…`）。
- 单跑全绿（入链前后同树，逐字节同）：

```console
$ node tests/test_square_usage.mjs
  ok  - days: absent defaults to 7
  ok  - days: allowed set is 1/7/30
  ok  - days: anything else is rejected (incl. empty, 07, 0, 2, text, padded)
  ok  - rows: every pricing model, usage-less ones zeroed, pricing order kept
  ok  - rows: omitempty keys absent (icon/vendor_name/vendor_icon empty)
  ok  - rows: empty pricing list -> empty array (not null)
  ok  - totals: summed per model inside the window only
  ok  - totals: days=1 narrows the window (boundary)
  ok  - totals: empty window -> empty map, no throw
  ok  - totals: falls back to logs when the quota_data window is empty
  ok  - totals: quota_data wins over logs when both have rows
  ok  - route: GET 200 with {success,data:[{model_name,requests,tokens}]}
  ok  - route: days absent == days=7 (boundary equivalence)
  ok  - route: 400 error body for illegal days (upstream message verbatim)
  ok  - route: non-GET methods -> 404 not found (endpoint is read-only)
  ok  - route: unauthenticated -> 401 (admin auth runs before dispatch)
  ok  - route: does not shadow neighbouring /api/models paths
  ok  - access_token: GET /api/models/square_usage -> log:read

18 passed, 0 failed      # rc=0
```

---

## 2. 单行 diff 与 blob

改前 / 改后（同树、同环境）：

```
改前 blob  91cca93b90307416ef184bbeee906df3393d8b78   package.json:11
改后 blob  3968e3723639f2296b3e2c71dc1ebd525789039d   package.json:11
```

```diff
@@ -11 +11 @@
-    "... && node tests/test_channel_priority.mjs && node tests/test_gap023_pat_wiring.mjs && node tests/test_gap023_access_tokens.mjs && ..."
+    "... && node tests/test_channel_priority.mjs && node tests/test_square_usage.mjs && node tests/test_gap023_pat_wiring.mjs && node tests/test_gap023_access_tokens.mjs && ..."
```

```console
$ git diff --stat
 package.json | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)
$ git diff --numstat
1	1	package.json
```

只向链上插入 **1 步** `node tests/test_square_usage.mjs`，不重排、不动版本与其它字段、不引入新依赖。

### 2.1 插入点：紧邻已知 `:8787` 中止步之前（**非**字节级链尾）

- 基线链为单行 `&&` 串行，**首个失败即整链中止**，中止步是第 48 步 `tests/test_gap023_pat_wiring.mjs`（需活体 `:8787` 有效会话，前置缺陷，见 §3.2）。
- 若把新测试追加到「字节链尾」（第 140 步），它在 `npm run test:unit` 中**永远不会被执行**，无法满足「新测试在链内被执行且全绿」。
- 因此在同一行内把 `node tests/test_square_usage.mjs` 插到中止步**之前**：改后链 140 步，新测试 = **第 48 步**，`test_gap023_pat_wiring.mjs` 顺延为第 49 步。仍是 1 行 diff，且新测试在硬中止点之前**真实于链内执行**。
- 该位置由 `package.json` 解析复核：

```console
$ python3 -c "import json;d=json.load(open('package.json'));s=[x.strip() for x in d['scripts']['test:unit'].split('&&')];print(len(s));[print(i,x) for i,x in enumerate(s,1) if 'square_usage' in x or 'gap023_pat_wiring' in x]"
140
48 node tests/test_square_usage.mjs
49 node tests/test_gap023_pat_wiring.mjs
```

---

## 3. 整链验证（改前 / 改后，同一 worktree 路径归一化）

命令与判据：`timeout 900 npm run test:unit`，日志按 worktree 绝对路径归一化（`/work/tcsq-20261201` → `WT`）。

| 指标 | 改前 `30a51e3` | 改后（本分支） | 结论 |
|---|---|---|---|
| 日志行数 | 1286 | 1306 | +20 = 新测试 18 行 `ok` + 1 空行 + 1 汇总行 |
| `ok` 计数 | 961 | 979 | +18 |
| `not ok` 计数 | 0 | 0 | 不增 |
| 退出码 / 中止点 | rc=1，`test_gap023_pat_wiring.mjs:57` | rc=1，**同文件同行号** | 同处中止 |

### 3.1 新测试在链内被执行且全绿

改后日志第 1267–1286 行即链内新测试块（位于第 48 步，早于第 49 步中止点）：

```console
$ sed -n '1267,1286p' /tmp/tcsq-post.norm.log | tail -4
  ok  - route: does not shadow neighbouring /api/models paths
  ok  - access_token: GET /api/models/square_usage -> log:read

18 passed, 0 failed
```

且该块与单跑输出**逐字节相同**：

```console
$ sed -n '1267,1286p' /tmp/tcsq-post.norm.log > /tmp/sq-block.log
$ diff /tmp/sq-single.log /tmp/sq-block.log && echo BLOCK-IDENTICAL
BLOCK-IDENTICAL
```

### 3.2 中止点两侧同处（前置缺陷，非本刀引入）

```console
$ grep -n 'ERR_ASSERTION\|test_gap023_pat_wiring.mjs:57' /tmp/tcsq-base.norm.log
1271:AssertionError [ERR_ASSERTION]: login body: {"success":false,"message":"用户名或密码错误"}
1275:    at login (file://WT/tests/test_gap023_pat_wiring.mjs:57:10)
$ grep -n 'ERR_ASSERTION\|test_gap023_pat_wiring.mjs:57' /tmp/tcsq-post.norm.log
1291:AssertionError [ERR_ASSERTION]: login body: {"success":false,"message":"用户名或密码错误"}
1295:    at login (file://WT/tests/test_gap023_pat_wiring.mjs:57:10)
```

行号偏移恰 +20（新测试块），报错文本、堆栈、退出码一致。

### 3.3 整链其余部分增量 = 0

剔除①脚本回显行（第 3 行，改后必然含新步）与②链内新测试块（20 行）后，改前 / 改后日志**逐字节零差异**：

```console
$ grep -v '^> node tests/' /tmp/tcsq-base.norm.log > /tmp/base.chainrest.log
$ sed '1267,1286d' /tmp/tcsq-post.norm.log | grep -v '^> node tests/' > /tmp/post.chainrest.log
$ wc -l /tmp/base.chainrest.log /tmp/post.chainrest.log
1285 /tmp/base.chainrest.log
1285 /tmp/post.chainrest.log
$ diff /tmp/base.chainrest.log /tmp/post.chainrest.log | wc -l
0
```

未过滤前 `diff` 仅 25 行 = 2 行脚本回显（改前/改后各 1）+ 18 行新 `ok` + 1 空行 + 1 行 `18 passed` + 3 行 diff 头，**无任何既有步骤输出变化**。

---

## 4. 边界确认

- 只改 `package.json:11` 一行：`1 insertion(+), 1 deletion(-)`，其它字段/文件未动。
- 未改 `src/**`、未改 `tests/**`（`test_square_usage.mjs` 与基线同 blob）。
- 未合主头；主头仍为 `migration/colab-20261126 @ 30a51e3`（合并下轮与 D1 修复分支串行）。
- 未 force-push；本刀只推 `migration/testchain-square-20261201`。

---

## 5. 推送与自证

- 产出分支：`migration/testchain-square-20261201`（只推分支，不含 `main`）。
- 基线主头（推送前 `ls-remote`）：`30a51e39e5c4fea43ca9f2717f04c9df4cee3c5a  refs/heads/migration/colab-20261126` —— 本刀未触碰。
- 本分支远端 sha 与本地 `HEAD` 一致的 `ls-remote` 原文见交付终报（提交含本报告，sha 无法自指，故不写入本节）。

NEWAPI-SQUARE-CHAIN-DONE
