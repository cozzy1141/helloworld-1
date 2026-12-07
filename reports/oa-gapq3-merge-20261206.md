# one-agent GAP Q3 合入刀（merge，串行 main 写者）— 2026-12-07

> 本文件为合入刀 `merge/oa-gapq3-20261206` 的终稿报告。
> 远端显式：`https://github.com/stickland1101/one-agent.git`，主头分支 `main`。
> 本刀只合入不部署；产物走合并分支，门禁全过后一次普通 push 合并分支、再一次 FF 推主头（禁 force）。

## Gate0 v3（先行，实测通过）

- 凭据：`install -m 600 /work/credstage/.git-credentials → ~/.git-credentials`，sha256 与源一致（`c543bdee…`，只报元信息）；`credential.helper=store`。
- `git ls-remote` 四头 rc=0，逐字匹配锚点：

| ref | 回读 SHA | 锚点 | 判定 |
|---|---|---|---|
| `main` | `b77270984198011f036eb93be8a65f7ad3dcb079` | `b772709…` | ✅ |
| `feat/oa-gap-q3-20261206` | `ec6fe005946ec900ed6519175c2566c28f55ed83` | `ec6fe00` | ✅ |
| `prep/oa-gapq3-merge-20261206` | `7b80ce8aaccf30da4165b5a407ceb63778724a3d` | `7b80ce8` | ✅ |
| `verify/oa-gapq3-20261206` | `dfc396d4b7ada7f0baf827ddb9555cc78918102d` | `dfc396d` | ✅ |

- 显式远端克隆（`git clone https://github.com/stickland1101/one-agent.git`），非租约/本地复用。
- 工具链：git 2.43.0 / Node v22.23.4 / npm 10.8.2 / 2 核 / 12 GiB。

## 主头漂移（`076c8088 → b772709`）

- 仅 2 文件、+215/−0：`reports/oa-lab-dv1-merge-20261206.md`、`reports/oa-lab-dv1-mergeprep-20261206.md`（DV-1 合入刀 docs）。
- 与 Q3 文件面（11 文件）**零交叠**；`src/app/wave3-app.tsx` 在 `076c8088` 与 `b772709` 逐字节一致（blob `e512317b…`）。
- 串行位满足：Q2 已落地（`2ce71ce` 在祖先链），Q4/Q5/Q6 未动。

## 重做 merge-tree 与文本重放预演（对 `b772709`）

- `git merge-tree --write-tree --name-only b772709 ec6fe00`：**rc=1**，唯一冲突 `src/app/wave3-app.tsx`，结果树 `94913e2dcd5f3a59a758fe6f7473ee183e1573f4`。
- 文本重放（`rebase --onto` 等价线性重放，源 = 预备 seg1 五提交 `f513a25 546fae3 53c572b 5e2678d 588b121`，跳过同步合并 `24a2975`）：仅 `546fae3` 一步冲突、**恰 1 hunk**（`mcpSources` 行后），与 merge-tree 预测逐字一致。
- 冲突处置（逐 hunk，禁 ours/theirs、禁整文件取舍）：**删除 incoming 旧静态 `runCommand` 定义**，保留 Q3 VFS 块与 Q2 路由版 `runCommand`。
- 处置后自检：`const runCommand` 计数 = **1**（仅 Q2 路由版）；`baseGenerationTools` 含 `...fileTools`；接口 Q1 getter 与 Q3 五字段并存；return 对象 getter/`getGenerationTools`/`fileTools`/`vfs`/`vfsKind`/`vfsReadOnly`/`releaseVfsLease` 并存；发送点 `turnTools` + `getTools` + `skipTool` 并存；无冲突标记。
- 旧预演树 `dddcf332`（对 `076c8088`）仅作参照，未复用；本刀 wave3 结果 blob `ab458d066d5f937bba27e5f0e3b288c641c70ea0`。

## 合并分支产物

