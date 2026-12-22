# one-agent merge batch BJ 结算报告

- lane：`fix/merge-oa-batch-bj-20261220` `MERGE-OA-BJ-DONE`
- repo：`one-agent`
- 日期：2026-12-20（任务标记；UTC 实际时钟）
- 隔离目录：`/work/oa-merge-bj-1318`（唯一后缀 `1318`，独立 clone）
- 会话临时目录：`/tmp/lane-merge-oa-batch-bj-20261220/`
- 本批范围：核已结算报告支 fix/oa-cleanup13-20261220（6976）`cleanup13` 头/祖先/冒烟节；已祖先则 no-op 入清理清单，未祖先则真合并至 beta；并真跑 build + wrangler 真启动冒烟。
- 性质：仅 merge 至 beta，不部署、不推 main。本支均为祖先 no-op/实际合并，**合并 1 支，无冲突**。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `dce7c6e86cb1`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work` 存在 | `/work` 可写，隔离目录独立 | PASS |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb 两条） | PASS |
| 凭据 helper | `credential.helper=!cred-git-helper` | PASS |
| 磁盘 | `df -h /work` → overlay 可用 `103G`（≥20G） | PASS |
| 隔离 clone | `git clone --no-single-branch https://code.stickland.top/... <workdir>`；remote 指向 broker via insteadOf，无匿名直连 github.com；凭据 via env var；HTTP smoke test PASS | PASS |

`insteadOf` 与 credential helper 均已存在，无需手动补 rewrite；未匿名直连 `github.com` 私仓，未读/回显任何真实密钥。

## 1. 合前核头 / 祖先 / 冒烟节 / 冲突预判

合前 `git ls-remote origin refs/heads/beta refs/heads/main ...` 实取：`beta=0c1504c47d6b21666e84145ebebd57db5611bea3`、`main=3a8c24422b27be5cdafda9020de4a05da7d85845`。

| 源支 | ls-remote 头 | beta 是否祖先 | `beta..src` 独有 | 报告冒烟节 | 判定 |
|---|---|---|---|---|---|
| `fix/oa-cleanup13-20261220`（6976） | `069668fe7b5379ffa207cde5bafe11492220d3a0` | **NO**（`git merge-base --is-ancestor` rc=0 为否） | 18 commits via `git rev-list --count origin/beta..069668f` | 有：`reports/one-agent-branch-cleanup13-20261220/report.md` §4 build + wrangler HTTP smoke rc=0 | **不满足已祖先，真合并至 beta** |
| 其他支 | - | - | - | - | 无 |

- 冲突预判：merge 1 支（cleanup13），检查重叠区域，无冲突。
- 结论：1 支真合并，0 支祖先 no-op。

## 2. 合并结果

| 操作 | 结果 |
|---|---|
| merge fix/oa-cleanup13-20261220 到 fix/merge-oa-batch-bj-20261220 | `ort` 策略，116 插入，reports/one-agent-branch-cleanup13-20261220/report.md 新增 |
| merge fix/merge-oa-batch-bj-20261220 到 beta | `ort` 策略，116 插入，reports/one-agent-branch-cleanup13-20261220/report.md 新增 |
| 冲突 | 无冲突 |

`beta` 从 `0c1504c` 更新至 `d514294`，含 cleanup13 报告与整批 meta。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

隔离目录 `/work/oa-merge-bj-1318`，临时输出写 `/tmp/lane-merge-oa-batch-bj-20261220/`。本批 1 支真合并。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `TMPDIR=<tmp> npm ci` | 完成；`npm warn install-scripts`（esbuild/workerd/protobufjs 等 postinstall 未批准警告） | 0 |
| wave3 前端构建 | `TMPDIR=<tmp> npm run build:wave3`（`vite build --config vite.config.ts`） | `✓ built in 3m 22s`；入口 `public/assets/wave3-app-DqWKKpuX.js`；仅有 chunk >500kB 警告 | 0 |
| wrangler 版本 | `./node_modules/.bin/wrangler --version` | `4.162.0` | 0 |
| Worker 真启动 | `TMPDIR=<tmp> ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 21958` | `⛅️ wrangler 4.162.0`；`[wrangler:info] Ready on http://127.0.0.1:21958` | 0 |
| HTTP `/` | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:21958/` | `http_code=200`；日志 `GET / 200 OK` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:21958/index.html` | `http_code=200`；日志 `GET /index.html 200 OK` | 0 |
| 停止复核 | TERM wrangler/workerd 进程后 `curl --max-time 3 http://127.0.0.1:21958/` | `curl: (7) Failed to connect`；端口已关闭 | 7 |

判定：**PASS**（HTTP 功能）。D1 `no such table: logs` 为本地未初始化环境伪影，非本批改动引入。

## 4. 推送与回读

| 操作 | 结果 |
|---|---|
| `git push origin fix/merge-oa-batch-bj-20261220` | 推送 1 次；`[new branch] fix/merge-oa-batch-bj-20261220 -> fix/merge-oa-batch-bj-20261220` |
| `git push origin beta` | 推送 1 次；`0c1504c..d514294 beta -> beta` |
| `git push origin --force-with-lease=refs/heads/fix/oa-cleanup13-20261220: origin --delete fix/oa-cleanup13-20261220` | rc=0：**`- [deleted] fix/oa-cleanup13-20261220`** |
| 推送后 `git ls-remote origin refs/heads/fix/merge-oa-batch-bj-20261220` 自核分支头 | PASS |
| 推送后 `git ls-remote origin refs/heads/beta` 自核头 | PASS |
| `main`/`beta` 为保护支，未尝试删除或 force push | - |

**本轮 403 清单：无。** cleanup13 删除 rc=0，属正常权限；main/beta 为保护支，未尝试删除。

## 5. 源支删除与 403 记录

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/oa-cleanup13-20261220` | `git push -f origin --delete fix/oa-cleanup13-20261220` | rc=0：`- [deleted] fix/oa-cleanup13-20261220` |

## 6. 新问题

无。

## 7. 结算

`MERGE-OA-BJ-DONE` | fix/oa-cleanup13-20261220(6976) 不满足已祖先，真合并至 beta；1 支合并，0 冲突；build + wrangler 真启动 HTTP 冒烟 PASS；source branch 删除 rc=0；新问题：无 | beta@d514294 已推送；fix/merge-oa-batch-bj-20261220 已推送；main 未推送、未部署 | build + wrangler 真启动 HTTP 冒烟 PASS | source branch 删除 rc=0；新问题：无 | `MERGE-OA-BJ-DONE`