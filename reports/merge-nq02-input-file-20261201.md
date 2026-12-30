# 合并报告：NQ02-④ `input_file` base64 形态 → `migration/colab-20261126`

- 仓库：`stickland1101/newapi`
- 执行 lane：`/work/newapi/mg-nq02-4`（新建空目录 clone，**未复用** `/work/newapi/repo`）
- 合并类任务：本刀只合 ④ 一支（不合 ⑥、不合 square_usage）
- 合并提交：`abf5c87fa8f4a809ae8b23a9e5a090ba951e95dd`
- 时间：2026-12-01

---

## 1. 前置核对（`git ls-remote`，实测）

```console
$ git ls-remote origin refs/heads/migration/colab-20261126 refs/heads/migration/nq02-input-file-20261201
a807c0ae22e474f18d6dbde7580e7e621dd8d42f	refs/heads/migration/colab-20261126
97df01e7976c011215a019c4512f262359d30d4e	refs/heads/migration/nq02-input-file-20261201
```

- 主头 = `a807c0ae…` ✅ 与任务给定一致（**未被其它 lane 前移**）
- ④ 支 = `97df01e…` ✅
- 结论：不是 `-ALREADY-MERGED` 情形，正常执行合并。

## 2. clone / sparse

```console
$ git clone --depth 1 --single-branch --branch migration/colab-20261126 --filter=tree:0 … mg-nq02-4
$ git sparse-checkout set --skip-checks src tests scripts public reports package.json
$ git rev-parse HEAD
a807c0ae22e474f18d6dbde7580e7e621dd8d42f
```

- 未用 `--filter=blob:none`、未 `--all`、未无 refspec 的 `fetch origin`。
- `sparse-checkout set` 首次报 `fatal: 'package.json' is not a directory`，改用 `--skip-checks` 后生效（`public/` 与 `tests/` 均在集合内，未遗漏）。
- 浅克隆两侧无公共祖先 → `merge-tree` 首跑报 `refusing to merge unrelated histories`；用 `git fetch --deepen=200 origin <ref>` 补齐两侧历史后 `merge-base` 恢复。
- **实测补充事实（与任务书不同但更有利）**：`97df01e` 的祖先里**已包含主头 `a807c0ae`**（`git merge-base --is-ancestor HEAD nq02-4` = YES），即 ④ 支是主头的严格后代，`--no-ff` 合并为一等值双亲合并、无冲突。

## 3. merge-tree 干跑

```console
$ git merge-tree --write-tree HEAD nq02-4
434c52648de8eb19f344986f5dc577b701519915
$ echo $?
0        # 冲突文件清单：空
```

分支面（`git diff --stat HEAD nq02-4`）：

```
 reports/nq02-input-file-20261201.md | 293 +++++++++++++++++++++++++++++++++++
 src/protocol_convert.js             | 108 ++++++++++++-
 tests/test_responses_input_file.mjs | 256 ++++++++++++++++++++++++++++++++
 3 files changed, 653 insertions(+), 4 deletions(-)
```

`package.json` **不在**变更面内 ✅。

## 4. 合并提交

```console
$ git merge --no-ff nq02-4 -m "merge: NQ02-④ input_file base64 形态（1575 @ 97df01e）"
Merge made by the 'ort' strategy.
 reports/nq02-input-file-20261201.md | 293 ++++++++++++++++++++++++++++++++++++
 src/protocol_convert.js             | 108 ++++++++++++-
 tests/test_responses_input_file.mjs | 256 ++++++++++++++++++++++++++++++++++++
 3 files changed, 653 insertions(+), 4 deletions(-)
```

parents / 树核验：

```console
$ git rev-parse HEAD
abf5c87fa8f4a809ae8b23a9e5a090ba951e95dd
$ git rev-parse HEAD^1
a807c0ae22e474f18d6dbde7580e7e621dd8d42f      # 主头（合前）
$ git rev-parse HEAD^2
97df01e7976c011215a019c4512f262359d30d4e      # ④ 支
$ git rev-parse HEAD^{tree}
434c52648de8eb19f344986f5dc577b701519915      # = merge-tree 干跑树，逐字符相同
```

> **诚实登记**：首次 `git merge` 因容器缺 `user.name/user.email` 以 `fatal: unable to auto-detect email address` 中 abort；核验 `git status` 干净、无 `.git/MERGE_HEAD`、无 staged 写入（**在任何状态写入前中止**）。随后仅设**仓库本地**身份（`Muse <muse@local>`）并重跑同一 `--no-ff` 合并一次成功。合并结果唯一，无中间提交、无重试语义。

