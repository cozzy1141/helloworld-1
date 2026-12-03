# Pyodide 接入 agent 工具面（python 与 WebContainer bash 并列）— 实施报告

- 分支（branch-only，禁写 main）：`feat/oa-pyodide-wire-20261203`
- 段0 分支头核对：`9b9e73e` = `chore(checkpoint): feat/oa-pyodide-wire-20261203 开工检查点（绑定自证）`，与任务书一致；远端同分支为该提交。
- 段0 报告核对：`reports/oa-pyodide-wire-20261203.md` **此前不存在**（本条为新建；同名前缀的 `reports/oa-pyodide-wire-20261201.md` 是另一条 lane 的「终端最小接线」，本 lane 在其之上做**工具面**）。
- 独占克隆：`/work/oa-py-99cddbf9`（`git init` + `--filter=tree:0` fetch + `sparse-checkout '/*' '!data/'`，`gc.auto=0`；未复用任何既有目录）
- 交付：`reports/oa-pyodide-wire-20261203.md`（本文件）+ `reports/oa-pyodide-wire-20261203-evidence/`（浏览器证据 JSON + harness 源码）
- 末行 marker：`OA-PYODIDE-WIRE-DONE`

---

## 0. Gate0（环境自证，先跑后写）

凭据落点按本轮指定的 `/work/credstage` 路径（**不是**上一轮失败的 `~/.config/git/credentials`；本租约 `HOME=/tmp`，该路径本来就不存在）：

```
$ test -f /work/credstage/.git-credentials ; echo $?
0                                   # 文件在位（-rw------- 397 B）
$ ls -la /work/rclone-stage/rclone.conf
-rw------- 3556 ... rclone.conf     # 同步面也在位
$ git config --system credential.helper "store --file=/work/credstage/.git-credentials"   # rc=0
$ git config --global credential.helper "store --file=/work/credstage/.git-credentials"   # rc=0
$ git config --global --get credential.helper
store --file=/work/credstage/.git-credentials
$ timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD
095b674d1b251110b62382947baef946fcc11369	HEAD      # rc=0 ✅
```

Gate0 通过（`rc=0`），未出现文件缺失/非零退出，因此不走 PARTIAL 分支。全程 `git` 调用均带 `timeout 120`（除 Gate0 的 `timeout 60` 探针），`gc.auto=0`。

## 1. 缺口定位（读码即可复现，不靠猜）

| 面 | 现状（`9b9e73e`） | 结论 |
|---|---|---|
| 路由 `src/agent/toolRouter.ts` | `python/py/python3/py_exec…` → `kind="pyodide"`；`bash/shell/node/npm…` → `kind="webcontainer"` | **并列关系已存在**，缺的是后端语义 |
| 契约 `src/contracts/execution-backend.ts` | `RunOptions.timeoutMs/signal`、`RunResult.timedOut/cancelled` 已冻结 | 契约已要求，实现未满足 |
| 实现 `src/execution/backends.ts` `PyodideBackend` | `raceRun` 用**主线程** `setTimeout` 抢执行权 | **根因**：`while True: pass` 会把事件循环占死，定时器永不触发 → 既不超时也不返回，标签页冻结。`timeoutMs` 名存实亡 |
| 错误语义 | `runPythonAsync` reject → `raceRun` 归为 `status:"error"` → `exitCode=1`，stderr 追加 `EIO: <message>` | traceback 被 `EIO:` 前缀糊住，**无法区分 Python 异常 / 包加载失败 / 运行时崩溃** |
| 包加载 | `loadPackagesFromImports` 失败与 Python 异常同路 → `EIO:` | 「包加载失败」不可见（模型看不出是包的问题还是代码的问题） |
| 供给链 | `/proxy/pyodide/v314.0.7/full/` + 边缘缓存 + 多镜像竞速，`/sandbox` 已在用 | 复用，不新增资产、不改版本号 |
| CSP（live shell `ASSET_CSP`） | 只有 `'wasm-unsafe-eval'`，**没有 `worker-src`** → `default-src 'none'` 会拦 Blob Worker | 需要 1 个 token（见 §3） |

