# one-agent merge 批 AF 结算报告

fix/merge-oa-batch-af-20261219 MERGE-OA-AF-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-AF-DONE`
- 隔离目录：`/work/oa-merge-af-2103`（唯一后缀 `2103`，全新 clone，非共享 checkout）
- 会话临时目录：`/tmp/oa-merge-af-2103-sess`（会话专属，含 merge/build/wrangler/curl 日志）
- 本批范围：`6651` merge-AE（`fix/merge-oa-batch-ae-20261219`）、`6656` cleanup4（`fix/oa-cleanup4-20261219`），以及其余已结算且未合 `beta` 的报告/文档支：branch-audit、`report/oa-beta-ready-20261214`、investigate 1046/1206、cred-beta-push-retest。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次；本报告另推 `fix/merge-oa-batch-af-20261219`。
- 结算状态：已结算待合（报告支待合）；`beta` 已推进并回读。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `cc29d19d2091`（12 位 hex，仅记录，不作为沙箱证据） |
| `/work` | 存在；`df -h /work` → `overlay 108G 2.9G 105G 3% /`（可用 105G ≥ 20G） |
| 目标仓 | `git -C /work/one-agent rev-parse --show-toplevel` → `/work/one-agent`（正面核验为 git 仓） |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 `cnb.cool` 两条 |
| 磁盘 | 105G 可用（≥20G，通过） |

`/work` 与 checkout 均存在，未触发 insteadOf 手动注入分支；隔离 clone 经现有 rewrite 从 broker remote 拉取，未匿名直连 `github.com` 私仓，未读取、记录或回显任何凭据。hostname 仅记录，沙箱落点由上述正面条件核验。clone 为 `--filter=blob:none`，未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

合前 `git ls-remote` 相关原文（clone 时快照，仅 heads，无凭据）：

```text
38fcbebbfb838c50dc639dc1c4fea3086ca3dde0\trefs/heads/beta
05a4549498679debc69bc2350ab733f6f03932bf\trefs/heads/fix/merge-oa-batch-ae-20261219
8a5cf02c2c1b3249eb8606d2ce53120e08eb472b\trefs/heads/fix/oa-cleanup4-20261219
300197607a649776e43b78e6fbd5e9190b7d0455\trefs/heads/fix/branch-audit-one-agent-20261219
fa511754e76ddbf9996704cda98ad6036c37c96f\trefs/heads/report/oa-beta-ready-20261214
2c4f93869f1de0a08b63202a2c8cdea9b6444026\trefs/heads/investigate/one-agent-beta-ready-20261215
2e71e54bf07db9c0c929e24f3c4f6c200316cd75\trefs/heads/investigate/one-agent-beta-ready-22a7974-20261215
950ff86fd8ab797f6e5569e6604630e8c681118e\trefs/heads/fix/cred-beta-push-retest-20261216
3a8c24422b27be5cdafda9020de4a05da7d85845\trefs/heads/main
ls_remote_rc=0
```

（合前一次 `ls-remote --heads` 曾返回空输出且 rc=0，属 broker 瞬时异常；重试即恢复，未据此判定任何分支不存在。）

| 源支 | 远端头 | 相对 beta 祖先关系 | 独有提交 | 冲突预判 |
|---|---|---|---|---|
| AE `fix/merge-oa-batch-ae-20261219` | `05a4549` | beta 是其祖先（可 FF） | 1 | `merge-tree` 干净 |
| cleanup4 `fix/oa-cleanup4-20261219` | `8a5cf02` | 互非祖先 | 2 | `merge-tree` 干净 |
| branch-audit `fix/branch-audit-one-agent-20261219` | `3001976` | 互非祖先 | 1 | `merge-tree` 干净 |
| OA 报告 `report/oa-beta-ready-20261214` | `fa51175` | 互非祖先 | 1 | `merge-tree` 干净 |
| investigate 1046 `investigate/one-agent-beta-ready-20261215` | `2c4f938` | 互非祖先 | 1 | `merge-tree` 干净 |
| investigate 1206 `investigate/one-agent-beta-ready-22a7974-20261215` | `2e71e54` | 互非祖先 | 1 | `merge-tree` 干净 |
| cred retest `fix/cred-beta-push-retest-20261216` | `950ff86` | 互非祖先 | 3 | `merge-tree` 干净 |

未合但**跳过**的支：

| 支 | 远端头 | 跳过原因 |
|---|---|---|
| `fix/one-agent-assets-stale-cleanup-20261219` | `885c372` | 对 beta `merge-tree` 冲突 → 按“冲突跳过” |
| `fix/one-agent-bundle-backfill-20261215` | `798d616` | 冲突跳过（且 branch-audit 判被取代疑似） |
| `fix/one-agent-bundle-stale-audit-20261218` | `2bc22a5` | 冲突跳过（且被取代疑似） |
| `fix/one-agent-eval-nowrite-20261215` | `26d1039` | 冲突跳过（且被取代疑似） |
| `fix/one-agent-integration-20261215` | `08b57ac` | 冲突跳过（且被取代疑似） |
| `fix/one-agent-integration2-20261215` | `06e08ae` | 冲突跳过（且被取代疑似） |
| `fix/one-agent-integration3-20261215` | `f08231f` | 冲突跳过（需人工解） |
| `fix/one-agent-narrow-20261215` | `cda0c4e` | 冲突跳过（且被取代疑似） |
| `fix/one-agent-stale-bundle-cleanup-20261215` | `c56592c` | 冲突跳过（且被取代疑似） |
| `fix/one-agent-wave3-entry-20261215` | `f568472` | 冲突跳过（且被取代疑似） |
| `fix/one-agent-pi-ai-browser-20261215` | `892878b` | merge-tree 干净，但为代码/测试支且 branch-audit 判已被 integration2 取代；非“已结算报告支”，不合 |

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-af-20261219 origin/beta
$ git merge --ff-only origin/fix/merge-oa-batch-ae-20261219
Updating 38fcbeb..05a4549
Fast-forward
 reports/merge-oa-batch-ae-20261219/report.md | 145 ++++++++++++++++++++++++++
merge_ae_rc=0

$ git merge --no-ff -m 'merge: fix/oa-cleanup4-20261219 (cleanup4 report) into beta [MERGE-OA-AF]' origin/fix/oa-cleanup4-20261219
$ git merge --no-ff -m 'merge: fix/branch-audit-one-agent-20261219 (branch audit report) into beta [MERGE-OA-AF]' origin/fix/branch-audit-one-agent-20261219
$ git merge --no-ff -m 'merge: report/oa-beta-ready-20261214 (OA beta-ready report) into beta [MERGE-OA-AF]' origin/report/oa-beta-ready-20261214
$ git merge --no-ff -m 'merge: investigate/one-agent-beta-ready-20261215 (OA beta-ready 1046 report) into beta [MERGE-OA-AF]' origin/investigate/one-agent-beta-ready-20261215
$ git merge --no-ff -m 'merge: investigate/one-agent-beta-ready-22a7974-20261215 (OA beta-ready 1206 report) into beta [MERGE-OA-AF]' origin/investigate/one-agent-beta-ready-22a7974-20261215
$ git merge --no-ff -m 'merge: fix/cred-beta-push-retest-20261216 (cred beta push retest record) into beta [MERGE-OA-AF]' origin/fix/cred-beta-push-retest-20261216
六次 merge rc 均为 0
```

