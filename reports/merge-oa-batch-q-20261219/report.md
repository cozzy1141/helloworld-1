# one-agent merge 批 Q 结算报告

fix/merge-oa-batch-q-20261219 MERGE-OA-BATCH-Q-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-BATCH-Q-DONE`
- 隔离目录：`/tmp/oa-batch-q-dsp-20261219-da59a8dd5036/one-agent-q`（唯一后缀 `q-dsp-20261219-da59a8dd5036`）
- 会话临时目录：`/tmp/oa-batch-q-dsp-20261219-da59a8dd5036/`（会话专属）
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只推一次；本报告另推 `fix/merge-oa-batch-q-20261219`。
- 结算状态：本批已结算，待下一批合入；不声称整条链路完成。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `328d41eaae2a`（12 位 hex，仅记录，不作为沙箱证据） |
| 控制面判定 | 非 `hcss-ecs-47d5`；`/work` 存在（`ls -d /work` → `/work`） |
| 目标仓 | `git -C /work/one-agent rev-parse --show-toplevel` → `/work/one-agent`（正面核验为 git 仓） |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 `cnb.cool` 两条 |
| credential | `credential.helper` 已注入（值脱敏，未读取凭据） |
| 磁盘 | `overlay 108G ... Avail 105G`（≥20G） |

隔离 clone 走 broker insteadOf 通路，未匿名克隆私仓、未读真实密钥：

```text
$ git clone --quiet --single-branch --branch beta https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /tmp/oa-batch-q-dsp-20261219-da59a8dd5036/one-agent-q
rc=0（real 0m27.214s）
```

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判 / 冒烟节

合前 `git ls-remote origin` 相关原文：

```text
bd38bd882a5df75c9fcad82502508b1578745da2\trefs/heads/beta
6810a09fbef4a0a9695e4eb21d3d69e90e74330f\trefs/heads/fix/merge-oa-batch-p-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845\trefs/heads/main
```

| 候选 | 头 | 与任务指定 | beta 是否祖先 | `beta..src` 独有 | 结论 |
|---|---|---|---|---|---|
| batch P 结算报告 | `fix/merge-oa-batch-p-20261219` @ `6810a09` | **一致**（任务指定 @6810a09，目标 beta @bd38bd8） | YES（rc=0，可 FF） | 1 个提交 | FF 合入 |

- 祖先核验：`git merge-base --is-ancestor origin/beta origin/fix/merge-oa-batch-p-20261219` → rc=0 **YES**；`git merge-base` = `bd38bd8` = 合前 beta 头，可 Fast-forward。反向（源是否已含于 beta）为 NO，非 no-op。
- 独有核验：`beta..src` 1 个提交（`6810a09 docs(report): merge batch P ... [MERGE-OA-BATCH-P-DONE]`）。
- 独有内容：`git diff --stat origin/beta...origin/fix/merge-oa-batch-p-20261219` → `reports/merge-oa-batch-p-20261219/report.md | 129 +`，`1 file changed, 129 insertions(+)`。
- 冲突预判：`git merge-tree --write-tree origin/beta origin/fix/merge-oa-batch-p-20261219` → rc=0，无冲突面（git 2.43.0）。
- 源报告冒烟节核验：`reports/merge-oa-batch-p-20261219/report.md` §3 存在（构建 + wrangler 真启动 + `curl /` 200），未缺冒烟节。

## 2. 合并结果

```text
$ git checkout -b fix/merge-oa-batch-q-20261219 beta
$ git merge --ff-only origin/fix/merge-oa-batch-p-20261219
Updating bd38bd8..6810a09
Fast-forward
 reports/merge-oa-batch-p-20261219/report.md | 129 ++++++++++++++++++++++++++++
 1 file changed, 129 insertions(+)
 create mode 100644 reports/merge-oa-batch-p-20261219/report.md
rc=0
```

- 合后本地头：`6810a09fbef4a0a9695e4eb21d3d69e90e74330f`（Fast-forward，无合并提交）。
- 相对合前 beta 仅新增 1 个报告文件；无 `src/`、`public/`、UI 改动，前端守则不适用（未加副标题/说明/辅助标签）。

## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 21s`，rc=0（install-scripts 警告见 §7） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 34.14s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8796` | `[wrangler:info] Ready on http://127.0.0.1:8796` | PASS |
| HTTP `/` | `curl -s -o root.html -w '%{http_code} %{size_download}' --max-time 20 http://127.0.0.1:8796/` | **HTTP 200**（3249B），curl rc=0 | PASS |
| 停止复核 | 终止进程后再 curl | HTTP `000`，curl rc=7（连接失败），`pgrep -af "wrangler dev"` 无残留 | PASS |

原文摘录（脱敏）：

```text
$ npm run build:wave3
✓ built in 34.14s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8796
[wrangler:info] Ready on http://127.0.0.1:8796

$ curl -s -o root.html -w '%{http_code} size=%{size_download}' --max-time 20 http://127.0.0.1:8796/
200 size=3249
curl_rc=0
```

判定：**PASS**。冒烟后已终止本地 wrangler/workerd；再请求返回 `000`（rc=7），端口已释放。

## 4. 推送与回读（beta 只推一次）

推前复核（与 §1 一致，远端未移动）：`beta`=`bd38bd8`，`main`=`3a8c244`。

```text
$ git push origin beta:beta
   bd38bd8..6810a09  beta -> beta
push_beta_rc=0（仅此一次）
$ git ls-remote origin refs/heads/beta refs/heads/main
6810a09fbef4a0a9695e4eb21d3d69e90e74330f\trefs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845\trefs/heads/main
```

`beta` 仅推送一次；`main` 未推、未改（仍为 `3a8c244`）；未部署。

## 5. 源支删除与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-p-20261219` | 1 次 `git push origin --delete` | **rc=0**；输出 `- [deleted] fix/merge-oa-batch-p-20261219` |
| 复核 | `git ls-remote origin refs/heads/fix/merge-oa-batch-p-20261219` | rc=0，无输出（支已不存在） |

无 403；403 清单为空。

## 6. 报告支推送

本报告提交在 `fix/merge-oa-batch-q-20261219`（基于 `beta`=`6810a09`），随后推送该支。

## 7. 新问题

- `npm ci` 对 `esbuild`、`protobufjs`、`workerd` 的 postinstall 给出 install-scripts 警告（脚本未执行）；本次 `build:wave3` 与 `wrangler dev --local` 均正常，未阻塞，非本批阻断项。
- 本地 `wrangler dev --local` 日志出现 `d1 write failed: D1_ERROR: no such table: logs`：本地 D1 未灌 `schema.sql`，属本地开发环境噪声；同一请求 access 日志为 `GET / 200`，curl 判定 200，非仓内回归（本批仅 docs 变更）。
- 冒烟停止编排时 `pkill -f` 误匹配自身 shell（命令退出码 143），随后按进程名复核无残留、端口 HTTP 000，已确认释放。非仓内问题。