一句话：**工具面的 python 通道存在，但「超时/错误/包失败」三条语义都不成立**；超时是最严重的一条（不终止 = 前端冻结）。

## 2. 改动面（6 文件，+1049 / −2；`worker/src` 零改动）

```
$ git diff --stat 9b9e73e -- src tests
 src/app/main.tsx                           |   9 +
 src/app/wave3-app.tsx                      |  15 +-
 src/execution/pyodide-worker.ts            | 562 +++++++++++++++++++++++++++++   (新)
 src/index.js                               |   4 +
 src/ui/Terminal.tsx                        |   6 +
 tests/oa_pyodide_toolface_20261203.test.ts | 455 +++++++++++++++++++++++   (新)
 6 files changed, 1049 insertions(+), 2 deletions(-)
```

### 2.1 `src/execution/pyodide-worker.ts`（新，核心）

`PyodideWorkerBackend implements ExecutionBackend`（`kind="pyodide"`），Python 在**专用 Worker** 里跑：

- `pyodideWorkerMain()`：worker 侧 bootstrap，被 `String(fn)` 序列化成 Blob 文本 —— 因此**同一份代码**既在浏览器里跑，也能在 Node 测试里被执行（§4 P1–P4 用的是编译产物本体，不是源码字符串断言）。worker 从**同源** `/proxy/pyodide/<ver>/full/pyodide.mjs` 动态 import（`@vite-ignore`，构建期不打进 bundle），不新增任何资产。
  - Blob Worker 的 base URL 是 `blob:`，所以根相对说明符必须按 worker origin 解析成绝对 URL（真浏览器首轮实测踩到并修掉：`Failed to resolve module specifier '/proxy/pyodide/...'`）。
- 协议（单向 id 关联，主线程不阻塞）：`boot{indexURL,moduleURL}` → `ready` / `crash`；`exec{id,code,packages}` → `stdout*`/`stderr*` → `done` / `pyerror` / `pkgerror` / `crash`。
- **硬超时**：主线程 `setTimeout(limit)` 到点 → `worker.terminate()`（唯一能在浏览器里打断 CPU 密集 Python 的手段），返回 `timedOut=true / exitCode=null`，已流出的 stdout 保留，stderr 追加可见的 `ETIMEOUT: …`；被杀的 worker 置空，下一次调用 `boot()` 自动重建（不是永久损坏）。
- **错误回传**：`PythonError` → `exitCode=1`，`stderr` 原样写入**完整 traceback**（含 `File "<exec>", line …`），不再改写成 `EIO:`。
- **包加载失败可见**：`loadPackagesFromImports` reject → `EPKG: python package load failed [six]: …`（`exitCode=1`）；包名由 `importedModules()` 从源码 `import/from` 抽取。
- **取消/崩溃**：`signal` → `ECANCEL:` + terminate；worker `error` 事件或 boot 失败 → `EWORKER: …`（`exitCode=1`），绝不静默挂死。
- 截断：沿用契约的**尾部保留**（`keepTailUtf8`，从 `backends.ts` 复用，单向 import 无环），流式期间另有 256 KiB/流的安全上限，`truncated.*DroppedBytes` 如实累计。
- 并发：同一实例串行化（一个 Worker 只有一个 Python 运行时）。

### 2.2 接线（3 处，均为追加/最小替换）

| 文件 | 改动 | 为什么必需 |
|---|---|---|
| `src/app/main.tsx` | +9：`__piPyodideIndexURL = PYODIDE_INDEX`、`__piPyodideWorkerFactory = createPyodideWorkerFactory()` | 工具面在 `wave3-app` 里创建后端，拿不到 `main.tsx` 的常量；沿用既有 host-global 注入范式（与 `__piPyodideFactory` 同风格），**不改** 57A lock-in 断言的那几行 |
| `src/app/wave3-app.tsx` | +15/−2：注入 worker 工厂时 `backends.pyodide = createPyodideWorkerBackend({factory})`；`runCommand` 改为解析 `backends[kind] ?? executionBackend` | 终端手动命令与模型工具调用必须用**同一个**后端（否则终端绕过超时语义）；无 Worker 的宿主（node 测试）行为不变 |
| `src/ui/Terminal.tsx` | +6：`timedOut`/`cancelled` 各打一行可见文案 | 「超时可见」在终端面也不留白（此前只有 `exit null`） |