## 5. 五道闸门（合前基线 = `a807c0ae`，合后 = `abf5c87`，同一配方重跑）

| # | 闸门 | 判定口径 | 合前（`a807c0ae`） | 合后（`abf5c87`） | 结果 |
|---|---|---|---|---|---|
| a | `node tests/test_responses_input_file.mjs` | `# tests/# pass/# fail` | 文件不存在（支内新增） | **tests 18 / pass 18 / fail 0**（skipped 0） | ✅ |
| b | `npm run test:unit`（2a 原链） | 整链逐行 `diff` + `not ok` 增量 | 1287 行，`not ok` **0**，`ok` 961，在 `test_gap023_pat_wiring.mjs` 触 `ECONNREFUSED 127.0.0.1:8787` 崩停 | 1287 行，`not ok` **0**，`ok` 961，**同一点同一条崩停** | ✅ **整份日志 `diff` = 0 行（逐字节相同）** |
| c | 2b 失败名单（含 barrier 前后） | `not ok` / `NOT OK` 名单集增量 | `not ok` 0；barrier 第 1266 行 `channel_priority: 30 passed, 0 failed` | `not ok` 0；同 barrier 行 | ✅ **失败名单增量 0** |
| d | 全量回测 `python3 tests/backtest.py --mode local --base http://127.0.0.1:8799 --no-reseed` | PASS/FAIL/SKIP 名单（去 `:: 详情`）逐行 `diff` | **880/1004 passed（3 skipped）**，FAIL 121 | **880/1004 passed（3 skipped）**，FAIL 121 | ✅ FAIL 名单 `diff` **0**；全 1004 名单 `diff` **0**；计数逐项相同 |
| e | `git diff HEAD^1 HEAD --stat -- package.json` | 输出为空 | — | **0 行**；blob `91cca93b…` 两侧同值 | ✅ 未动 `package.json:11` |

### 闸门 a 原文

```console
$ node tests/test_responses_input_file.mjs
1..18
# tests 18
# suites 0
# pass 18
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 350.648258
```

### 闸门 b 原文（2a）

```console
$ npm run test:unit    # 两侧 rc=1
$ wc -l 2a-base.log 2a-post.log
  1287 2a-base.log
  1287 2a-post.log
$ grep -cE '^[[:space:]]*ok[[:space:]]'   2a-base.log 2a-post.log   # 961 / 961
$ grep -cE '^[[:space:]]*not ok'          2a-base.log 2a-post.log   # 0 / 0
$ diff 2a-base.log 2a-post.log | wc -l
0                                    # 整份日志零差异
$ sed -n '1266p' 2a-post.log
channel_priority: 30 passed, 0 failed
$ tail -4 2a-post.log                # 与合前同一处中止（前置缺陷，非本刀引入）
    code: 'ECONNREFUSED',
    syscall: 'connect',
    address: '127.0.0.1',
    port: 8787
```

### 闸门 c 原文（2b）

```console
$ grep -cE '^[[:space:]]*not ok' 2a-base.log   # 0
$ grep -cE '^[[:space:]]*not ok' 2a-post.log   # 0
# 中止点（两侧同文件同行号同错误）：
2a-post.log:1274:    at async call (file:///work/newapi/mg-nq02-4/tests/test_gap023_pat_wiring.mjs:45:15)
2a-post.log:1275:    at async login (file:///work/newapi/mg-nq02-4/tests/test_gap023_pat_wiring.mjs:55:13)
2a-post.log:1276:    at async file:///work/newapi/mg-nq02-4/tests/test_gap023_pat_wiring.mjs:61:15 {
```

### 闸门 d 原文（回测，合前基线 `880/1004` 复现一致）

配方（两侧严格同配方，参照 `reports/merge-nq05-20261201.md` 闸门 3）：

```bash
./node_modules/.bin/wrangler d1 execute newapi-db --local --file schema.sql
python3 scripts/seed.py --local --reset --admin-password 'AdminPass123!'   # worker 停机时 seed
./node_modules/.bin/wrangler dev --local --port 8799 &                     # 隔离端口，不占 8787
python3 tests/backtest.py --mode local --base http://127.0.0.1:8799 --no-reseed
```

```console
$ tail -1 bt-base.log
==> 880/1004 passed（3 skipped）. reports: …/backtest-local.json
$ tail -1 bt-post.log
==> 880/1004 passed（3 skipped）. reports: …/backtest-local.json
$ # 计数
base: PASS=880 FAIL=121 SKIP=3
post: PASS=880 FAIL=121 SKIP=3
$ echo "fail_diff=$(diff fail-base.txt fail-post.txt | wc -l)"
fail_diff=0
$ echo "all1004_diff=$(diff all-base.txt all-post.txt | wc -l)"
all1004_diff=0
```

