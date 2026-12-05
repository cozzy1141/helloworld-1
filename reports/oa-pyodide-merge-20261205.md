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