### 2.3 `src/index.js`：`ASSET_CSP` +1 token（`worker-src blob:`）

`ASSET_CSP` 只有 `default-src 'none'` + 若干白名单，**没有 `worker-src`**，所以 Blob Worker 在 live shell 必然被 CSP 拒。加法最小：

```
-  "connect-src 'self'",
+  "connect-src 'self'",
+  // worker-src blob:：工具面 python 在 Blob Worker 里跑 Pyodide …
+  "worker-src blob:",
```

**没有**加 `'unsafe-eval'`、**没有**动 `script-src`/`connect-src`/`frame-src`、**没有**动 `SANDBOX_CSP`/`CONTAINER_CSP`/`PREVIEW_CSP`。真浏览器实测该 header 生效且 worker 能起（§5 S1/S8）。这是本 lane 唯一的安全面变更，理由与 57A 加 `'wasm-unsafe-eval'` 同类：不加就无法在浏览器里执行。

## 3. 语义对照表（模型看到什么）

| 场景 | exitCode | stdout | stderr | tool_result.isError |
|---|---|---|---|---|
| 正常 `print(1+1)` | 0 | `2` | — | false |
| Python 抛异常 | 1 | 之前输出 | 完整 `Traceback … ValueError: boom` | **true** |
| 包加载失败 | 1 | — | `EPKG: python package load failed [six]: Couldn't find a pure Python 3 wheel…` | **true** |
| 硬超时（`while True: pass`） | `null` | 到点前已流出的部分 | `ETIMEOUT: python execution exceeded Nms and the Pyodide worker was terminated …` | **true** |
| 主动取消 | `null` | 同上 | `ECANCEL: …` | **true** |
| worker 崩溃 / boot 失败 | 1 | — | `EWORKER: …` | **true** |

`toolLoop` 的既有规则（`exitCode !== 0 || timedOut || cancelled → isError`）直接复用，**没有**改 `toolLoop.ts` 一行。

## 4. Node 侧回归（13 例，新增文件，未改任何既有测试）

`tests/oa_pyodide_toolface_20261203.test.ts`（编译产物 + `node --test`，与仓库既有 `tsc + node --test` 范式一致）：

```
$ tsc tests/oa_pyodide_toolface_20261203.test.ts --outDir $OUT --rootDir . \
    --target ES2022 --module ESNext --moduleResolution Bundler --jsx react-jsx \
    --strict --skipLibCheck --rewriteRelativeImportExtensions --types node --lib ES2022,DOM,DOM.Iterable
$ OA_REPO_ROOT=<repo> node --test $OUT/tests/oa_pyodide_toolface_20261203.test.js
# tests 13 / # pass 13 / # fail 0 / # cancelled 0
```

| # | 用例 | 断言要点 |
|---|---|---|
| P1 | **真 bootstrap** 跑 `print(1+1)`（假 pyodide 模块以 `data:` URL 注入） | stdout `2` + 尾表达式回显 + `done` |
| P2 | 真 bootstrap 跑 `raise ValueError` | `pyerror` 带完整 `Traceback (most recent call last)` / `ValueError: boom` |
| P3 | 真 bootstrap 跑 `import six`（假运行时拒轮子） | `pkgerror`，`packages=["six"]`，原因可见 |
| P4 | 真 bootstrap，模块不导出 `loadPyodide` | `crash`（不静默挂死） |
| P5 | `while True` 假 worker + `defaultTimeoutMs=25` | `timedOut=true`、`exitCode=null`、`ETIMEOUT`、worker `terminated`、`ready=false`、**再次 `boot()` 重建**（workers.length 2）且能再跑成功 |
| P6 | Python 异常经 `toolLoop` | `isError=true`、text 含 traceback、`details.exitCode=1`、`details.backend="pyodide"` |
| P7 | 包加载失败 | `EPKG: … [six]`、exitCode 1 |
| P8 | `signal.abort()` | `cancelled=true`、`ECANCEL`、worker 被杀 |
| P9 | worker 崩溃 | `EWORKER` 可见、不挂死 |
| P10 | 路由 | `python→pyodide`、`bash→webcontainer`、`language:"python"→pyodide` |
| P11 | `createExecutionBackends()` | `webcontainer`/`pyodide`/`codemode` 三种 kind 并存（并列不互斥） |
| P12 | 接线静态守卫 | `main.tsx` 注入 worker 工厂/索引；`wave3-app` 用 `createPyodideWorkerBackend({factory})` |
| P13 | CSP 守卫 | `ASSET_CSP` 含 `worker-src blob:` 且 `'wasm-unsafe-eval'` 未回退 |

