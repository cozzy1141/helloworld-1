# one-agent merge 批 BI 结算报告

- lane：`fix/merge-oa-batch-bi-20261220` `MERGE-OA-BI-DONE`
- repo：`one-agent`
- 日期：2026-12-20（任务标记；UTC 实际时钟）
- 隔离目录：`/work/oa-merge-bi-1303`（唯一后缀 `1303`，独立 clone）
- 会话临时目录：`/tmp/lane-merge-oa-batch-bi-20261220/`
- 本批范围：核已结算报告支 BH（6970）`fix/merge-oa-batch-bh-20261220`、cleanup12（6955）`fix/oa-cleanup12-20261220` 的头/祖先/冒烟节；已祖先则 no-op；并真跑 build + wrangler 真启动冒烟。
- 性质：只处理 `beta`，不部署、不推 `main`。本批两支均为祖先 no-op，**未产生合并、未推 `beta`**；报告推本 lane 分支。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `dce7c6e86cb1`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work` 存在 | `/work` 可写，隔离目录独立 | PASS |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb 两条） | PASS |
| 凭据 helper | `credential.helper=!cred-git-helper` | PASS |
| 磁盘 | `df -h /work` → overlay 可用 `97G`（≥20G） | PASS |
| 隔离 clone | `git clone --filter=blob:none --branch beta <broker-url> /work/oa-merge-bi-1303`；首次 `HTTP 522`，重试成功（broker 瞬时错误，未硬等） | PASS |

`insteadOf` 与 credential helper 均已存在，无需手动补 rewrite；未匿名直连 `github.com` 私仓，未读/回显任何真实密钥。

## 1. 合前核头 / 祖先 / 冒烟节 / 冲突预判

合前 `git ls-remote origin refs/heads/beta refs/heads/main ...` 实取：`beta=0c1504c47d6b21666e84145ebebd57db5611bea3`、`main=3a8c24422b27be5cdafda9020de4a05da7d85845`。

| 源支 | ls-remote 头 | beta 是否祖先 | `beta..src` 独有 | 报告冒烟节 | 判定 |
|---|---|---|---|---|---|
| `fix/merge-oa-batch-bh-20261220`（6970） | **不存在**（远端无此 ref）；报告提交 `0c1504c`（= 当前 `beta` 头，父 `68a41a3`） | **YES**（`0c1504c` 已在 `beta` 上） | 0 | 有：`reports/merge-oa-batch-bh-20261220/report.md` §3 build + wrangler dry-run PASS | **已祖先 no-op，入清理清单** |
| `fix/oa-cleanup12-20261220`（6955） | `7a42c0861da82471a8d93582269d0dc1673f18af` | **YES**（`git merge-base --is-ancestor` rc=0） | 0（`git rev-list --count origin/beta..7a42c08` = 0） | 有：`reports/one-agent-branch-cleanup12-20261220/report.md` §4 `npm ci` + `build:wave3` + `build-wave3-release.sh --check` rc=0 | **已祖先 no-op，入清理清单** |

- 清理清单（祖先 no-op）：`fix/oa-cleanup12-20261220@7a42c08`、BH 报告提交 `0c1504c`（支已不存在，无支可删）。
- 冲突预判：无合并面（两支均无独有提交），无冲突。
- 结论：本批无新提交可合，不算成果。

## 2. 合并结果

无合并动作：未创建 merge commit，`beta` 保持 `0c1504c`，未推 `beta`。无冲突、无强解。

前端：本批无前端/UI 改动，未新增副标题或说明标签（守则不适用）。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

隔离目录 `/work/oa-merge-bi-1303`，临时输出写 `/tmp/lane-merge-oa-batch-bi-20261220/`。本批无代码改动（纯 no-op + 报告），仍真跑安装、构建与 wrangler 真启动。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `TMPDIR=<tmp> npm ci` | 完成；`npm warn install-scripts`（esbuild/workerd/protobufjs 等 postinstall 未批准警告） | 0 |
| wave3 前端构建 | `TMPDIR=<tmp> npm run build:wave3`（`vite build --config vite.config.ts`） | `✓ built in 1m 1s`；入口 `public/assets/wave3-app-DqWKKpuX.js`；仅有 chunk >500kB 警告 | 0 |
| wrangler 版本 | `./node_modules/.bin/wrangler --version` | `4.162.0` | 0 |
| Worker 真启动 | `TMPDIR=<tmp> ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 21958` | `⛅️ wrangler 4.162.0`；`[wrangler:info] Ready on http://127.0.0.1:21958` | 0 |
| HTTP `/` | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:21958/` | `http_code=200`；日志 `GET / 200 OK` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:21958/index.html` | `http_code=200`；日志 `GET /index.html 200 OK` | 0 |
| 停止复核 | TERM wrangler/workerd 进程后 `curl --max-time 3 http://127.0.0.1:21958/` | `curl: (7) Failed to connect`；端口已关闭 | 7 |

判定：**PASS**（HTTP 功能）。本地 dev 日志中的 `D1_ERROR: no such table: logs` 属未初始化本地 D1 的环境伪影，非本批改动引入。

## 4. 推送与回读

- 本 lane 唯一自有分支推送：`git push origin HEAD:fix/merge-oa-batch-bi-20261220`。
- 推送后 `git ls-remote origin refs/heads/fix/merge-oa-batch-bi-20261220` 自核分支头。
- `beta`/`main` 未推送、未 force push、未部署。

## 5. 源支删除尝试与 403 清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/oa-cleanup12-20261220`（祖先 no-op） | `git push --force-with-lease=refs/heads/fix/oa-cleanup12-20261220:7a42c08… origin --delete fix/oa-cleanup12-20261220` | **rc=0**：`- [deleted] fix/oa-cleanup12-20261220` |
| `fix/merge-oa-batch-bh-20261220` | 未尝试删除：`ls-remote` 已证远端不存在 | 无支可删 |

**本轮 403 清单：无。** BG 报告记载的 cleanup12 删除 403 本轮以 lease 删除成功（rc=0），属凭证/权限差异，非新问题。`main`/`beta` 为保护支，未尝试删除。

## 6. 新问题

无。

## 7. 结算

`MERGE-OA-BI-DONE` | BH(6970) 支已不存在、报告提交 `0c1504c` 已祖先 no-op；cleanup12(6955)@`7a42c08` 已祖先 no-op | `beta`@`0c1504c` 未变、未推送 | build + wrangler 真启动 HTTP 冒烟 PASS | 源支 cleanup12 删除 rc=0；BH 支已不存在 | 新问题：无

MERGE-OA-BI-DONE
