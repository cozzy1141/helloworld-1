# one-agent merge 批 AB 结算报告

fix/merge-oa-batch-ab-20261219 MERGE-OA-AB-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-AB-DONE`
- 隔离目录：`/work/oa-merge-ab-1918`（唯一后缀 `ab-1918`）
- 会话临时目录：`/tmp/oa-merge-ab-1918.l8wXq7`（会话专属）
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次；本报告另推 `fix/merge-oa-batch-ab-20261219`。
- 结算状态：已结算待合（报告支待合）；`beta` 已推进并回读。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `b0f0ce00f784`（12 位 hex，仅记录，不作为沙箱证据） |
| 租约宿主 / 路径映射 | `workspace_info`：control `hcss-ecs-47d5`，local `/home/collin/one-agent` ↔ remote `/work/one-agent` |
| `/work` | 存在（当前目录 `/work/one-agent`） |
| 目标仓 | `git -C /work/one-agent rev-parse --is-inside-work-tree` → `true`（正面核验为 git 仓） |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 `cnb.cool` 两条 |
| 磁盘 | `overlay 108G ... Avail 107G`（≥20G） |

未出现 `/work` 缺失或 checkout 缺失，因此未触发 insteadOf 手动注入/隔离 clone 验证分支；clone 走 broker remote，未匿名直连 `github.com` 私仓，未读取或记录凭据。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

合前 `git ls-remote origin` 相关原文：

```text
605a451c16ebfcf0d84e3d9a3bead540471779f6	refs/heads/beta
5d9d7f065b59b99bf51f77a6438f59d5c81077ac	refs/heads/fix/oa-beta-verify4-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

| 项 | 结果 |
|---|---|
| 源支 | `fix/oa-beta-verify4-20261219` @ `5d9d7f0` |
| 合前 beta 头 | `605a451` |
| 源是否已祖先（no-op 判定） | **NO**：`git merge-base --is-ancestor origin/fix/oa-beta-verify4-20261219 origin/beta` → rc=1，非 no-op |
| merge-base | `7fe46187e11e5c042c45011c53201db49ad54795` |
| `beta..src` 独有 | 1 个提交：`5d9d7f0 docs(report): add OA-BETA-VERIFY4 verification report [OA-BETA-VERIFY4]` |
| `src..beta` 独有 | 4 个提交（beta 已被 merge-AA 推进：`605a451`、`12b3136`、`7fdf703`、`72fc17a`） |
| 独有内容 | `git diff --stat <merge-base> origin/fix/oa-beta-verify4-20261219` → `reports/oa-beta-verify4-20261219/report.md | 70 +`，1 file changed, 70 insertions(+) |
| 冲突预判 | `git merge-tree --write-tree origin/beta origin/fix/oa-beta-verify4-20261219` → rc=0，树 `069f879667c36197a7d75b4a4175e9d43cf23ff8`，无冲突 |

**6613 merge-AA 在飞防覆盖**：合前与推前两次 `ls-remote` 均显示 `beta=605a451`（未移动）；只做非 force 推送，未覆盖新头。若推送时远端已推进，本批会重新取头再合，而不是强推。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ab-20261219 origin/beta
$ git merge --no-ff --no-edit origin/fix/oa-beta-verify4-20261219 -m "merge: fix/oa-beta-verify4-20261219 (report only) into beta [MERGE-OA-AB]"
Merge made by the 'ort' strategy.
 reports/oa-beta-verify4-20261219/report.md | 70 ++++++++++++++++++++++++++++++
 1 file changed, 70 insertions(+)
 create mode 100644 reports/oa-beta-verify4-20261219/report.md
merge_rc=0
```

- 合后头：`c4b479b07310b3ab089a4a04f4b9cc8a22528135`（合并提交，父：`605a451` + `5d9d7f0`）。
- 相对合前 beta：`0 2`（left-right count，新增源支 1 提交 + 1 合并提交）。
- 改动面仅 `reports/oa-beta-verify4-20261219/report.md`；无 `src/`、`public/`、UI 改动，前端守则不适用（未加副标题/说明/辅助标签）。

## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 24s`，rc=0（install-scripts 警告见 §7） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 18.78s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18918` | `[wrangler:info] Ready on http://127.0.0.1:18918` | PASS |
| HTTP `/` | `curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' --max-time 20 http://127.0.0.1:18918/` | **http=200**（size=3249），curl rc=0 | PASS |
| HTTP 入口资产 | `curl ... http://127.0.0.1:18918/assets/wave3-app-DqWKKpuX.js` | **http=200**（size=6726971），curl rc=0 | PASS |
| 停止复核 | 终止进程组后再 curl | http=`000`，curl rc=7（连接失败）；端口 18918 已释放，无 workerd 残留 | PASS |

原文摘录（脱敏）：

```text
$ npm ci --no-audit --no-fund
added 271 packages in 24s
npm_ci_rc=0

$ npm run build:wave3
✓ built in 18.78s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18918
[wrangler:info] Ready on http://127.0.0.1:18918

$ curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' --max-time 20 http://127.0.0.1:18918/
http=200 size=3249 curl_rc=0

$ curl -s -o /dev/null -w 'http=%{http_code} size=%{size_download}' --max-time 20 http://127.0.0.1:18918/assets/wave3-app-DqWKKpuX.js
http=200 size=6726971 curl_rc=0
```

判定：**PASS**（模块：Worker 入口/静态资产服务；确切命令如上；结果原文已脱敏，无凭据）。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 首次 `git push origin HEAD:beta` | **rc=1**：`error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502`；随后 `ls-remote` 仍为 `605a451`（远端未应用） |
| 5xx 退避重试（协议允许 3 次，退避 10s） | 第 1 次重试 **rc=0**：`605a451..c4b479b  HEAD -> beta` |
| 回读 `git ls-remote origin refs/heads/beta refs/heads/main` | `c4b479b07310b3ab089a4a04f4b9cc8a22528135	refs/heads/beta`；`3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main`（未动） |

`beta` 仅一次成功推送（首次 502 未生效，重试一次成功）；无 force push；`main` 未推、未改；未部署。

## 5. 源支删除与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/oa-beta-verify4-20261219` | 1 次 `git push origin --delete` | **rc=0**；输出 `- [deleted] fix/oa-beta-verify4-20261219` |
| 复核 | `git ls-remote origin refs/heads/fix/oa-beta-verify4-20261219` | rc=0，无输出（支已不存在） |

无 403；403 清单为空。

## 6. 报告支推送

本报告提交在 `fix/merge-oa-batch-ab-20261219`（基于 `beta`=`c4b479b`），随后推送该支；推送后以 `ls-remote` 自核头。`beta` 不再二次推送。

## 7. 新问题

- broker 首次 `beta` 推送返回瞬时 **HTTP 502**；按 5xx 退避重试 1 次后成功，远端未出现半写（回读为预期的 `c4b479b`）。非仓内问题，不阻塞。
- `npm ci` 对 `esbuild`、`protobufjs`、`workerd` 给出 install-scripts 警告（脚本未执行）；本次 `build:wave3` 与 `wrangler dev --local` 均正常，非本批阻断项。
- 本地 `wrangler dev --local` 日志出现 `d1 write failed: D1_ERROR: no such table: logs`：本地 D1 未灌 `schema.sql`，属本地开发环境噪声；同一请求 `GET /` 返回 200，curl 判定 200，非仓内回归（本批仅 docs 变更）。
