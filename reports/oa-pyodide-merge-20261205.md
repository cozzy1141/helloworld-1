# one-agent Pyodide 修复合入刀 · 执行报告（串行 main 写者）

- 执行后端：**remote（pi-remote，executor `/work`）**；独占工作区 `/work/one-agent-3199`（tree:0 + sparse，cone=`reports`）
- 显式远端（未从租约推断）：`https://github.com/stickland1101/one-agent.git`
- Gate0：凭据 `~/.config/git/credentials`（0600，仅查存在性/权限，未读内容）；`ls-remote HEAD` rc=0；仓库本地 identity `one-agent-bot <one-agent-bot@one-agent.local>`
- 角色：本刀唯一 main 写者（接 MCP 合入之后）

## 块①  合入前守卫 — PASS

- main 头核对：远端 `ls-remote --heads main` = `e47c6e3fb8db89dd7a1cda394253cee14e9b3cb7`（与交办一致，**无漂移**）
- 3140 verdict 回读：`verify/oa-pyodide-fix-reverify2-20261205` @ `35e08a1` → `reports/oa-pyodide-fix-reverify2-20261205.md`
  - 标题 `…独立复验终稿`；四项表：1 首轮执行 PASS / 2 刷新后文件 IO（核心判据，`AFTER_RELOAD OA_REFRESH_42`）PASS / 3 异常恢复 PASS / 4 硬超时 PASS
  - **末行 marker = `OA-PYODIDE-REVERIFY2-DONE`** → 门已开
- merge-tree 重跑（全历史 fetch 后，`merge-base = b81e67f`）：
  - `git merge-tree --write-tree e47c6e3 49253cf` → **rc=0**，无冲突文件列表（零重叠）
  - 候选树 = `43c1b5b8f0bfaa710ff967ef7453c7301b0fe19d` ↔ 3185 预演登记 `43c1b5b8` **逐位一致**
- 回滚点登记：`e47c6e3`（合入前 main 头，回滚恒等基准）
- 修复证据：`fix/oa-pyodide-fs-persist-20261204` @ `49253cf`（与 3140 复验同源）
- 说明：3185 预演提交 `742fde9` 未在本仓库 ref 中（报告引用编号），其结论已由本次 merge-tree 重跑独立复现

## 块②  候选树全量套件 vs 基线 — PASS

- 统一 runner：`tests/run_oa_wave3_full_suite.sh`（tsc 全量编译 + `node --test`；`npm ci` 于本 lane 安装 275 包，锁文件一致）
- 两侧工作树：基线 `e47c6e3`（`git worktree` 检出）/ 候选 = 合入树 `e87e69d`（= 纯候选树 `43c1b5b8` + 仅本报告文件，`git diff --stat` 已证 1 文件 19 行）

| 树 | tests | pass | fail | cancelled | skipped |
|---|---|---|---|---|---|
| 基线 `e47c6e3` | 582 | 581 | **0** | 0 | 1 |
| 候选 `e87e69d` | 582 | 581 | **0** | 0 | 1 |

- **失败集差异 = 0**（两侧 `^not ok` 均为空；基线 `{}` → 候选 `{}`）
- 测试名集合逐行 `diff` 一致（582/582，无新增/缺失用例；修复分支仅改既有 `tests/oa_pyodide_toolface_20261203.test.ts` +6 行，未加新文件）
- 代码改动面：`src/execution/pyodide-worker.ts`（+68/-17）、`tests/oa_pyodide_toolface_20261203.test.ts`（+6）；`public/`、`worker/` 零改动

## 块③  合入推送 main — PASS

- 推送前漂移守卫：远端 main 复读 `e47c6e3`（NO_DRIFT）；`merge-base --is-ancestor` → 仅快进
- `git push origin b690a4b:refs/heads/main` rc=0：`e47c6e3..b690a4b`（**非强推**）
- ls-remote 回读：`refs/heads/main = b690a4bd8f3839ec4822967a38727950fba9ac77`（= 合入分支头，未漂移）
- main 新增 3 提交：`0e870b0`（merge，parents `323a04f` + `49253cf`）、`323a04f`、`b690a4b`（本报告）

## 块④  合入后同数复跑 + Pyodide 定向冒烟 — PASS

