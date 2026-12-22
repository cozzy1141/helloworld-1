# one-agent merge 批 O 结算报告

fix/merge-oa-batch-o-20261219 MERGE-OA-BATCH-O-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-BATCH-O-DONE`
- 隔离目录：`/work/oa-merge-o-o-20261219-071417-16636`（唯一后缀 `o-20261219-071417-16636`）
- 会话临时目录：`/tmp/lane-merge-oa-o/`
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只推一次；本报告另推 `fix/merge-oa-batch-o-20261219`。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `4dedac18dc49`（12 位 hex，仅记录，不作为沙箱证据） |
| 控制面判定 | 非 `hcss-ecs-47d5`；`/work` 存在 |
| 目标仓 | `git -C /work/one-agent rev-parse --show-toplevel` → `/work/one-agent`（正面核验为 git 仓） |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 cnb 两条 |
| 租约 | `BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216`，trace/task `8a318ae8`（环境变量键值，未读取凭据） |
| 磁盘 | `overlay 108G ... Avail 107G`（≥20G） |

隔离 clone 走 broker insteadOf 通路，未匿名克隆私仓：

```text
$ git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /work/oa-merge-o-o-20261219-071417-16636
Cloning into '/work/oa-merge-o-o-20261219-071417-16636'...
rc=0
```

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

合前 `git ls-remote origin` 相关原文：

```text
b9842440274777cd505a78b4de664327a3cd3805	refs/heads/beta
40fdc489a161e71773f877e9f9ad8b68ea58f1fd	refs/heads/fix/merge-oa-batch-n-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

| 候选 | 头 | 与任务指定 | beta 是否祖先 | `beta..src` 独有 | 结论 |
|---|---|---|---|---|---|
| batch N 结算报告 | `fix/merge-oa-batch-n-20261219` @ `40fdc48` | **一致**（任务指定 @40fdc48） | **YES**（`beta`→`src`） | 1 个提交 | FF 合入 |

- 祖先核验：`git merge-base --is-ancestor origin/beta origin/fix/merge-oa-batch-n-20261219` → **YES**（rc=0）；merge-base = `b9842440274777cd505a78b4de664327a3cd3805`。
- 独有核验：`beta..src` 1 个提交（`40fdc48 docs(report): merge batch N ... [MERGE-OA-BATCH-N-DONE]`），`src..beta` 0 个。
- 独有内容：`git diff --stat origin/beta...origin/fix/merge-oa-batch-n-20261219` → `reports/merge-oa-batch-n-20261219/report.md | 107 +`，`1 file changed, 107 insertions(+)`。
- 冲突预判：`git merge-tree --write-tree --name-only origin/beta origin/fix/merge-oa-batch-n-20261219` → rc=0，tree `6aabb8134d8c0e66fda3484ed5ec7371de6e853e`，无冲突面。
- 源报告冒烟节核验：`reports/merge-oa-batch-n-20261219/report.md` §3 存在，含 `npm run build:wave3`、`wrangler dev --local` 真启动、`curl` 关键页（`/` 200）。**未缺冒烟节，不触发“缺冒烟退回不合”。**

## 2. 合并结果

```text
$ git checkout -B beta origin/beta
$ git merge --ff-only origin/fix/merge-oa-batch-n-20261219
Updating b984244..40fdc48
Fast-forward
 reports/merge-oa-batch-n-20261219/report.md | 107 ++++++++++++++++++++++++++++
 1 file changed, 107 insertions(+)
 create mode 100644 reports/merge-oa-batch-n-20261219/report.md
rc=0
```

- 合后 `beta` 头：`40fdc489a161e71773f877e9f9ad8b68ea58f1fd`（Fast-forward，无合并提交）。
- 相对合前 beta 仅新增 1 个报告文件；无 `src/`、`public/`、UI 改动，前端守则不适用（未加副标题/说明标签）。

## 3. 合后构建与冒烟

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | rc=0（含 install-scripts 提示，见 §7） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 17.64s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8794` | `[wrangler:info] Ready on http://127.0.0.1:8794`（5s 内） | PASS |
| HTTP `/` | `curl -s -o root.html -w '%{http_code}' --max-time 20 http://127.0.0.1:8794/` | **HTTP 200**（3249B），curl rc=0 | PASS |

原文摘录：

```text
$ npm run build:wave3
✓ built in 17.64s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8794
[wrangler:info] Ready on http://127.0.0.1:8794

$ curl -s -o root.html -w '%{http_code}' --max-time 20 http://127.0.0.1:8794/
200
curl_rc=0 bytes=3249
```

判定：**PASS**。冒烟后已终止本地 worker；再请求返回 `000`（连接失败），确认进程已停。

## 4. 推送与回读（beta 只推一次）

```text
$ git push origin beta:beta
   b984244..40fdc48  beta -> beta      # rc=0
$ git ls-remote origin refs/heads/beta refs/heads/main
40fdc489a161e71773f877e9f9ad8b68ea58f1fd	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

`beta` 仅推送一次；`main` 未推、未改（仍为 `3a8c244`）。

## 5. 源支删除与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-n-20261219` | 1 次 `git push origin --delete` | **rc=0**；输出 `- [deleted] fix/merge-oa-batch-n-20261219` |
| 复核 | `git ls-remote origin refs/heads/fix/merge-oa-batch-n-20261219` | rc=0，无输出（支已不存在） |

无 403；403 清单为空。

## 6. 报告支推送

本报告提交在 `fix/merge-oa-batch-o-20261219`（基于 `beta`=`40fdc48`），随后推送该支。

## 7. 新问题

- `npm ci` 对 `esbuild`、`workerd`、`protobufjs` 的 postinstall 给出 install-scripts 警告（脚本未执行）；本次 `build:wave3` 与 `wrangler dev --local` 均正常，未阻塞。后续如遇二进制缺失可再评估，非本批阻断项。
