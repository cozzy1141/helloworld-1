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

---

## 收割终稿（fresh relay + 双侧隔离收割，取代上方段0 的 IN-PROGRESS 状态）

### Relay 路径与 Gate0

- Gate0（首个工具调用）：候选凭据源按序命中第一个存在文件，双落点 `~/.config/git/credentials` 与 `~/.git-credentials` 均 `mode=600 size=397`；`git config credential.helper=store --file=~/.config/git/credentials`；`timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD` rc=0（`b2fa2e01…45b65`）。凭据值从未输出。
- Fresh 取仓：`git clone --filter=tree:0 --no-checkout https://github.com/stickland1101/one-agent.git /work/oa-pyodide-refresh-20261205-01a245ed-77e6-7407-aba0-a96ed26c3db2`（路径含 conv/session id 的唯一目录）后 cone sparse（`src tests reports public scripts skills eslint-rules worker`；另补 `.github` —— 首轮稀疏漏此目录导致 `mcp_kv_wiring` 读 `deploy.yml` ENOENT，已如实中止该轮并补齐后重跑，未用其结果）。未用 `blob:none`、未全量 fetch、未从租约文件推断远端。
- 旧套件终态收割：先查 `/tmp`、`/work` 下 pyodide-refresh 的 done/rc 终态文件，**未找到**，故按规则双侧顺序重跑（未直接推终稿、未复用他 lane 残缺日志）。期间两轮 detached 跑法在共享盒高负载下被外部 SIGTERM/杀进程打断（候选仅到 ok543 且无 TAP 汇总、基线 tsc 被终止，均已隔离存档、不计入对账）；最终有效对账为下方前台顺序跑法，两侧 rc 均为 0。

### 组件 2/3 — 全量套件双侧对账（顺序重跑、OUT 隔离）

同命令、仅 OUT 不同：`OUT=<side-out> bash tests/run_oa_wave3_full_suite.sh`，候选与基线先后顺序执行、构建目录互不共享。

| 侧 | 提交 | OUT | 结果（tests/pass/fail/skip） | rc | 耗时 |
|---|---|---|---|---|---|
| 候选 | `e5826439aead3cb8ae5658b4f2abc59b978def29` | `/work/oa-pyodide-refresh-OUT-cand-…` | **588 / 587 / 0 / 1** | 0 | 713s |
| 基线 | `main` @ `b2fa2e01e58b343c0730ef83511caee46c979b65` | `/work/oa-pyodide-refresh-OUT-base-…` | **590 / 589 / 0 / 1** | 0 | 700s |

- **失败集对账**：候选失败集 `{}`、基线失败集 `{}`，**对称差 `{}` → 新增 FAIL = 0**（逐行抽取 `not ok` 名集合比对）。
- **计数差解释**：候选测试名集合独有 1 个 = 新增的 `P4b`（双挂载断言，本 fix 的回归守卫）；基线独有 3 个 = `C2b/C2c/C2d`（候选 merge-base `8ad22f1` 之后在 main 新增的 MCP client 用例）。588 = 590 − 3 + 1，与基点漂移逐项闭合，不是本 fix 删测试。
- 候选基点说明：候选链 `b625c95 → 172a010（修复+P4b）→ e582643（根因检查点）`，merge-base 为 `8ad22f1`；本 lane 按「续推 @e582643」口径只追加终稿，未在本刀内 rebase 到 `b2fa2e0`（合入预演另行处理）。双侧 0 fail 表明修复面未引入回归、且与 main 新增面在失败集上无交集。
- 类型门：`npm run typecheck:app` rc=0；`tsc -p tsconfig.json` rc=0。
- 证据：`oa-pyodide-refresh-fix-20261205-evidence/full-suite-summary.txt`。

### 组件 3/3 — 前端面真任务（agent-browser，reload 持久化）

- 构建：候选树 `npm run build:wave3` rc=0（106s），入口 `wave3-app-ovCNnHUW.js`（sha256 `f83be650…fbc926`），bundle 内含 `"/tmp"` 与 `"/home/pyodide"` 双挂载字面量；本地临时把 `public/index.html` 入口切到该 bundle 后以 `wrangler dev --local --ip 127.0.0.1 --port 8877` 同源供给（含 `/proxy/pyodide/v314.0.7/full/` 反代）。验证后已还原 `index.html` 并删除未跟踪构建产物，commit 内无 bundle 面。
- 真任务（agent-browser session `oa-pyodide-refresh-01a245ed`，真实 Chromium）：经 `window.__piPyodideWorkerFactory` boot Worker 后执行写入，`HOME=/home/pyodide CWD=/home/pyodide`，向 `/home/pyodide/oa_pyodide_refresh_probe.txt`、相对路径 `oa_rel_probe.txt`、`/tmp/oa_pyodide_refresh_probe.txt` 各写入一行并得 `WROTE`（outcome=done）。随后执行**真实页面 reload**（reload 后全局结果键为空、工厂函数重建），新 Worker 读回：

| 路径 | reload 后读回 | 判据 |
|---|---|---|
| `/home/pyodide/oa_pyodide_refresh_probe.txt` | `AFTER_RELOAD_42` | ✅ |
| `oa_rel_probe.txt`（CWD=/home/pyodide） | `AFTER_RELOAD_REL_42` | ✅ |
| `/tmp/oa_pyodide_refresh_probe.txt` | `AFTER_RELOAD_TMP_42` | ✅ |

  修复前同法在 `/home/pyodide` 读回 `FileNotFoundError: [Errno 44]`（见上方根因复现）；修复后三路径全部命中 `AFTER_RELOAD` 判据。
- Console 面：`agent-browser console` 与 `errors` 捕获文件均为 **0 字节**（零 console 消息、零页面错误）。
- 证据：`oa-pyodide-refresh-fix-20261205-evidence/browser-result.json` 与 `after-reload.png`。本地 wrangler/agent-browser 会话已关闭。

### 根因 + 修复面（终稿复述）

- **根因**：路径映射错误。Worker boot 只把 `/tmp` 挂到 IDBFS；Pyodide 的 HOME 与默认 CWD（`/home/pyodide`）留在 MEMFS，`open('f','w')`/`~/f` 刷新即丢（syncfs 时序、挂载竞态、环境差异三项已在上方证伪）。
- **修复面**（`172a010`）：`src/execution/pyodide-worker.ts` 内联 `PERSISTED_MOUNTS=["/tmp","/home/pyodide"]` 循环 `mkdir+mount`（函数经 `toString()` 序列化进 Blob Worker，故内联），boot `syncfs(true)`、每次 exec 后 `syncfs(false)` 不变；`tests/oa_pyodide_toolface_20261203.test.ts` 新增 `P4b` 断言双挂载与同步语义。
- **对账结果**：双侧全量失败集对称差 `{}`（新增 FAIL 0）、双 tsc rc=0、真浏览器 reload 三路径 `AFTER_RELOAD_*` 全过、console 零报错。本提交仅追加本终稿与证据，未改代码面、未写 `main`、未 force-push。

OA-PYODIDE-FIX-DONE
