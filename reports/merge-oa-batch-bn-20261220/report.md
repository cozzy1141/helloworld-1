# one-agent merge batch BN 结算报告

- lane：`fix/merge-oa-batch-bn-20261220` `MERGE-OA-BN-DONE`
- repo：`one-agent`
- 日期：2026-12-20（任务标记；UTC 实际时钟 `2026-12-20T07:32:58Z`）
- 隔离目录：`/work/one-agent-mergebn-1518`（唯一后缀 `1518`，独立 clone，未共用共享 checkout）
- 会话临时目录：`/tmp/lane-mergebn-1518/`
- 本批范围：核并合入 `fix/merge-oa-batch-bm-20261220`（任务标注 7011 报告）到 `beta`；逐支祖先核，已祖先 no-op，冲突跳过；merge lane 只 push 一次 `beta`。
- 性质：仅 merge 至 `beta`，不部署、不推 `main`。本批 1 支，**源支已为 beta 祖先且同头，0 源提交新增，no-op**；仅本报告提交使 `beta` 前进。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 落点 hostname | 执行机 `hostname` → `f712afba7f15`；控制面 `workspace_info.control_host` → `hcss-ecs-47d5`。执行机不是控制面主机；12 位 hex 不单独用于判定沙箱 | PASS |
| `/work` 存在 | `/work` 存在且可写；隔离目录 `/work/one-agent-mergebn-1518` 创建成功 | PASS |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true`，含 `.git` 与工作区 | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`（fetch/push 同） | PASS |
| insteadOf 注入 | `file:/tmp/.gitconfig`：`url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`；`…insteadof git@github.com:`；另有 cnb 两条 | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 `107G`（≥20G） | PASS |
| 隔离 clone | `git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /work/one-agent-mergebn-1518` → rc=0 | PASS |

## 1. 合前核头 / 祖先 / 冒烟节 / 冲突预判

合前 `git ls-remote --heads origin` 实取：`beta=bd880e65c79e0682021f86046fe2d25922f6eef0`、`main=3a8c24422b27be5cdafda9020de4a05da7d85845`（`main` 未动）、`fix/merge-oa-batch-bm-20261220=bd880e65c79e0682021f86046fe2d25922f6eef0`；`fix/merge-oa-batch-bn-20261220` 远端起始不存在（本 lane 创建）。

| 源支 | 头（ls-remote） | 是否 beta 祖先 | 相对 beta 独有 | 冒烟节 | 冲突预判 |
|---|---|---|---:|---|---|
| `fix/merge-oa-batch-bm-20261220`（7011） | `bd880e65c79e0682021f86046fe2d25922f6eef0` | 是（`git merge-base --is-ancestor` rc=0） | 0（`git rev-list --count origin/beta..origin/fix/merge-oa-batch-bm-20261220` = 0） | 有（`reports/merge-oa-batch-bm-20261220/report.md` §3：build + wrangler 真启动 HTTP 冒烟 PASS） | no-op，无合并面，无冲突 |

- `beta` 合前头：`bd880e65c79e0682021f86046fe2d25922f6eef0`（与源支同头）。
- 结论：源支已完全含于 `beta`，本批为 no-op；不执行源支合并，不强解任何冲突。

## 2. 合并结果

`git merge --ff-only origin/fix/merge-oa-batch-bm-20261220`（在 `beta`）→ `Already up to date.`，rc=0。源支 `bd880e6` 已是 `beta` 祖先，`beta..src` 独有提交为 0；无冲突，无跳过支。

本 lane 的报告提交落在 `fix/merge-oa-batch-bn-20261220`，随后 `beta` 以 fast-forward 指向该提交。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