> 说明：回测两份**原始日志** `diff` 为 872 行，全部落在**运行期数据**上（token `id`、随机 token 名 `usage-A50A14`、`key`、`chatcmpl-…` UUID、`created` 时间戳、`used_quota` 等自增/随机值），无一条 PASS/FAIL **判定**发生变化 —— 判定名单（1004 条含 PASS/FAIL/SKIP 前缀）`diff` 为 **0 行**。这是两次独立 DB 状态的必然噪声，不属回归。

### 闸门 e 原文（`package.json` 未动）

```console
$ git diff HEAD^1 HEAD --stat -- package.json    # 空输出
$ echo "pkg_diff_lines=$(git diff HEAD^1 HEAD -- package.json | wc -l)"
pkg_diff_lines=0
$ git rev-parse HEAD:package.json ; git rev-parse HEAD^1:package.json
91cca93b90307416ef184bbeee906df3393d8b78
91cca93b90307416ef184bbeee906df3393d8b78
```

### 附加：相邻回归（本刀触及 `src/protocol_convert.js`，顺手逐个跑）

```console
$ node tests/test_protocol_convert.mjs            # == RESULT: 35 passed, 0 failed ==
$ node tests/test_responses_claude_first_user.mjs # 12/12 passed
$ node tests/test_schema_flatten.mjs              # # tests 17 / # pass 17 / # fail 0
```

## 6. 与合前头的失败名单 diff

| 套件 | 合前 FAIL/NOTOK 名单 | 合后 | diff |
|---|---|---|---|
| `npm run test:unit`（2a） | `not ok` × 0（在 `test_gap023_pat_wiring.mjs` 因需活体 `:8787` 中止） | 同 | **0 行（整份日志逐字节相同）** |
| 回测（`backtest.py --mode local`） | 121 条 FAIL（全部环境类：出网被拒 / 支付密钥缺失 / dev var 未开 / `port 8799 is not allowed` 类） | 121 条，同名单 | **0 行** |

已知前置缺陷登记（按 1492 §5 / 1508 口径，**不计本刀回归**）：

1. `test:unit` 在 `tests/test_gap023_pat_wiring.mjs:56` 需活体 `:8787`，无监听即 `ECONNREFUSED` 中止 —— 改前改后**同一处、输出逐字相同**。
2. 回测 880/1004（121 FAIL / 3 SKIP）为本环境不可复现项，两侧同名单；**不宣称 1004 全绿**，按增量 0 判。
3. 回测会覆写被跟踪的 `reports/backtest-local.{json,md}`；两次跑完均 `git checkout --` 复原，**回测产物未进任何提交**（`git status` 干净）。

## 7. push 与自证

**合并提交推送（实测原文）**

```console
$ git push origin HEAD:migration/colab-20261126
To https://github.com/stickland1101/newapi.git
   a807c0a..abf5c87  HEAD -> migration/colab-20261126
push_rc=0

$ git ls-remote origin refs/heads/migration/colab-20261126
abf5c87fa8f4a809ae8b23a9e5a090ba951e95dd	refs/heads/migration/colab-20261126
$ git rev-parse HEAD
abf5c87fa8f4a809ae8b23a9e5a090ba951e95dd
```

一致：远端主头 == 本地 HEAD == `abf5c87fa8f4a809ae8b23a9e5a090ba951e95dd`。

**本报告提交**：紧随其后以快进方式推入同一分支，推送后再次以 `git ls-remote` == `git rev-parse HEAD` 自证（终态原文见交付回帖末段）。合并提交 `abf5c87` 为终态头的直接父提交，在远端可达。

- push 重试：0 次（首次即成功）
- force-push：无


## 8. 未做项（明确边界）

1. **未合** NQ02-⑥（`migration/nq02-reasoning-effort-20261201 @ a9bc56e`）。
2. **未合** square_usage（`migration/square-usage-impl-20261201 @ 44ad57c`）。
3. 未改 `package.json:11`（新测试**未**入 `test:unit` 链，留待后续 lane 按既定顺序处理）。
4. 未改任何实现逻辑（本刀零冲突，未做任何 theirs/ours 取舍）。
5. 未 force-push、未碰其它分支、未建 worktree、未用 `--filter=blob:none`。
6. 未跑需活体 `:8787` 的 `test_gap023_pat_wiring.mjs` 通过性验证（前置缺陷，越界）。

NEWAPI-NQ02-INPUT-FILE-MERGE-DONE