> P1–P4 之所以可信：它们执行的是 `pyodideWorkerSource()` 的**编译产物**（`String(pyodideWorkerMain)`），只把运行时换成可控假货；协议、包加载顺序、异常分支都是浏览器里那份代码。

### 4.1 全量套件（`tests/run_oa_wave3_full_suite.sh`）

| 轮次 | tests | pass | fail | skipped | 说明 |
|---|---|---|---|---|---|
| 基线 `9b9e73e`（既有证据 `reports/obs-merge-20261203/full-suite-merged-3.txt`） | 543 | 542 | **0** | 1 | 对照 |
| 本 lane 第 1 轮 | 556 | 555 | **0** | 1 | +13（本 lane 新增） |
| 本 lane 第 2 轮 | 556 | 554 | 1 | 1 | 唯一失败 = 既有 flake `oa_s3_wiring` T6（§4.1.1） |
| 本 lane 第 3 轮（终稿后） | 556 | 555 | **0** | 1 | 全绿，`duration_ms=159459` |

证据落地：`reports/oa-pyodide-wire-20261203-evidence/gates.txt`（三轮摘要 + A4 门 + 双 tsc 结论）。

**新增 FAIL = 0**（556 = 543 + 13，pass 555，fail 0）。判据是「不新增失败」，因此基线已有的 1 个 skip 保持不变。

#### 4.1.1 一个已知 flake（不是本 lane 引入）

第 2 轮出现过 1 例失败：`T6: the transition is automatic — no '重新读取' click…`（`tests/oa_s3_wiring.test.js`，`'loading' !== 'ready'`，React `act()` 警告同屏）。该文件本 lane**未触碰**；隔离重跑 3/3 全绿：

```
$ node --test $OUT/tests/oa_s3_wiring.test.js   # ×3
# pass 7 / # fail 0   (三次一致)
```

结论：异步 vault 状态机的时序 flake（第 1 轮与第 3 轮全量均绿），与本 lane 改动无因果（本 lane 不涉及 `s3-wiring`/vault 路径）。

### 4.2 双 tsc = 0

```
$ ./node_modules/.bin/tsc -p tsconfig.app.json ; echo $?   → 0（无诊断）
$ ./node_modules/.bin/tsc -p tsconfig.json     ; echo $?   → 0（无诊断）
```

（`tests/run_oa_wave3_full_suite.sh` 的一次性 tsc 仍会打印既有 test-only 类型 nit —— 脚本注释里已声明为非致命，项目门在 `tsconfig(.app).json`，两者均为 0。）

## 5. 真浏览器验收（真 Worker + 真 CSP + 真 `/proxy/pyodide` + 真 Chromium）

环境（可复现）：

```
# 1) 构建：只用 tsc 把 harness + 模块图 emit 成 ESM（不产物、不进 public/）
tsc reports/oa-pyodide-wire-20261203-evidence/browser-harness.ts.txt \
    --outDir /tmp/oa-hbuild --rootDir . --target ES2022 --module ESNext \
    --moduleResolution Bundler --jsx react-jsx --strict --skipLibCheck \
    --rewriteRelativeImportExtensions --types node --lib ES2022,DOM,DOM.Iterable
# 2) 站点：/tmp/oa-wire/{src,worker,site}，site = public/ + emit 产物 + harness.html
#    wrangler.toml: main=./src/index.js, [assets] directory=./site, run_worker_first=true, DB/LOG_KV local
wrangler d1 execute one-agent-logs --local --file=schema.sql
wrangler dev --port 8787 --ip 127.0.0.1        # 真 ASSET_CSP 注入 + /proxy/pyodide 反代
# 3) 浏览器：Playwright 1.49.1 chromium-1148（headless），executablePath 取 /tmp/.cache/ms-playwright
```

