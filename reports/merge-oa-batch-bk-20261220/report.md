# one-agent merge batch BK 结算报告

- lane：`fix/merge-oa-batch-bk-20261220` `MERGE-OA-BK-DONE`
- repo：`one-agent`
- 日期：2026-12-20（任务标记；UTC 实际时钟）
- 隔离目录：`/work/oa-merge-bk-1418`（唯一后缀 `1418`，独立 clone，未共用共享 checkout）
- 会话临时目录：`/tmp/lane-1418-oa-merge-bk/`
- 本批范围：合入 `fix/merge-oa-batch-bj-20261220`、`fix/oa-cleanup14-20261220`、`fix/oa-cleanup15-20261220` 到 `beta`；逐支祖先核，已祖先 no-op，冲突跳过；批内只 push 一次 `beta`。
- 性质：仅 merge 至 `beta`，不部署、不推 `main`。本批 3 支均非祖先，**真合并 3 支，0 冲突，0 跳过**。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `93eb765a9e6e`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work` 存在 | `/work` 存在且可写（`drwxr-xr-x 12 root root`） | PASS |
| 隔离目录 | `/work/oa-merge-bk-1418`，唯一后缀 `1418`，独立 clone | PASS |
| 磁盘 | `df -h /work` → overlay 可用 `107G`（≥20G） | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb 两条） | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| 隔离 clone | `git clone https://github.com/stickland1101/one-agent.git /work/oa-merge-bk-1418` → rc=0 | PASS |

12 位 hex 主机名不能单独证明沙箱；本 lane 以 `/work` 存在 + 隔离 clone 成功作为正面证据。`insteadOf` 已存在，无需手动补 rewrite；未匿名克隆私仓，未读/回显任何真实凭据值。

## 1. 合前核头 / 祖先 / 冲突预判

合前 `git ls-remote` 实取：`beta=5cd5cd084af9169a5d990a31481c9798445e23e4`、`main=3a8c24422b27be5cdafda9020de4a05da7d85845`（`main` 未动）。

| 源支 | 合前头 | beta 是否祖先 | `beta...src` 独有 | 判定 |
|---|---|---|---|---|
| `fix/merge-oa-batch-bj-20261220` | `8eef2d1ccbb24a35128895ef2023c989f5273e74` | NO | beta 2 / src 1 | 真合并 |
| `fix/oa-cleanup14-20261220` | `c5ddc18aa3b13208ec480fcbf8bdc4090fbfb561` | NO | beta 4 / src 1 | 真合并 |
| `fix/oa-cleanup15-20261220` | `300595b339294c3244203dabbca5d14d105fd7b0` | NO | beta 145 / src 1 | 真合并 |

- 冲突预判：3 支改动均为 `reports/` 下各自独立目录，无重叠区域。
- 结论：3 支真合并，0 支祖先 no-op，0 支冲突跳过。

## 2. 合并结果

在隔离 clone 的本地 `beta`（起点 `5cd5cd0`）逐支 `git merge --no-ff`：

| 操作 | 合并提交 | 结果 |
|---|---|---|
| merge `fix/merge-oa-batch-bj-20261220` | `abe5cd8587f75afdaed083bcf7f51284cf1c0caf` | `ort` 策略；无树差异（该支 `8eef2d1` 与 beta 已有 `5cd5cd0` patch-id 相同，均为 batch BJ 结算报告） |
| merge `fix/oa-cleanup14-20261220` | `b2ab374604be67a2351de72bc422245acaf5cedd` | `ort` 策略；`reports/one-agent-branch-cleanup14-20261220/report.md` 新增 121 行 |
| merge `fix/oa-cleanup15-20261220` | `3d7fbf3648c7408cd034bf221bb45b5ea5c268e8` | `ort` 策略；`reports/one-agent-branch-cleanup15-20261220/report.md` 新增 98 行 |
| 冲突 | - | 无 |

合后 `beta` 代码头（结算报告合入前）：`3d7fbf3648c7408cd034bf221bb45b5ea5c268e8`。本批无前端代码改动，不涉及“不加副标题/说明标签”的前端守则。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

隔离目录 `/work/oa-merge-bk-1418`，`TMPDIR=/tmp/lane-1418-oa-merge-bk/`。合并内容为纯报告，但仍执行构建 + Worker 真启动 + HTTP 接口真调用。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `TMPDIR=<tmp> npm ci` | 完成；`npm warn install-scripts`（esbuild/workerd/protobufjs 等 postinstall 未批准警告） | 0 |
| wave3 前端构建 | `TMPDIR=<tmp> npm run build:wave3`（`vite build --config vite.config.ts`） | `✓ built in 15.91s`；入口 `public/assets/wave3-app-DqWKKpuX.js`；仅有 chunk >500kB 警告 | 0 |
| wrangler 版本 | `./node_modules/.bin/wrangler --version` | `4.162.0` | 0 |
| Worker 真启动 | `TMPDIR=<tmp> ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 21963` | `[wrangler:info] Ready on http://127.0.0.1:21963` | 0 |
| HTTP `/` | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:21963/` | `http_code=200`；日志 `GET / 200 OK (275ms)` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:21963/index.html` | `http_code=200` | 0 |
| 停止复核 | 停止 wrangler/workerd 后 `curl --max-time 3 http://127.0.0.1:21963/` | `curl: (7) Failed to connect ... Couldn't connect to server`；`pgrep wrangler/workerd` 无残留 | 7 |

判定：**PASS**（构建 + Worker 真启动 + HTTP 功能）。D1 `no such table: logs` 为本地未初始化环境伪影，非本批改动引入。

## 4. 推送与回读

| 操作 | 结果 |
|---|---|
| `git push origin fix/merge-oa-batch-bk-20261220`（合并头 `3d7fbf3`） | 1 次；`[new branch] fix/merge-oa-batch-bk-20261220 -> fix/merge-oa-batch-bk-20261220` |
| `git push origin beta` | **1 次**（本批唯一一次）；`5cd5cd0..<合入本报告后的 merge 头>` |
| `main` / 备份 / live | 未推送、未 force、未删除 |

- 推送后 `git ls-remote origin refs/heads/beta` 回读头见 lane 结算输出（单次 beta 推送约束下，报告无法在推送前写入自身合并后的最终头）。
- `beta` 为保护支：仅正常快进/合并推送一次，无 force。

## 5. 源支删除尝试与 403 清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-bj-20261220` | `git push origin --delete fix/merge-oa-batch-bj-20261220` | rc=1，**403**：`error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403` |
| `fix/oa-cleanup14-20261220` | `git push origin --delete fix/oa-cleanup14-20261220` | rc=1，**403**：`error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403` |
| `fix/oa-cleanup15-20261220` | `git push origin --delete fix/oa-cleanup15-20261220` | rc=1，**403**：`error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403` |

删除失败后 `git ls-remote` 复核：3 支仍存在（头未变）。`main`/`beta`/备份/live 未尝试删除。

**本轮 403 清单：`fix/merge-oa-batch-bj-20261220`、`fix/oa-cleanup14-20261220`、`fix/oa-cleanup15-20261220`。**

## 6. 新问题

无新增缺陷。源支删除 403 为远端 broker 权限限制（已在 §5 列明），不影响合并与推送结果。

## 7. 结算

`MERGE-OA-BK-DONE` | 3 支非祖先，真合并至 beta，0 冲突，0 跳过 | build + wrangler 真启动 HTTP 冒烟 PASS | 源支删除 3 支均 403（清单见 §5） | 新问题：无 | `main` 未推送、未部署