隔离目录 `/work/one-agent-mergebn-1518`，`TMPDIR=/tmp/lane-mergebn-1518/`。本批无源代码改动（纯 no-op + 报告），仍执行构建 + Worker 真启动 + HTTP 接口真调用；合前与合后各一轮。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `TMPDIR=<tmp> npm ci` | 完成；`npm warn install-scripts` 4 包未批准（esbuild@0.28.2、protobufjs@7.6.6、esbuild@0.21.5、workerd@1.20261113.1） | 0 |
| wave3 前端构建（合前） | `TMPDIR=<tmp> npm run build:wave3`（`vite build --config vite.config.ts`） | `✓ built in 14.83s`；入口 `public/assets/wave3-app-DqWKKpuX.js`；仅有 chunk >500kB 警告 | 0 |
| wave3 前端构建（合后） | `TMPDIR=<tmp> npm run build:wave3` | `✓ built in 19.18s`；同上入口与 chunk 警告 | 0 |
| wrangler 版本 | `./node_modules/.bin/wrangler --version` | `4.162.0` | 0 |
| Worker 真启动（合前） | `TMPDIR=<tmp> setsid ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 21964` | `[wrangler:info] Ready on http://127.0.0.1:21964`；LOG_KV/MCP_SERVERS_KV/DB/ASSETS/LOG_ENV/LOG_SAMPLE_RATE/LOG_ASSET_SAMPLE_RATE 绑定全部解析（local） | 0 |
| HTTP `/`（合前） | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:21964/` | `http_code=200` | 0 |
| HTTP `/index.html`（合前） | 同上，路径 `/index.html` | `http_code=200` | 0 |
| 停止复核（合前） | 停止 wrangler/workerd 后 `curl --max-time 3 http://127.0.0.1:21964/` | `curl: (7) Failed to connect … Couldn't connect to server`；本 lane 无 workerd 残留 | 7 |
| Worker 真启动（合后） | `TMPDIR=<tmp> setsid ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 21965` | `[wrangler:info] Ready on http://127.0.0.1:21965`；绑定全部解析（local） | 0 |
| HTTP `/`（合后） | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:21965/` | `http_code=200` | 0 |
| HTTP `/index.html`（合后） | 同上，路径 `/index.html` | `http_code=200` | 0 |
| 停止复核（合后） | 停止 wrangler/workerd 后 `curl --max-time 3 http://127.0.0.1:21965/` | `curl: (7) Failed to connect … Couldn't connect to server`；本 lane 无残留；`pgrep -x workerd` 仅见他 lane（`/work/newapi-mergeb64-1518`）进程，未再处理 | 7 |

判定：**PASS**（合前 + 合后：构建 + Worker 真启动 + HTTP 功能）。本批为纯报告/无运行时代码改动，未新增单元测试面；`package.json` 的 `test` 为占位脚本（`Error: no test specified`），故以真实 build + wrangler 启动为验收证据。

## 4. 推送与回读

| 操作 | 结果 |
|---|---|
| `git push origin fix/merge-oa-batch-bn-20261220` | 1 次；本 lane 报告提交（`MERGE-OA-BN-DONE`） |
| `git push origin HEAD:beta` | **1 次**（本批唯一一次 beta 推送；fast-forward，含本报告） |
| `main` / 备份 / live | 未推送、未 force、未部署 |

- 推送后 `git ls-remote --heads origin beta main fix/merge-oa-batch-bn-20261220` 自核；`beta` 与 lane 头一致，`main` 保持 `3a8c24422b27be5cdafda9020de4a05da7d85845`。
- 无 force push；`beta` 为保护支，仅正常快进一次。

## 5. 源支删除结果

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-bm-20261220` | `git push origin --delete fix/merge-oa-batch-bm-20261220` | rc=0：`- [deleted]         fix/merge-oa-batch-bm-20261220`（该支已完全含于 `beta`，删除安全） |

**本轮 403 清单：无。** `main`/`beta`/备份/live 未尝试删除。

## 6. 新问题

无。

## 7. 结算

| 项 | 结果 |
|---|---|
| marker | `MERGE-OA-BN-DONE` |
| 合入 | `fix/merge-oa-batch-bm-20261220@bd880e6` 已为 `beta@bd880e6` 祖先且同头（0 独有提交，no-op） |
| 冲突 | 0 冲突，0 跳过 |
| 冒烟 | 合前 + 合后 build + wrangler 真启动 HTTP 冒烟 PASS |
| 源支删除 | 成功（rc=0，403 清单无） |
| 保护支 | `main` 未推送、未部署 |