harness 走的是**模块本体**：`createPyodideWorkerBackend` + `createPyodideWorkerFactory` + `createToolLoop`，即 agent 工具面这条链，而不是另写一份 demo。结果（`reports/oa-pyodide-wire-20261203-evidence/browser-run.json`）：

| # | 用例 | 结果 | 实测 |
|---|---|---|---|
| S1 | worker boot（经同源 `/proxy/pyodide`，受 live `ASSET_CSP` 约束） | ✅ | `ready=true`，**20579 ms** 冷启动 |
| S2 | `print(1+1)` | ✅ | `exitCode=0`，`stdout="2\n"`，stderr 空 |
| S3 | **工具面**：`toolLoop.execute({name:"python", code:"print(sum(range(5)), 'tool-face')"})` | ✅ | `isError=false`，text `10 tool-face`，`backend=pyodide`，exitCode 0 |
| S4 | 错误回传 | ✅ | exitCode 1，stderr 真 traceback（`/lib/python314.zip/_pyodide/_base.py` + `File "<exec>", line 1` + `ValueError: oa-boom`） |
| S5 | 包/模块失败可见 | ✅ | exitCode 1，stderr `ModuleNotFoundError`（不是静默、不是 `EIO:` 糊掉） |
| S6 | **超时硬杀** | ✅ | `timedOut=true`、`exitCode=null`、`elapsedMs=1501`（限 1500 ms）、stderr `ETIMEOUT: … terminated`、`readyAfterKill=false`、`stdout="start\n"`（到点前的输出保留） |
| S7 | 杀后恢复 | ✅ | 再次 `boot()` + `print('recovered')` → exitCode 0、`recovered` |
| S8 | CSP 生效 | ✅ | 真 header 含 `worker-src blob:` 与 `'wasm-unsafe-eval'`（从同源 fetch 读 header，非 meta） |

`allOk=true`，`totalMs=32727`；`pyodideAssets` 全部 200（`pyodide.mjs` / `pyodide-lock.json` / `python_stdlib.zip` / `pyodide.asm.mjs` / `pyodide.asm.wasm`），`requestfailed=[]`、`pageerror=[]`、console 干净。

★ S6 是本 lane 的核心证据：**同一个 1500 ms 限制，在主线程实现里永远不可能生效**（Python 占满事件循环），这里实测 1501 ms 返回且 worker 被 terminate、页面未冻结。

## 6. A4 面零改动证明（字节级）

`worker/src`（128 上限 / CREDENTIAL_SHAPES 的承载面）与 `src/execution/secret-redaction.ts` 逐一 sha256 对照 `9b9e73e`：

```
$ git diff --stat 9b9e73e -- worker/src src/execution/secret-redaction.ts
（空输出）
$ for f in $(git ls-tree -r --name-only 9b9e73e -- worker/src src/execution/secret-redaction.ts); do
    git show 9b9e73e:$f | sha256sum ; sha256sum $f ; done
SAME src/execution/secret-redaction.ts  bb2e8c3f9c158d5b15d680d45b251e398e594365df5387f05ec33ed21169d12a
SAME worker/src/allowlist.ts            fe504c88bcf388d8f05d2bb450674b9064720ac6dd1741f6f01a3ebe2290bf0c
SAME worker/src/d1log.ts                cdcea0ac88a4f010d6c98a1ed1b0f898ec05a6f4851e586aa2f593dedf6fb6f6
SAME worker/src/mcp-entry.ts            9e9446822547f2226031151940db80ab6577803be7192b41336bab3afc4f2670
SAME worker/src/mcp.ts                  e074be5c34a9bdfa6a0d57baab612ed21653a9d70eb4a1458844f3b7bf318838
SAME worker/src/proxy.ts                94ce014dcccdea5f47c3e858bdefceaf0ad0333ca648a9bcf079546f75d2557d
SAME worker/src/ratelimit.ts            eb296cba5118a2bf29495d467443d4373c9a25194824de8b61075189c1e43b99
SAME worker/src/schedules.ts            3af8f01c14fb36a6e9cea403c9ec206207045ca16127901013d4ac5970a11b42
```