- merge 提交：`d4f543b`（cleanup4）、`51ccd27`（branch-audit）、`38cbd20`（OA 报告）、`3b0e264`（1046）、`a36ba7d`（1206）、`7502488`（cred retest）。
- 合后头：`7502488cec05ab47d5d8998b73441839ff2399ca`。
- 相对合前 beta：`git rev-list --left-right --count origin/beta...HEAD` → `0\t16`（beta 无独有，新增 16 个提交）。
- 净改动面：`8 files changed, 873 insertions(+)`，仅 `cleanup4-report.txt`、`.credretest-*.md` 与 `reports/` 下报告；无 `src/`、`public/`、UI 改动，前端守则不适用（未加副标题/说明/辅助标签）。

## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 3m`，rc=0（install-scripts 警告见 §7） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 3m 4s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18936` | wrangler 4.162.0，`Ready on http://127.0.0.1:18936` | PASS |
| HTTP `/` | `curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' --max-time 30 http://127.0.0.1:18936/` | **http=200**（size=3249），rc=0；响应含 `<title>one-agent</title>` | PASS |
| HTTP 入口资产 | `curl -s -o /dev/null -w 'http=%{http_code} size=%{size_download}' --max-time 60 http://127.0.0.1:18936/assets/wave3-app-DqWKKpuX.js` | **http=200**（size=6726971），rc=0 | PASS |
| 停止复核 | 终止 wrangler/workerd 后再 curl | http=`000`，rc=7（连接失败）；端口 18936 已释放，无残留进程 | PASS |

