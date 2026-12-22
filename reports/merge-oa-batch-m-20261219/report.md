# one-agent merge 批 M 结算报告

fix/merge-oa-batch-m-20261219 MERGE-OA-BATCH-M-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-BATCH-M-DONE`
- 隔离目录：`/work/oa-merge-m1418`（唯一后缀 `m1418`）
- 会话临时目录：`/tmp/oa-merge-m1418-25858`
- 性质：只合 `beta`，不部署、不推 `main`；本报告另推 `fix/merge-oa-batch-m-20261219`。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `8b90d685ea82`（12 位 hex，仅记录，不作为沙箱证据） |
| `/work` | 存在 |
| 目标仓 | `git -C /work/one-agent rev-parse --show-toplevel` → `/work/one-agent`（正面核验为 git 仓） |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 cnb 两条 |
| credential helper | `credential.helper=!cred-git-helper`（只查键名，未打印/读取任何凭据值） |
| 磁盘 | overlay 108G，可用约 103G（≥20G） |

## 1. 逐支核头 / 祖先 / 独有 / 冲突预判

合前 `git ls-remote --heads origin beta fix/merge-oa-batch-l-20261219` 原文：

```text
80ab8b4d45330ef6a63f28ad09d1e972532a562e	refs/heads/beta
836683b5d8ca6cf984cb8e4df7336d762132d39e	refs/heads/fix/merge-oa-batch-l-20261219
```

| 候选 | 对应支 | 头 | beta 是否祖先 | `beta..src` 独有 | 结论 |
|---|---|---|---|---|---|
| 6498 merge-oa-L 结算报告 | `fix/merge-oa-batch-l-20261219` | `836683b` | **YES** | 1 | FF 合入 |

- 方向核验：`git merge-base --is-ancestor origin/beta origin/fix/merge-oa-batch-l-20261219` → YES；反向（L→beta）→ NO。
- 独有内容：`git diff --stat 80ab8b4 836683b` → `reports/merge-oa-batch-l-20261219/report.md | 108 +`，`1 file changed, 108 insertions(+)`；`--name-status` 仅 `A reports/merge-oa-batch-l-20261219/report.md`。
- 冲突预判：beta 是源支祖先，属 FF，不存在冲突面；直接 `git merge --ff-only` 成功（见 §2）。
- 清理清单（≤5）：`fix/merge-oa-batch-l-20261219@836683b`（合后已尝试删除，见 §5）。

## 2. 合并结果

```text
$ git checkout -B beta 80ab8b4
$ git merge --ff-only 836683b
Updating 80ab8b4..836683b
Fast-forward
 reports/merge-oa-batch-l-20261219/report.md | 108 ++++++++++++++++++++++++++++
 1 file changed, 108 insertions(+)
 create mode 100644 reports/merge-oa-batch-l-20261219/report.md
```

- 合后 `beta` 头：`836683b5d8ca6cf984cb8e4df7336d762132d39e`（Fast-forward，无合并提交）
- 相对合前 beta 仅新增 1 个报告文件；无 `src/`、`public/`、UI 改动，前端守则不适用。

## 3. 构建与冒烟

模块：**Worker 本地真启动（wrangler local）+ 静态 assets 关键路径 + 日志健康接口**。

| 检查 | 命令 | 结果原文（脱敏） | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 3m`，rc=0（npm 提示 4 个 install scripts 未自动执行：esbuild/workerd 等，已知项） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 2m 11s`，rc=0 | PASS |
| Worker 启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8787` | `[wrangler:info] Ready on http://127.0.0.1:8787` | PASS |
| HTTP 关键页 | `curl -s -o /dev/null -w '%{http_code}'` | `/` 200（3249B）、`/favicon.1e6bda1f.ico` 200、`/assets/pi-logger-c5fd8d090d.js` 200、`/assets/wave3-app-DqWKKpuX.js` 200、`/assets/index-7282b95bd7.css` 200、`/api/mcp/_servers` 200（`{"serverCount":0,"origin":"default"}`） | PASS |
| 日志健康 | `wrangler d1 execute one-agent-logs --local --file=schema.sql -y`；`curl /api/logs/health` | 建表 rc=0；建表前本地 D1 无 logs 表（启动日志 `D1_ERROR: no such table: logs`，属本地未初始化）；建表后 **200**：`{"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,...}` | PASS |

判定：**PASS**（真启动 + 真 HTTP 调用关键路径；D1 首跑无表为本地未初始化，建表后 200，不是代码回归）。

附注：另测 `/api/schedules` → 404；`src/index.js` 未挂载该路由，属既有行为，与本批（仅报告文件）无关。

## 4. 推送与回读

只向 `beta` push 一次：

```text
$ git push origin beta:beta
   80ab8b4..836683b  beta -> beta      # rc=0
$ git ls-remote origin refs/heads/beta
836683b5d8ca6cf984cb8e4df7336d762132d39e	refs/heads/beta
```

`main` 未推、未改。

## 5. 源支删除尝试清单

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-l-20261219` | 1 次 `git push origin --delete` | **rc=0**；输出 `- [deleted] fix/merge-oa-batch-l-20261219`；回读 `ls-remote --heads` 无输出（支已不存在） |

## 6. beta/main 头与提升建议（不执行）

- `beta` = `836683b`；`main` = `3a8c24422b27be5cdafda9020de4a05da7d85845`。
- `main` 是 `beta` 祖先：`merge-base --is-ancestor main beta` → YES；`rev-list --left-right --count main...beta` → `0 17`（main 落后 0、beta 领先 17）。
- 注：批 L 报告写“beta 领先 main 784”，与现场 `0 17` 不一致（同一 `main` 头 `3a8c244`）；本 lane 只记录现场值，不执行提升。
- 提升建议：**仅建议**，FF 可行但应走既有 beta→main 流程；本 lane 不执行。
- 本 lane **只合 beta，未部署**。

## 7. 新问题

- 无阻塞性新问题。
- 非阻塞发现：批 L 报告“beta 领先 main 784”与现场 `git rev-list --left-right --count main...beta` = `0 17` 不一致；证据为同一 `main` 头 `3a8c244`，建议提升前重新核计数。