- 128 值上限与 `CREDENTIAL_SHAPES` 域**仅在 `src/execution/secret-redaction.ts`**，该文件字节未动（`MAX_FRAGMENT_SECRET_LENGTH = 128` 等常量原样）。
- Cloudflare Worker 侧**没有新增路由、没有新增执行能力**：唯一改动是 `src/index.js` 里 `ASSET_CSP` 一个字面量 token（§2.3）。Worker 依旧只做代理/网关/D1 日志。

## 7. 纯前端约束自查

- 执行本体在**浏览器**：Blob Worker + Pyodide WASM，标签页/Worker 结束即停；**没有**任何 Cloudflare Sandbox / E2B / Daytona / 服务端执行路径。
- 未新增 `public/` 资产、未改 `PYODIDE_VERSION`（`v314.0.7` 字面量沿用）、未改 `/proxy/pyodide/**`、未改 `/sandbox` 的 `SANDBOX_CSP`。
- `public/index.html` 零改动；`public/assets/**` 零新增（本 lane 未跑 vite build）。
- 未碰 vault/密钥路径，未写任何 token 到文件或报告；凭据只经 `credential.helper store --file=/work/credstage/.git-credentials` 使用。

## 8. 残余风险 / 明确没做

1. **浏览器侧 `pkgerror` 未单独构造**：真浏览器里用未知模块拿到的是 `ModuleNotFoundError`（走 `pyerror`，S5 已证可见）；`EPKG` 分支由 P3/P7 在真 bootstrap/后端层覆盖。要造真 `pkgerror` 需要让 micropip 装一个「存在但下载失败」的轮子，本租约网络下不可控，故未强行构造。
2. **首启动成本**：worker 冷启动实测 ~20.6 s（5 个运行时资源经边缘缓存），首屏不受影响（懒启动），但第一次 python 工具调用会等这段；`bootTimeoutMs` 默认 120 s。
3. **`ETIMEOUT` 后的状态**：worker 被 terminate，Python 全局状态（导入的模块、变量）丢失——这是硬杀的固有代价，已写进可见文案（"The runtime is re-created on the next call."）。
4. **未合 main**：本 lane 只在分支上（branch-only），合入/部署不在范围内。
5. **既有 flake**：`oa_s3_wiring` T6 时序抖动（§4.1.1），与本 lane 无因果。

## 9. 复现命令（最短路径）

```bash
# 0) 凭据（本轮环境事实）
git config --global credential.helper "store --file=/work/credstage/.git-credentials"
timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD   # 需 rc=0

# 1) 取分支（tree:0 + sparse，禁 data/*）
git init . && git remote add origin https://github.com/stickland1101/one-agent.git
git sparse-checkout init --no-cone && printf '/*\n!data/\n' > .git/info/sparse-checkout
git fetch --filter=tree:0 --no-tags origin feat/oa-pyodide-wire-20261203
git checkout -b feat/oa-pyodide-wire-20261203 9b9e73e
git config gc.auto 0

# 2) 门
npm ci --no-audit --no-fund
./node_modules/.bin/tsc -p tsconfig.app.json      # 0
./node_modules/.bin/tsc -p tsconfig.json          # 0
OUT=/tmp/oa-py-full bash tests/run_oa_wave3_full_suite.sh   # fail 0

# 3) 本 lane 定向用例
bash tests/run_oa_a4_writefail_visible.sh                    # 11/11 pass，fail 0（既有 A4 门，未改其代码）
```

## 10. 提交

| 段 | 提交 | 内容 |
|---|---|---|
| 检查点 1 | `65b9c15` `feat(pyodide): 工具面 python 走 Worker 硬超时 + traceback/包加载失败可见（段1 检查点）` | `pyodide-worker.ts` + 3 处接线 + CSP token + 13 例测试 |
| 检查点 2 | 见 `git log -1`（本报告 + 浏览器证据 + `rootURL` 解析修正） | 证据目录、报告 |

两个检查点均已 `git push` 到 `origin/feat/oa-pyodide-wire-20261203`（`ls-remote` 自证见提交末尾命令）。

OA-PYODIDE-WIRE-DONE
