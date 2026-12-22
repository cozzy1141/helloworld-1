# one-agent merge 批 P 结算报告

fix/merge-oa-batch-p-20261219 MERGE-OA-BATCH-P-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-BATCH-P-DONE`
- 隔离目录：`/tmp/oa-merge-p-aff809b976c7.1MaYHF/one-agent`（唯一后缀 `aff809b976c7.1MaYHF`）
- 会话临时目录：`/tmp/oa-merge-p-aff809b976c7.*`（会话专属）
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只推一次；本报告另推 `fix/merge-oa-batch-p-20261219`。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `328d41eaae2a`（12 位 hex，仅记录，不作为沙箱证据） |
| 控制面判定 | 非 `hcss-ecs-47d5`；`/work` 存在 |
| 目标仓 | `git -C /work/one-agent rev-parse --git-dir` → `.git`（正面核验为 git 仓） |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 cnb 两条 |
| credential | `credential.helper=!cred-git-helper`（租约已注入，未读取凭据） |
| 磁盘 | `overlay 108G ... Avail 106G`（≥20G） |

隔离 clone 走 broker insteadOf 通路，未匿名克隆私仓、未读真实密钥：

```text
$ git clone --branch beta --single-branch https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /tmp/oa-merge-p-aff809b976c7.1MaYHF/one-agent
rc=0
```

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判 / 冒烟节

合前 `git ls-remote origin` 相关原文：

```text
40fdc489a161e71773f877e9f9ad8b68ea58f1fd\trefs/heads/beta
bd38bd882a5df75c9fcad82502508b1578745da2\trefs/heads/fix/merge-oa-batch-o-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845\trefs/heads/main
```

| 候选 | 头 | 与任务指定 | beta 是否祖先 | `beta..src` 独有 | 结论 |
|---|---|---|---|---|---|
| batch O 结算报告 | `fix/merge-oa-batch-o-20261219` @ `bd38bd8` | **一致**（任务指定 @bd38bd8，目标 beta @40fdc48） | NO（rc=1，需合） | 1 个提交 | FF 合入 |

- 祖先核验：`git merge-base --is-ancestor origin/fix/merge-oa-batch-o-20261219 HEAD` → **NO**（非已祖先，非 no-op）。
- 独有核验：`beta..src` 1 个提交（`bd38bd8 docs(report): merge batch O ... [MERGE-OA-BATCH-O-DONE]`）；`src^` = `40fdc48` = 合前 beta 头，可 Fast-forward。
- 独有内容：`git diff --stat HEAD...origin/fix/merge-oa-batch-o-20261219` → `reports/merge-oa-batch-o-20261219/report.md | 122 +`，`1 file changed, 122 insertions(+)`。
- 冲突预判：`git merge-tree --write-tree HEAD origin/fix/merge-oa-batch-o-20261219` → rc=0，无冲突面。
- 源报告冒烟节核验：`reports/merge-oa-batch-o-20261219/report.md` §3 存在（构建 + wrangler 真启动 + `curl /` 200），未缺冒烟节。

## 2. 合并结果

```text
$ git merge --ff-only origin/fix/merge-oa-batch-o-20261219
Updating 40fdc48..bd38bd8
Fast-forward
 reports/merge-oa-batch-o-20261219/report.md | 122 ++++++++++++++++++++++++++++
 1 file changed, 122 insertions(+)
 create mode 100644 reports/merge-oa-batch-o-20261219/report.md
rc=0
```

- 合后本地 `beta` 头：`bd38bd882a5df75c9fcad82502508b1578745da2`（Fast-forward，无合并提交）。
- 相对合前 beta 仅新增 1 个报告文件；无 `src/`、`public/`、UI 改动，前端守则不适用（未加副标题/说明标签）。

## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages`，rc=0（install-scripts 警告见 §7） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 18.90s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8795` | `[wrangler:info] Ready on http://127.0.0.1:8795` | PASS |
| HTTP `/` | `curl -s -o root.html -w '%{http_code}' --max-time 20 http://127.0.0.1:8795/` | **HTTP 200**（3249B），curl rc=0 | PASS |
| 停止复核 | 终止进程组后再 curl | HTTP `000`，curl rc=7（连接失败） | PASS |

原文摘录（脱敏）：

```text
$ npm run build:wave3
✓ built in 18.90s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8795
[wrangler:info] Ready on http://127.0.0.1:8795

$ curl -s -o root.html -w '%{http_code}' --max-time 20 http://127.0.0.1:8795/
200
curl_rc=0 bytes=3249
```

判定：**PASS**。冒烟后已终止本地 worker/workerd；再请求返回 `000`，确认进程已停、端口已释放。

## 4. 推送与回读（beta 只推一次）

推前复核：

```text
40fdc489a161e71773f877e9f9ad8b68ea58f1fd\trefs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845\trefs/heads/main
```

```text
$ git push origin beta:beta
   40fdc48..bd38bd8  beta -> beta      # rc=0（仅此一次）
$ git ls-remote origin refs/heads/beta refs/heads/main
bd38bd882a5df75c9fcad82502508b1578745da2\trefs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845\trefs/heads/main
```

`beta` 仅推送一次；`main` 未推、未改（仍为 `3a8c244`）；未部署。

## 5. 源支删除与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-o-20261219` | 1 次 `git push origin --delete` | **rc=0**；输出 `- [deleted] fix/merge-oa-batch-o-20261219` |
| 复核 | `git ls-remote origin refs/heads/fix/merge-oa-batch-o-20261219` | rc=0，无输出（支已不存在） |

无 403；403 清单为空。

## 6. 报告支推送

本报告提交在 `fix/merge-oa-batch-p-20261219`（基于 `beta`=`bd38bd8`），随后推送该支。

## 7. 新问题

- `npm ci` 对 `esbuild`、`protobufjs`、`workerd` 的 postinstall 给出 install-scripts 警告（脚本未执行）；本次 `build:wave3` 与 `wrangler dev --local` 均正常，未阻塞，非本批阻断项。
- 冒烟编排时首次后台进程组终止方式不当，残留 wrangler/workerd 已按进程组（pgid）清理，端口 8795 复核已释放（HTTP 000）。非仓内问题。