- 全量套件复跑（新 main 工作树 `b690a4b` 独立检出）：**tests 582 / pass 581 / fail 0 / cancelled 0 / skipped 1**，`^not ok` 计数 **0**，用例名集合与基线逐行 `diff` 一致
- Pyodide 定向（`oa_pyodide_toolface_20261203` + `oa_pyodide_lockin_57a`）：**18/18 PASS**
- 四项能力映射（node 层，候选面）：首轮执行 `P1`；异常恢复 `P6`/`P9`；硬超时 `P5`（timedOut=true/exitCode=null/ETIMEOUT+下次重建）——全部 PASS
- 合入树构建：`vite build` rc=0 → `assets/wave3-app-uJkBSp-g.js`（与 3140 被验 bundle **同名=同内容哈希**），`IDBFS` 命中 2 次
- 候选面等价：合入树 `src/execution/pyodide-worker.ts` blob `6ed3e69` 与修复分支 `49253cf` **字节一致**；核心判据（reload 后文件 IO）的浏览器证据按字节一致继承 3140
- 边界说明：本 lane 未装 `agent-browser`，**未重跑浏览器四项**（避免浏览器下载扩面）；浏览器侧证据引自 3140 @ `35e08a1`
- 面守恒：`public/`、`worker/` 对 `e47c6e3` 零 diff；合入总面 15 A / 2 M（全部 reports + worker 修复 + 既有测试 +6 行）

## 块⑤  终稿：合入树恒等 / 套件数字 / 回滚点

- 落点：**remote（pi-remote executor）**，工作区 `/work/one-agent-3199` + 两个 `git worktree`（基线 `e47c6e3`、复跑 `b690a4b`）；未使用 local 后端
- 合入树恒等：
  - 纯候选树（`merge-tree` 重跑）= `43c1b5b8` ↔ 3185 预演登记 **一致**
  - 推送树 `e87e69d` ↔ `43c1b5b8` 差 1 文件 19 行 = 本报告（当轮 19 行），代码面恒等
  - 合入树 `pyodide-worker.ts` blob `6ed3e69` ↔ 修复分支 `49253cf` **字节一致**
- 套件数字（统一 runner，三层同数）：基线 `582/581/0/1` → 候选 `582/581/0/1` → 合入后 `582/581/0/1`；失败集 `{}`↔`{}`，**新增 FAIL=0**
- 回滚点（双形态，实测）：
  1. 代码回滚：`git revert -m 1 0e870b0` → 结果树对 `e47c6e3` 仅差本报告文件，**代码面恒等**（`git diff --name-only` 排除 reports 后为空）
  2. 硬回滚：`e47c6e3`（合入前 main 头），如需整树回退则 force-push 至该提交（本刀未使用）
- 未部署：部署车 3207/3193 面衔接，部署门裁决后另派；本报告不触发任何部署动作
- marker 见末行

## 块⑥  并发漂移处理（非本 lane 引入）

- 块⑤ 推送前漂移守卫触发：远端 main 在我块③推送后由 `b690a4b` 前进到 `30aaf09`（**并发写者：MCP 配置面 lane**，+3 提交）
- 性质判定：`b690a4b` 仍是新 main 的祖先 → **本刀合入未被覆盖**；对方提交面 = `.github/workflows/deploy.yml`/`.gitignore`/`wrangler.toml`/`scripts/mcp-servers.json`/`scripts/seed-mcp-kv.sh`/`scripts/verify_mcp_online.py`/`tests/mcp_kv_wiring_20261205.test.ts` + 报告；与 Pyodide 面 **零重叠**（`git diff b690a4b 30aaf09 -- src/execution/pyodide-worker.ts tests/oa_pyodide_*.ts public/` 为空）
- 处置：**不强推**；本报告提交 rebase 到 `30aaf09` 之上快进推送
- 新 main 全量复跑：**tests 587 / pass 586 / fail 0 / cancelled 0 / skipped 1**（587 = 582 本刀 + 5 例 MCP lane 新测试），失败集 `{}`，`^not ok` = 0
- 结论：漂移未引入任何失败；本刀代码面与套件结论不受影响

## 最终状态

- main 终头（本次推送后，见 ls-remote 回读）：含 merge `0e870b0`（parents `323a04f`+`49253cf`）与本报告
- 合入分支 `merge/oa-pyodide-20261205` 与本报告同源
- 不部署；部署车 3207/3193 面在部署门裁决后另派，接手点 = 上述 main 终头

OA-PYODIDE-MERGE-DONE
