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

---

## 根因检查点（首推块，组件 1/3）

**结论一句话**：根因属 **路径映射错误**——Worker 只在字面量 `"/tmp"` 挂载 IDBFS；Pyodide 的 HOME 与默认 CWD 是 `/home/pyodide`（MEMFS），因此 3257 的 `open(...,'w')`/`~/f`/`/home/pyodide/f` 全部落在内存盘，刷新即 `FileNotFoundError: [Errno 44]`。与 **syncfs 时序**、**挂载竞态**、**复验环境差异** 三项均无关（逐一证伪见下）。

### 复现证据（真实生产 bundle，headless Chromium 驱动 `window.__piPyodideWorkerFactory`）

生产现役 `wave3-app-uJkBSp-g.js`，写入阶段三路径均 `WROTE` exit 0（HOME=`/home/pyodide` CWD=`/home/pyodide`），刷新后读回：

| 路径 | 刷新后读回 |
|---|---|
| `/tmp/oa-probe.txt` | `READ PROBE_MARK_42` ✅ |
| `/home/pyodide/oa-probe.txt` | `FileNotFoundError: [Errno 44]` ❌ |
| `~/oa-home-probe.txt` | `FileNotFoundError` ❌ |

→ 仅 `/tmp` 存活，`HOME/CWD` 全丢：与 3257 核心判据 FAIL 完全一致。

### 根因证伪（四项逐一）

- **(a) syncfs 未在写入后触发** — 证伪。同一 bundle 下 `/tmp/oa-probe.txt` 刷新后仍可读，说明 boot `syncfs(true)` + 每次 exec `syncfs(false)` 正常；若未触发，`/tmp` 也会丢。
- **(b) 挂载竞态** — 证伪。挂载在 boot 阶段 `await syncFilesystem(true)` 之前完成，且 `/tmp` 每次刷新稳定存活（非偶发）。
- **(c) 路径映射错误** — **确认**。`grep` 实证 worker 内只有 `fs.mount(idbfs, {}, "/tmp")` 一处；`/home/pyodide` 无挂载 → MEMFS。真实浏览器中把 IDBFS 同时挂到 `/tmp` 与 `/home/pyodide` 后，两路径刷新读回均 `READ *_MARK_7`（`IDBFS.DBS` 空、mounts 以挂载点为键）。
- **(d) 复验环境差异** — 证伪。3140 仅测 `/tmp/oa-refresh.txt`（唯一被挂载路径），故四项 PASS；3257 测 `/home/pyodide`，故 FAIL。同一环境、同一 bundle，差异仅在测量路径。

### 修复面（已推提交）

- `src/execution/pyodide-worker.ts`：新增函数内联 `const PERSISTED_MOUNTS = ["/tmp", "/home/pyodide"]`（内联因 `pyodideWorkerMain` 经 `toString()` 序列化进 Blob Worker，无模块作用域）；单 `/tmp` 挂载改为对 `PERSISTED_MOUNTS` 循环 `mkdir`+`mount`，随后 `await syncFilesystem(true)`。每处挂载为独立 IDBFS 根，均跨刷新存活。
- `tests/oa_pyodide_toolface_20261203.test.ts`：伪 FS 记录 `mounts/syncs`；新增 `P4b` 断言两挂载点排序 = `["/home/pyodide","/tmp"]`、boot `syncs.at(-1)===true`、exec 后 `syncs.at(-1)===false`。定向 14/14 PASS；反向（仅 `/tmp`）P4b FAIL → 真守回归。

**已推提交面**：`b625c95`（段0 骨架）→ `172a010`（修复+定向测试），均在 `fix/oa-pyodide-refresh-20261205`，未写 main。

（组件 2/3：全量套件对账；组件 3/3：终稿 + 合入预演）
