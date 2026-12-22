# one-agent merge 批 T 结算报告

fix/merge-oa-batch-t-20261219 MERGE-OA-BATCH-T-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-BATCH-T-DONE`
- 隔离目录：`/tmp/oa-session-t-20261219085735-27742/repo`（唯一后缀 `t-20261219085735-27742`）
- 会话临时目录：`/tmp/oa-session-t-20261219085735-27742/`（会话专属）
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只推一次；本报告另推 `fix/merge-oa-batch-t-20261219`。
- 结算状态：本批已结算，待下一批合入；不声称整条链路完成。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `1c6b909db6ae`（12 位 hex，仅记录，不作为沙箱证据） |
| 控制面判定 | 非 `hcss-ecs-47d5`；`/work` 存在 |
| 目标仓 | `git -C /work/one-agent rev-parse --is-inside-work-tree` → `true`（正面核验为 git 仓，非仅凭 hostname） |
| remote | `origin` → broker `.../git/github/stickland1101/one-agent.git`（值脱敏） |
| insteadOf | 全局配置含 `https://github.com/`、`git@github.com:`（及 cnb.cool 两条）→ `code.stickland.top` broker |
| credential | `credential.helper` 已注入（值脱敏，未读取凭据） |
| 磁盘 | `overlay 108G ... Avail 106G`（≥20G） |

隔离 clone 走 broker insteadOf 通路，未匿名克隆私仓、未读真实密钥。会话临时目录仅用于日志与本报告草稿。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判 / 冒烟节

合前 `git ls-remote origin` 相关原文（脱敏）：

```text
111aae4ed9a4faeb04a8c6d83a0ec6f57d4fd619	refs/heads/beta
236d5519a86a30818661b64138fe159094d430f3	refs/heads/fix/merge-oa-batch-s-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

| 候选 | 头 | beta 是否祖先 | `beta..src` 独有 | 结论 |
|---|---|---|---|---|
| batch S 结算报告 | `fix/merge-oa-batch-s-20261219` @ `236d551` | **YES**（rc=0，可 FF） | 1 个提交 | FF 合入 |

- 祖先核验：`git merge-base --is-ancestor origin/beta origin/fix/merge-oa-batch-s-20261219` → rc=0 **YES**；`git merge-base` = `111aae4` = 合前 beta 头，可 Fast-forward。反向（源是否已含于 beta）rc=1 NO，非 no-op。
- 独有核验：`beta..src` 1 个提交（`236d551 docs(report): merge batch S ... [MERGE-OA-BATCH-S-DONE]`）。
- 独有内容：`git diff --stat origin/beta origin/fix/merge-oa-batch-s-20261219` → `reports/merge-oa-batch-s-20261219/report.md | 128 +`，`1 file changed, 128 insertions(+)`。
- 冲突预判：`git merge-tree --write-tree origin/beta origin/fix/merge-oa-batch-s-20261219` → rc=0，无冲突面。
- 源报告冒烟节核验：`reports/merge-oa-batch-s-20261219/report.md` §3 存在（构建 + wrangler 真启动 + `curl /` 200），未缺冒烟节。

## 2. 合并结果

```text
$ git checkout -b beta origin/beta
Switched to a new branch 'beta'
$ git merge --ff-only origin/fix/merge-oa-batch-s-20261219
Updating 111aae4..236d551
Fast-forward
 reports/merge-oa-batch-s-20261219/report.md | 128 ++++++++++++++++++++++++++++
 1 file changed, 128 insertions(+)
 create mode 100644 reports/merge-oa-batch-s-20261219/report.md
merge_rc=0
```

- 合后本地头：`236d5519a86a30818661b64138fe159094d430f3`（Fast-forward，无合并提交）。
- 相对合前 beta 仅新增 1 个报告文件；无 `src/`、`public/`、UI 改动，前端守则不适用（未加副标题/说明/辅助标签）。

## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 23s`，rc=0（install-scripts 警告见 §7） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 18.17s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8799` | `[wrangler:info] Ready on http://127.0.0.1:8799`（8s 就绪） | PASS |
| HTTP `/` | `curl -s -o root.html -w '%{http_code} %{size_download}' --max-time 20 http://127.0.0.1:8799/` | **HTTP 200**（3249B），curl rc=0 | PASS |
| 停止复核 | 终止进程后再 curl | HTTP `000`，curl rc=7（连接失败），`ps`/`ss` 复核无 wrangler/workerd 残留、端口已释放 | PASS |

原文摘录（脱敏）：

```text
$ npm run build:wave3
✓ built in 18.17s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8799
[wrangler:info] Ready on http://127.0.0.1:8799

$ curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' --max-time 20 http://127.0.0.1:8799/
http=200 size=3249
curl_rc=0

# 停止后
http=000
curl_after_rc=7
```

判定：**PASS**。冒烟后已终止本地 wrangler/workerd；再请求返回 `000`（rc=7），端口已释放。

## 4. 推送与回读（beta 只推一次）

推前复核（与 §1 一致，远端未移动）：`beta`=`111aae4`，`main`=`3a8c244`。

```text
$ git push origin HEAD:beta
   111aae4..236d551  HEAD -> beta
push_beta_rc=0（仅此一次）
$ git ls-remote origin refs/heads/beta refs/heads/main
236d5519a86a30818661b64138fe159094d430f3	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

`beta` 仅推送一次；`main` 未推、未改（仍为 `3a8c244`）；未部署。

## 5. 源支删除与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-s-20261219` | 1 次 `git push origin --delete` | **rc=0**；输出 `- [deleted] fix/merge-oa-batch-s-20261219` |
| 复核 | `git ls-remote origin refs/heads/fix/merge-oa-batch-s-20261219` | rc=0，无输出（支已不存在） |

无 403；403 清单为空。

## 6. 报告支推送

本报告提交在 `fix/merge-oa-batch-t-20261219`（基于 `beta`=`236d551`），随后推送该支。

## 7. 新问题

- `npm ci` 对 `esbuild`（两版本）、`protobufjs`、`workerd` 给出 install-scripts 警告（脚本未执行）；本次 `build:wave3` 与 `wrangler dev --local` 均正常，未阻塞，非本批阻断项。
- 本地 `wrangler dev --local` 日志出现 `d1 write failed ... D1_ERROR: no such table: logs: SQLITE_ERROR`：本地 D1 未灌 `schema.sql`，属本地开发环境噪声；同一请求 access 日志为 `GET / 200`，curl 判定 200，非仓内回归（本批仅 docs 变更）。
