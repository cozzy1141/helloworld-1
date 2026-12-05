# one-agent Pyodide 刷新持久化 FAIL 根因刀 · 实施报告

- 分支：`fix/oa-pyodide-refresh-20261205`
- 显式远端：`https://github.com/stickland1101/one-agent.git`（未从租约推断）
- 基线：`main` @ `8ad22f1`（3257 复验基线 `011bc19`，生产 bundle `wave3-app-uJkBSp-g.js`）
- 状态：**IN-PROGRESS**（段0 骨架）

## 背景（承 3257 / 3140 / 3017）

- 3257（`verify/oa-pyodide-merge-20261205` @ `011bc19`）复验 = `PARTIAL`：核心判据 FAIL——在 `/home/pyodide/oa_pyodide_mergeverify.txt` 写入 `AFTER_RELOAD` 后刷新读回 `FileNotFoundError`。
- 3140（`verify/oa-pyodide-fix-reverify2-20261205` @ `35e08a1`）四项 PASS，但刷新后文件 IO 读写的是 **`/tmp/oa-refresh.txt`**。
- 3017（`fix/oa-pyodide-fs-persist-20261204` @ `49253cf`，已合入 main `0e870b0`）实现：Worker boot 时把 **`/tmp`** 挂到 IDBFS，`syncfs(true)` 恢复后发 ready；每次执行结束（含异常/包失败）`syncfs(false)` 持久化。

**初步线索**：3140 验证的 `/tmp` 是唯一被挂载的路径；3257 验证的 `/home/pyodide`（Pyodide 默认 HOME/cwd）未挂载 → MEMFS → 刷新即丢。根因候选 = **路径映射错误（仅 `/tmp` 持久化）**，待复现证伪其余三项。

## 段0 — 检查点（本段）

- [x] Gate0 凭据：`~/.config/git/credentials`（0600），`git ls-remote` rc=0。
- [x] 检查点分支 `fix/oa-pyodide-refresh-20261205` 自 `main@8ad22f1` 创建。
- [x] 报告骨架。

（后续段落逐步填充：复现 → 根因证伪 → 最小修复 → 定向测试 → 全量对账 → 推送。）

OA-PYODIDE-REFRESH-FIX-IN-PROGRESS
