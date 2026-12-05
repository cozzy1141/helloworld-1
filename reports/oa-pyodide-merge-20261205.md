# one-agent Pyodide 修复合入刀 · 段0 门段检查点（串行 main 写者）

- 执行后端：remote（pi-remote）；独占工作区 `/work/one-agent-3199`（tree:0 + sparse，cone=`reports`）
- 远端（显式 URL，未从租约推断）：`https://github.com/stickland1101/one-agent.git`
- Gate0：凭据 `~/.config/git/credentials`（0600，仅查存在性/权限，未读内容）；`ls-remote HEAD` rc=0 → `e47c6e3`
- 合入分支：`merge/oa-pyodide-20261205`（`ls-remote --heads` 核对：事先不存在，本次新建，基于 `main@e47c6e3`）

## 门判据（引用 verify branch 报告）

- 判据来源：`verify/oa-pyodide-fix-reverify2-20261205` @ `154078e` → `reports/oa-pyodide-fix-reverify2-20261205.md`
- 门规则：报告**末行**为 `OA-PYODIDE-REVERIFY2-DONE` 且四项逐项 PASS（含核心判据「真实 reload 后同文件读回」）才算 verdict PASS
- 四项实测状态（报告正文）：(1) 首次写→读回 PASS；(2) reload 后读回（核心判据）PASS；(3) 错误恢复 PASS；(4) 硬超时 PASS
- **当前 verdict = 未终稿 / 门未开**：报告首行标题仍为「报告骨架」，状态行 `进行中（骨架先行 push）`，待办中「终稿 marker」未勾选，末行实测为 `OA-PYODIDE-REVERIFY2-IN-PROGRESS`
- 结论：四项虽逐项 PASS，但缺末行 `-DONE` 终稿 marker → 按门规则不构成 PASS，**不执行合入**

## 合入前置清单（供 verdict PASS 后衔接）

1. 3185 预演：@ `742fde9`，候选树 `43c1b5b8` 对 `main@e47c6e3`，merge-tree rc=0（本次未复跑，仅登记）
2. 证据链：修复 `fix/oa-pyodide-fs-persist-20261204` @ `49253cf`（与本刀证据一致）
3. 回滚恒等：合入前记录 main 头，回滚须可回到 `e47c6e3` 且工作树恒等
4. 串行序：本刀唯一 main 写者（接 MCP 合入之后）；合入前后各一次「全量套件 vs 基线」对账，失败集差异须为零，新增失败即停
5. 待澄清项：复验报告「被验基线」写的是 `main@b81e67f`，而当前 main 已是 `e47c6e3`（main 已前进）。终稿应锚定 `e47c6e3`，否则合入时须重跑候选树对账

## 本段状态

- 已做：Gate0、复验判据读取、main 头核对（`e47c6e3`，无漂移）、合入分支新建与检查点推送
- 未做（守门）：未推送 main、未部署、未复跑套件
- 部署衔接：本刀不部署；部署车另走（报告另立），合入落地后由部署车按新 main 头接手

OA-PYODIDE-MERGE-PARTIAL