- 分支 `merge/oa-gapq3-20261206`（自 `b772709` 切出），代码面 = 五提交线性重放 + 测试适配 `5a56ecc` + 预备报告/证据 docs。
- 相对 `b772709`：**13 文件 +2716/−16** = Q3 净 11 文件 + 预备报告 `reports/oa-gapq3-mergeprep-20261206.md` + 证据 `reports/oa-gapq3-mergeprep-20261206-evidence/full-suite-summary.txt`。
- 零新增 `worker/`、网关面；`src/index.js`、`wrangler.toml` 对 main diff = 0 行。

## 门禁（双侧，同跑器 blob `89f1d5e7…`、同 Node、同锁 `4d56e4b6…`）

| 项 | main `b772709`（第一父） | 合并候选 |
|---|---|---|
| `npm run typecheck:app` | **rc=0**（0 诊断） | **rc=0**（0 诊断） |
| 定向 `run_oa_gap_q3_filetools.sh` | —（Q3 新增） | **13/13 PASS，rc=0** |
| 定向 `run_oa_wave1d_backtest.sh` | — | **40/40 PASS，rc=0** |
| 全量 `run_oa_wave3_full_suite.sh` | **667 / 666 / 0 / 1**，rc=0（79.3s） | **681 / 680 / 0 / 1**，rc=0（80.4s） |
| `npm run build:wave3` | rc=0，入口 `wave3-app-BsEuSD5D.js` 1,055.83 kB sha256 `d346ddb2…` | rc=0，入口 `wave3-app-U1zK0Vaq.js` 1,075.36 kB sha256 `e72c40a7…` |

- 全量日志 sha256：main `31df527768f1c4751f150a1600966a6671ae65cf84022ba9469e25ef56535bbe`（158032 B）、cand `0d112c119686ad6df98f552f7cb6ae793eb7252c346067e2efd0eebda8ecc78a`（161656 B）。
- 逐名机算对称差：`only_cand` = **14**（Q3 新增 13 定向 + `OA-GAPQ3-R1` DiffPreview 同引用数组）、`only_base` = **0**、`fail` 对称差 = **∅**、`skip` 对称差 = **∅**（双侧同 1 项 `A4 R-c [BLOCKED-CODEKNIFE]`）。
- 计数自洽：681 = 680+0+1、667 = 666+0+1；差 +14 tests/+14 pass 恰为 Q3 新增。
- 构建产物已清理、双工作树干净；未构建/未推送任何 Docker 镜像，未部署。

## agent-browser 真机面（按任务书清单，未缩减）

- 运行：`npm run build:wave3` 后 `OA_PW_ROOT=/tmp/oa-gap-q3-pw node eval/e2e/oa-gap-q3-browser.e2e.mjs`（Playwright 1.65.2 + 真实 Chromium headless shell 159，scratch 安装于 `/tmp`，不入仓）。
- 结果：**20/20 PASS，rc=0**。覆盖：① OPFS 哨兵逐字、② 审批门内/外字节一致（Reject 零落盘 / Approve 落盘）、③ 只读 EROFS、④ 生成面读审批-free / 写单次审批、DiffPreview 同引用数组 R1、R2 网关负例（浏览器仅触碰静态资源与既有 `POST /api/proxy`，信封冻结、无新路由）、无未捕获 page error、无硬请求失败。
- 传输面诚实口径（沿用 harness 文档）：浏览器 bundle 为本树真实 vite 产物、点击/按键为真实 Chromium 动作；模型上游为本地 `/api/proxy` 脚本化 SSE 替身，未接生产网关、无真实 key。**活体上游模型 = 真 key smoke，不在本刀范围**。
- 证据输出：`/tmp/oa-gapq3-e2e-evidence/results.json`（未覆盖仓内既有 Q3 证据）。

## 回读与终判

- 合并分支与主头推送后回读三值（`main` 远端 / `main` 本地 / `merge/oa-gapq3-20261206`）逐字一致，确认本刀未污染他 lane。
- 回滚：`git cherry-pick --abort` / 合入刀 revert 单提交；预备分支废弃仅删远端目标分支，对 `main` 零影响。

OA-GAPQ3-MERGE-DONE