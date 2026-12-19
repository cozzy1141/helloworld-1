# one-agent merge 批 W 结算报告

fix/merge-oa-batch-w-20261219 MERGE-OA-BATCH-W-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-BATCH-W-DONE`
- 隔离目录：`/tmp/oa-merge-w/w-d6b136ce-20261219094905`（唯一后缀 `w-d6b136ce-20261219094905`）
- 会话临时目录：`/tmp/oa-merge-w/w-d6b136ce-20261219094905/logs/`（会话专属，仅放 clone/构建/wrangler 日志）
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只推一次；本报告另推 `fix/merge-oa-batch-w-20261219`。
- 结算状态：本批已结算，待下一批合入；不声称整条链路完成。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `c5f97555a55f`（12 位 hex，仅记录，不作为沙箱证据） |
| 控制面判定 | 非 `hcss-ecs-47d5`；`/work` 存在 |
| 目标仓 | `git -C /work/one-agent rev-parse --is-inside-work-tree` → `true`（正面核验为 git 仓，非仅凭 hostname） |
| remote | `origin` → broker `.../git/github/stickland1101/one-agent.git`（值脱敏） |
| insteadOf | 全局配置含 `https://github.com/`、`git@github.com:`（及 cnb.cool 两条）→ `code.stickland.top` broker |
| credential | `credential.helper` 已注入（值脱敏，未读取凭据） |
| 磁盘 | `overlay 108G ... Avail 102G`（≥20G） |

隔离 clone 走 broker insteadOf 通路，未匿名克隆私仓、未读真实密钥。会话临时目录仅用于日志与本报告草稿。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判 / 冒烟节

合前 `git ls-remote --heads origin` 相关原文（脱敏）：

```text
dee66cccd0ab7e1e26964f111ab633118bcf8c0f	refs/heads/beta
974303c2a532d7443d8cefc7779fd818c7977109	refs/heads/fix/merge-oa-batch-v-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

| 候选 | 头 | beta 是否祖先 | `beta..src` 独有 | 结论 |
|---|---|---|---|---|
| batch V 结算报告支 | `fix/merge-oa-batch-v-20261219` @ `974303c` | **YES**（rc=0，可 FF） | 1 个提交 | FF 合入 |

- 派单引用 `6567`（merge-oa-V）：全 ref 未找到字面同名支，对应实际结算支为 `fix/merge-oa-batch-v-20261219`（其报告 marker `MERGE-OA-BATCH-V-DONE`）。
- 派单引用 `6563`（merge-oa-U）：`fix/merge-oa-batch-u-20261219` 已由批 V 合入并删除（`git ls-remote --heads origin` 无此支），其报告 `reports/merge-oa-batch-u-20261219/report.md` 已在 `beta`（`dee66cc`）内，本次无需重复合入。
- 祖先核验：`git merge-base --is-ancestor dee66cc 974303c` → rc=0 **YES**；反向 `git rev-list --count 974303c..dee66cc` → `0`，非 no-op 且无 beta 独有提交。
- 独有核验：`beta..src` 1 个提交（`974303c docs(report): merge batch V ... [MERGE-OA-BATCH-V-DONE]`）。
- 独有内容：`git diff --stat origin/beta origin/fix/merge-oa-batch-v-20261219` → `reports/merge-oa-batch-v-20261219/report.md | 119 +`，`1 file changed, 119 insertions(+)`。
- 冲突预判：`git merge-tree --write-tree dee66cc 974303c` → rc=0，tree `7eea37c`，无冲突面。
- 源报告冒烟节核验：`reports/merge-oa-batch-v-20261219/report.md` 第 66 行存在 `## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）`，未缺冒烟节。
- 前端守则：本支仅新增报告文件（`reports/`），无 `src/`、`public/`、UI 改动，不适用（未加副标题/说明/辅助标签）。
- 并发核验：派单提到 `6572 oa-beta-promote-verify2` 在飞；推送前再次 `ls-remote`，`beta` 仍为 `dee66cc`（未移动）。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-w-20261219 origin/beta
$ git merge --ff-only origin/fix/merge-oa-batch-v-20261219
Updating dee66cc..974303c
Fast-forward
 reports/merge-oa-batch-v-20261219/report.md | 119 ++++++++++++++++++++++++++++
 1 file changed, 119 insertions(+)
 create mode 100644 reports/merge-oa-batch-v-20261219/report.md
merge_rc=0
```

- 合后本地头：`974303c2a532d7443d8cefc7779fd818c7977109`（Fast-forward，无合并提交）。
- 相对合前 beta 仅新增 1 个报告文件。

## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | rc=0（install-scripts 警告见 §5） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 40.57s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8799` | `[wrangler:info] Ready on http://127.0.0.1:8799` | PASS |
| HTTP `/` | `curl -s -o root.html -w '%{http_code} %{size_download}' --max-time 20 http://127.0.0.1:8799/` | **HTTP 200**（3249B），curl rc=0 | PASS |
| 接口 `/api/proxy` | `curl ... http://127.0.0.1:8799/api/proxy` | **HTTP 400**（36B）`{"error":{"message":"invalid JSON"}}`，curl rc=0（无参数时的预期拒绝，接口路径已响应） | PASS |
| 停止复核 | 终止进程后再 curl；`ss`/`pgrep` 复核 | HTTP `000`，curl rc=7（连接失败）；端口 8799 已释放，无 wrangler/workerd 残留 | PASS |

冒烟节原文（脱敏）：

```text
[wrangler:info] Ready on http://127.0.0.1:8799
root: 200 3249
curl_root_rc=0
api/proxy: 400 36
curl_proxy_rc=0
{"error":{"message":"invalid JSON"}}
after_stop: 000
post_curl_rc=7
port_8799_free
no_wrangler_workerd_residue
```

综合判定：**PASS**（非 FAIL / 非 UNKNOWN）。

## 4. 推送与源支删除

```text
$ git push origin 974303c:refs/heads/beta
   dee66cc..974303c  974303c2a532d7443d8cefc7779fd818c7977109 -> beta
beta_push_rc=0
$ git ls-remote origin refs/heads/beta
974303c2a532d7443d8cefc7779fd818c7977109	refs/heads/beta
```

- `beta` **只推一次**，rc=0，远端头复核为 `974303c`。
- 源支删除：`git push origin --delete fix/merge-oa-batch-v-20261219` → `- [deleted]`，rc=0；删除后 `git ls-remote --heads origin 'refs/heads/fix/merge-oa-batch-v-*' | wc -l` → `0`，复核无残留。
- 未推 `main`（远端 `main` 保持 `3a8c244`）；未执行部署。

## 5. 新问题

- `npm ci` 报 `install-scripts` 警告：`esbuild`、`protobufjs`、`workerd` 的 postinstall 未执行（与批 U/V 记录相同）。本次构建与 wrangler 真启动均通过，未阻塞；记录待后续统一处理。
- broker 在 fetch / ls-remote 时偶发 `522`，重试后成功；未阻塞。
- 本地 `wrangler dev` 日志出现 `d1 write failed: no such table: logs`（本地 D1 未建表，日志写入副效应），HTTP 响应正常；非阻塞观察，未影响冒烟判定。
- 无其他新问题。

## 6. 头汇报

| ref | 头 |
|---|---|
| `beta` | `974303c2a532d7443d8cefc7779fd818c7977109` |
| `main` | `3a8c24422b27be5cdafda9020de4a05da7d85845`（未改动） |

只合 `beta`，不部署。