原文摘录（脱敏）：

```text
$ npm ci --no-audit --no-fund
added 271 packages in 3m
npm_ci_rc=0

$ npm run build:wave3
public/assets/wave3-app-DqWKKpuX.js   6,719.67 kB │ gzip: 2,815.97 kB
✓ built in 3m 4s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18936
⛅️ wrangler 4.162.0
[wrangler:info] Ready on http://127.0.0.1:18936

root http=200 size=3249
asset http=200 size=6726971

（终止后）
after_stop http=000
curl_after_stop_rc=7
port_18936_released
```

判定：**PASS**（模块：Worker 入口/静态资产服务；确切命令如上；结果原文已脱敏，无凭据）。本批仅报告/文档变更，未改运行时代码；仓库 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 `git ls-remote origin refs/heads/beta refs/heads/main` | `38fcbeb...\trefs/heads/beta`；`3a8c244...\trefs/heads/main` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`38fcbeb..7502488  HEAD -> beta` |
| 回读 `git ls-remote origin refs/heads/beta refs/heads/main` | `7502488...\trefs/heads/beta`；`3a8c244...\trefs/heads/main`（未动） |

`beta` 仅一次成功推送，无 force push；`main` 未推、未改；未部署。

## 5. 源支删除与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-ae-20261219` | `git push origin --delete` | **rc=0**：`- [deleted]` |
| `fix/oa-cleanup4-20261219` | 同上 | **rc=0**：`- [deleted]` |
| `fix/branch-audit-one-agent-20261219` | 同上 | **rc=0**：`- [deleted]` |
| `fix/cred-beta-push-retest-20261216` | 同上 | **rc=0**：`- [deleted]` |
| `report/oa-beta-ready-20261214` | 同上 | **rc=1，HTTP 403**（broker 拒绝） |
| `investigate/one-agent-beta-ready-20261215` | 同上 | **rc=1，HTTP 403**（broker 拒绝） |
| `investigate/one-agent-beta-ready-22a7974-20261215` | 同上 | **rc=1，HTTP 403**（broker 拒绝） |

复核：`git ls-remote origin` 显示 403 的三支仍存在（头未变），已删四支均无输出。403 非 5xx 瞬时错误，未重试；403 清单为上述三支。

## 6. 报告支推送

合后先在 `7502488` 推送一次 checkpoint 到 `fix/merge-oa-batch-af-20261219`（rc=0，`ls-remote` 回读同头）。本报告提交在 checkpoint 之上，随后再次推送该支；推送后以 `git ls-remote origin refs/heads/fix/merge-oa-batch-af-20261219` 自核头。`beta` 不再二次推送。

## 7. 新问题

- **源支删除 403**：`report/oa-beta-ready-20261214`、`investigate/one-agent-beta-ready-20261215`、`investigate/one-agent-beta-ready-22a7974-20261215` 删除时 broker 返回 HTTP 403（rc=1），三支仍留在远端。影响：仅源支清理不完整，不影响 `beta` 已合入内容。建议：由具备删除权限的 executor 复核后清理。
- **broker 瞬时异常（非阻断）**：合前一次 `ls-remote --heads` 返回空输出且 rc=0，重试后恢复正常；未据此做任何分支存在性判定。
- **非阻断记录**：`npm ci` 对 `esbuild`/`workerd`/`protobufjs` 给出 install-scripts 未执行警告；build 与 wrangler 真启动均正常。wrangler 本地日志出现 `d1 write failed ... no such table: logs`，原因是本地 D1 未执行 `schema.sql` 初始化，不是本批改动引入；HTTP `/` 与入口资产均 200，判定不受影响。

## 8. 结算

`MERGE-OA-AF-DONE` | `beta` 单次推送 `38fcbeb..7502488` 并回读 | 合并 7 支（AE FF + cleanup4/branch-audit/OA report/1046/1206/cred retest） | 跳过冲突 10 支 + 被取代代码支 1 支 | 源支删除 4 成功 / 3 × 403 | 构建 rc=0、wrangler HTTP 冒烟 PASS | 新问题：删除 403（见 §7）
