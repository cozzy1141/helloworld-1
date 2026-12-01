# Pyodide 最小接线（live shell 接入已有供给链）— 实施报告

- 分支：`oa-pyodide-wire-20261201`，基线 `main @ 1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`
- 范围：**只做沙箱接线**。不合 main、不部署、不改线上入口引用、不改任何默认值、不删入口、不碰 vault/密钥路径。
- 验证：真浏览器（agent-browser 0.45.0 / Chrome 158 headless，`--session pyodide-wire`），本地 build + 本地 `wrangler dev` 跑真实 Worker 代码（含 `ASSET_CSP` 注入与 `/proxy/pyodide/**` 反代），**未用 jsdom**。
- 末行 marker：`OA-PYODIDE-WIRE-DONE`

## 0. 结论（三句）

1. **接上了**：live shell（`/` 的 Terminal）走真实 UI 链路 `输入 → 审批通过 → PyodideBackend.boot() → /proxy/pyodide/** → runPythonAsync` 跑出 `print(1+1)` → `2`（exit 0，run 端 `durationMs=33`，冷启动窗口内 5 个 pyodide 资源全 200）；首屏重新加载后重跑 `print(sum(range(5)), 'py-ok')` → `10 py-ok`（exit 0，40ms），两次都在同一路径上成立。
2. **能力层不回归**：`/sandbox` 重跑 1511 的用例——`print(1+1)` → `["2"]`（error=null，6470ms 冷启动）、`micropip.install("six")` → `six 1.17.0`，2 个 `.whl` + 5 个运行时资源全 200；`/sandbox` 的 `SANDBOX_CSP` 未改动。
3. **最小面被实测收敛为「1 个 CSP token + 3 处接线点」**，比 1502/1511 记的「2 处」多 1 处：只做「工厂赋值 + `executionBackend` 传入」时，`runCommandToBuffer` 会因 `backend.ready === false` 提前返回「backend py-1 尚未就绪」，**根本不会调用工厂**（`src/ui/Terminal.tsx` 旧 227-230 行）。这处是代码事实（读码即定），本轮一并补上懒启动。详见 §1 勘误 E2。

## 1. 接线点定位表（main `1d81a8cc` 上的行号；逐点核对 1502/1511）

| # | 位置（基线 `1d81a8cc`） | 现状 | 与 1502/1511 核对 |
|---|---|---|---|
| A | `src/index.js:613-624` `var ASSET_CSP`，其中 `script-src` 在 **615 行** | 只有 `'self'` + 两个内联脚本 hash，**无 `'wasm-unsafe-eval'`**；`connect-src 'self'`（pyodide 走同源反代，够用） | 1502「live `ASSET_CSP` 缺一条 `wasm-unsafe-eval`」= **成立**；1511「1 个 CSP token」= **成立**，本轮 A/B 实测确认它是硬阻塞（§5） |
| B | `src/execution/backends.ts:462-466` `defaultPyodideFactory()` | 读 `globalThis.__piPyodideFactory`，**全仓库无任何赋值点**（`grep` 命中仅 `backends.ts` 自身 + 3 个已构建 bundle 里的同名读取） | 1511「`__piPyodideFactory` 无赋值点」= **成立** |
| C | `src/app/main.tsx:5`（基线）`void mountWave3App(root);` | **不传任何 options** → `Wave3AppOptions.executionBackend` 恒为 `undefined` | 1511「`mountWave3App` 不传 `executionBackend`」= **成立**；`src/app/wave3-app.tsx:197,208` 的消费端本身是完整的（有 `executionBackend` 就建 `runCommand`、就注册进 `backends` 映射） |
| D | `src/app/wave3-app.tsx:519-524` `onTerminal` | `!services.runCommand` → 打印「（未接入执行后端…）」 | 1511 实测到的那条文案 = **成立**，根因就是 C |
| E | `src/ui/Terminal.tsx:220-241` `runCommandToBuffer()`，`if (!backend.ready)` 在 **227-230 行** | **`ready===false` 时直接早退**，不尝试 `boot()`；而 `PyodideBackend` 只在 `boot()` 内部调工厂（`backends.ts:409-425`） | **1502/1511 都漏了这一处**（二者只说「2 处接线点」）→ 见勘误 E2 |
| F | 供给链本体：`src/index.js:112`（`PYODIDE_VERSION="v314.0.7"`）、`245-247`（`/sandbox` 的 `PYODIDE_INDEX`）、`/proxy/pyodide/**` 反代 + 镜像竞速 + 边缘缓存、`src/contracts/execution-backend.ts:80-84`（`boot?()` 是契约里的可选方法） | 完整可用 | 1502「不是绿地，已有供给链」= **成立**；1511「不需要新引入 pyodide」= **成立** |

### 勘误（对 1502/1511 的说法逐项纠偏）

- **E1（口径）**：1511 §5.3 用 `typeof window.loadPyodide` 作为接线完成的判据。`loadPyodide` 从来不是 `window` 全局——它是 `pyodide.mjs` 的具名导出，任何正确接线都不会把 `loadPyodide` 挂到 `window` 上。本轮把判据换成 `typeof window.__piPyodideFactory === "function"` + 真实执行结果，`typeof window.loadPyodide` 在**修复后仍是 `undefined`**（实测，见 §4.1），所以旧判据会产生假阴性。
- **E2（清单）**：1511 §14「一个 CSP token + 两处接线点」= **不完整**。最小接线点是 **1 + 3**：工厂赋值（B）、`executionBackend` 传入（C）、**`runCommandToBuffer` 的懒启动（E）**。理由：`PyodideBackend.run()` 前检定 `if (!this.ready) throw`（`backends.ts:437`），而 `ready` 只在 `boot()` 解析后才为真；`runCommandToBuffer` 在 `ready===false` 时早退，永不触发 `boot()`。即「两处都做完」的版本仍会显示 `backend py-1 尚未就绪`。
- **E3（版本常量）**：`v314.0.7` 在 Worker 里是 `PYODIDE_VERSION`（112 行）之外的**字面量重复**（247 行），本轮接线沿用同一字面量（`src/app/main.tsx:13`），**没有新造常量、没有改版本号**；这个重复是既有状态，不在本轮修。

## 2. 改动面清单（3 文件，+42 / −3）

```
$ git diff --stat
 src/app/main.tsx    | 35 +++++++++++++++++++++++++++++++++--
 src/index.js        |  4 +++-
 src/ui/Terminal.tsx |  6 ++++++
 3 files changed, 42 insertions(+), 3 deletions(-)
```

| 文件 | 行 | 改动 | 为什么是「必需」 |
|---|---|---|---|
| `src/index.js` | 615-617（`ASSET_CSP.script-src`，唯一改动行 617） | `script-src 'self'` → `script-src 'self' 'wasm-unsafe-eval'`（另加 2 行注释） | 唯一硬阻塞：`WebAssembly.instantiateStreaming` 被 CSP 拒（§5 A/B 实测）。**没有**加 `'unsafe-eval'`、**没有**动 `connect-src`/`worker-src`/其他指令 |
| `src/app/main.tsx` | 新增 13-29，改 35-36 | ① `PYODIDE_INDEX="/proxy/pyodide/v314.0.7/full/"`；② `loadPyodideRuntime` 工厂 = 变量 URL 动态 `import(/* @vite-ignore */ ...pyodide.mjs)` 后 `loadPyodide({indexURL})`；③ `globalThis.__piPyodideFactory = loadPyodideRuntime`（接 B）；④ `new PyodideBackend({factory})` 并 `mountWave3App(root, { executionBackend: pyodide })`（接 C） | 复用 `/sandbox` 同一条供给链；`@vite-ignore` 保证构建期不把 pyodide 打进 bundle |
| `src/ui/Terminal.tsx` | 227-232（新增 6 行） | `ready===false && backend.boot` → 先 `await backend.boot()` 再判 ready | 接 E；用契约里已有的可选 `boot?()`，不新增接口 |

**刻意没做的事**（逐条对应禁止项）：

- 不新增 Worker 路由、不新增 `public/` 资产、不改 `PYODIDE_VERSION`、不动 `/proxy/pyodide/**`、不动 `/sandbox` 的 `SANDBOX_CSP`。
- **`public/index.html` 零改动**（入口引用仍是 `wave3-app-anthropic-messages-bIZorxZJ.js`，217,841 B）：`git diff -- public/index.html` 为空。
- 不删任何入口/入口函数、不改任何默认值（`OA_SECRET_SOURCE` 等一概未碰）、不碰 vault/密钥路径、不写任何 token/密钥进文件或报告。
- 本地构建产物（14 个新 hash 资产）**未提交**，测试完即从工作区清掉；镜像/本地 serve 用的是 `/tmp` 下的副本。
- 仓内 `mountWave3App` 的 `boot()` 仍是**懒启动**（首次终端命令才拉运行时），首屏不预载 Pyodide。

## 3. 验证环境（可复现）

```
# 1) 取仓库（禁 blob:none、禁全量 fetch）
git clone --depth 1 --filter=tree:0 --sparse --single-branch --branch main \
  https://github.com/stickland1101/one-agent.git .
git sparse-checkout set reports src public worker tests scripts eval schema.sql \
  package.json vite.config.ts wrangler.toml tsconfig.json tsconfig.app.json \
  eslint.config.mjs skills prompts --skip-checks

# 2) 构建（产出新 hash 入口，不动 index.html）
npm ci --no-audit --no-fund
npm run build:wave3        # entry: public/assets/wave3-app-dsbWfIIN.js (944,737 B) + 13 chunk

# 3) 本地 serve：真实 Worker（不是静态服务器），D1/KV 用 --local
#    /tmp/wire-site/{src,worker,site} + wrangler.toml（main=./src/index.js, [assets] site, DB/LOG_KV local）
wrangler d1 execute one-agent-logs --local --file=schema.sql
wrangler dev --port 8787 --ip 127.0.0.1

# 4) 测试页 = public/ 的副本，仅把副本 index.html 的 <script type=module src> 指向新 entry
#    （harness-only patch；仓库里的 public/index.html 未改）
```

- 校验 `wrangler dev` 出的是**真实** `ASSET_CSP`：

```
$ curl -sD- -o /dev/null http://127.0.0.1:8787/ | grep -i content-security-policy
Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'sha256-wzQpP…' 'sha256-ufxZ…'; style-src 'self' 'unsafe-inline'; img-src …; connect-src 'self'; … object-src 'none'
$ curl -sD- -o /dev/null http://127.0.0.1:8787/sandbox | grep -i content-security-policy
Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' 'self'; …   # 与 main 完全一致（未改）
$ curl -o /dev/null -w '%{http_code} %{size_download}\n' http://127.0.0.1:8787/proxy/pyodide/v314.0.7/full/pyodide.mjs
200 17931
```

- 会话隔离：`agent-browser --session pyodide-wire`（正测）、`--session pyodide-ab`（A/B 负向对照），独立浏览器，未占用默认会话，未触碰其他人 pin 的 target。
- 页面环境：`self.crossOriginIsolated === true`（COOP `same-origin` + COEP `credentialless`，来自同一个 Worker）。

## 4. 测试证据（真浏览器；分口径，不混算）

### 4.1 首屏纯净口径 — console / pageerror / 失败请求 = 0 / 0 / 0

```
$ agent-browser --session pyodide-wire open http://127.0.0.1:8787/   # + wait --load networkidle
$ agent-browser console   → (空)
$ agent-browser errors    → (空)
$ agent-browser network requests
  GET  /                                    200
  GET  /assets/pi-logger-c5fd8d090d.js       200
  GET  /assets/wave3-app-dsbWfIIN.js         200   ← 本轮接线后的新 entry
  GET  /assets/index-7282b95bd7.css          200
  GET  /favicon.1e6bda1f.ico                 200
  POST /api/logs/ingest                      200
```

接线后的全局探针（`agent-browser eval`）：

```json
{"app":true,"boot":false,"factory":"function","loadPyodide":"undefined","isolated":true}
```

→ `__piPyodideFactory` 已存在且是函数；`loadPyodide` 仍非 window 全局（**符合预期**，见勘误 E1）；首屏未预载 pyodide（`proxy/pyodide` 请求数 0）。

### 4.2 一次真实发送口径（composer → 模型）— 如实记

```
$ fill [data-testid=composer] "用一句话说明这个终端的执行后端"  → Enter
$ get text [data-testid=generation-status]
  生成未发起：点右上角 ▤ 打开右侧面板，在「模型与网关」填入自己的 API key（仅保存在浏览器 localStorage）。
$ agent-browser console → (空)      $ agent-browser errors → (空)
$ 该阶段新增网络请求：0（fail-closed 在发起前就返回，未构造任何带凭据的请求）
```

- **本阶段 0 条非 2xx**，但**必须说明原因**：本租约内没有可用 API key，app 在 `!apiKey.trim()` 处 fail-closed，**根本没有向 `/api/proxy` 发请求**，所以「0 条非 2xx」不是「真实发送也干净」的证据，而是「没发出去」。1511 在生产上用缺失凭据构造出 1 条非 2xx 的口径，本轮**没有复现**它，也不拿 0 冒充它（未提供凭据、也不引入任何凭据）。

### 4.3 live shell 真实执行口径（本轮核心）— console / pageerror / 失败请求 = 0 / 0 / 0

```
点击 [data-testid=right-toggle] → Terminal 输入 "print(1+1)" → 点 Run
  → 审批条出现（[data-testid=approval-item] + Approve/Reject）
  → Approve 后 terminal 文本：
     $ print(1+1)
     backend py-1 首次执行，正在启动运行时…
     2
     exit 0 · 33ms
```

同阶段网络（`/proxy/pyodide` 请求数 0 → 5，全 200）：

```
GET /proxy/pyodide/v314.0.7/full/pyodide.mjs          (Script) 200
GET /proxy/pyodide/v314.0.7/full/pyodide-lock.json    (Fetch)  200
GET /proxy/pyodide/v314.0.7/full/python_stdlib.zip    (Fetch)  200
GET /proxy/pyodide/v314.0.7/full/pyodide.asm.wasm     (Fetch)  200
GET /proxy/pyodide/v314.0.7/full/pyodide.asm.mjs       (Script) 200
```

同阶段 `console` / `errors` 均为空（0 / 0），无 CSP 违规。

**换一次全新页面重跑**（证明不是同一次页面里的残留状态）：

```
open http://127.0.0.1:8787/ → right-toggle → Terminal "print(sum(range(5)), 'py-ok')" → Run → Approve
$ print(sum(range(5)), 'py-ok')
backend py-1 首次执行，正在启动运行时…
10 py-ok
exit 0 · 40ms
console → (空)    errors → (空)    proxy/pyodide 新增 5 条全 200
```

### 4.4 `/sandbox` 能力层不回归（重跑 1511 的能力层用例）

```
open http://127.0.0.1:8787/sandbox
postMessage {type:'pi-execute', token:'wire-sbx-1', language:'python', code:'print(1+1)'}
→ pi-result {logs:["2"], error:null, durationMs:6470}

postMessage {type:'pi-execute', token:'wire-sbx-2', language:'python',
             code:'import micropip\nawait micropip.install("six")\nimport six\nprint("six", six.__version__)'}
→ pi-result {logs:["six 1.17.0"], error:null, durationMs:1787}
   网络新增：micropip-0.11.1-py3-none-any.whl 200 / six-1.17.0-py2.py3-none-any.whl 200
console → (空)    errors → (空)
```

### 4.5 非 2xx 的完整台账（不藏）

整个测试期**唯一**一条非 2xx：`POST /api/logs/ingest → 503`，出现在**第一版本地 harness**（我最初没有给本地 `wrangler dev` 绑 `DB`/`LOG_KV`，`src/log-api.js:122` 的 `if (!env.DB) return 503`）。补上本地 D1（`wrangler d1 execute --local -f schema.sql`）+ KV 后，同一请求复测 **200**，其后所有加载/执行阶段 0 条非 2xx。这是本地 harness 缺绑定，不是本轮改动的回归，如实记在这里。

## 5. A/B 负向对照：`'wasm-unsafe-eval'` 是不是唯一硬阻塞（实测）

只把**本地 harness 副本**（`/tmp/wire-site/src/index.js`，不是仓库文件）里的 `'wasm-unsafe-eval'` 去掉，重启 `wrangler dev`，同一套操作重跑：

```
$ curl -sD- .../  → script-src 'self' 'sha256-wzQpP…' 'sha256-ufxZ…'   （token 已去掉）
live shell: "print(1+1)" → Approve
$ get text [data-testid=terminal]
  backend py-1 首次执行，正在启动运行时…
  Running…                                   ← 卡住，永不返回
$ agent-browser console
  [warning] wasm instantiation failed!
  CompileError: WebAssembly.instantiateStreaming(): Compiling or instantiating WebAssembly module
  violates the following Content Security policy directive because 'unsafe-eval' is not an allowed source
  of script in the following Content Security Policy directive: "script-src 'self' 'sha256-wzQpP…' …"
  at http://127.0.0.1:8787/proxy/pyodide/v314.0.7/full/pyodide.mjs:3:11065
$ network requests → 5 个 pyodide 资源仍全部 200
```

→ **资源同源可取、module 可加载、5 个资源全 200，卡点确实只有那一个 token**（与 1511 §5.3 判断一致，本轮由 A/B 直接证实，而不是从生产日志推断）。对照结束后已把 harness 副本按仓库文件复原（`md5sum` 与 `src/index.js` 一致：`461cc0d26ebefc633e91c9bee2d887dd`），复测 CSP 头重新含 `wasm-unsafe-eval`、`/sandbox` 200。

## 6. 截图清单（3 张，均 ≤200 KB，已脱敏）

| 文件 | bytes | sha256 | 内容 |
|---|---|---|---|
| `oa-pyodide-wire-20261201/01-first-screen.jpg` | 54,888 | `cdcd66f2f85c35de…a88cde` | 首屏 1440×900（接线后 bundle）：新建任务 / 会话头 / 输入区；侧栏底部账号行已替换为 `••• 已脱敏` |
| `oa-pyodide-wire-20261201/02-live-shell-python.jpg` | 59,701 | `5e180b98b9068b19…75ad4e` | 右侧面板：审批条 + Terminal，`print(1+1)` → `2`、`exit 0 · 33ms` |
| `oa-pyodide-wire-20261201/03-live-shell-freshload.jpg` | 59,676 | `8bd052b26b24cf5e…f26d1b3` | 全新加载后重跑：`print(sum(range(5)), 'py-ok')` → `10 py-ok`、`exit 0 · 40ms` |

脱敏做法：截图前把 `[data-testid=user-row]`（侧栏账号区，原文含 GitHub 账号名）内容替换为 `••• / 已脱敏`，并做页内复核：

```json
{"hasAcct": false, "hasEmail": false}
```

`/sandbox` 页本身没有可见 UI（它是 postMessage 驱动的裸执行页），截图只会是一张空白图，故**不为它出图**，能力层证据用 §4.4 的 `pi-result`/网络台账文字记录。三张图内无 token、无邮箱、无第三方项目名；除上述 3 张外未保留其他截图（构建产物与临时页面均已清理）。

## 7. 交付与边界

- 分支：`oa-pyodide-wire-20261201`（从 `1d81a8cc` 切出）。**未合 main、未部署、未改线上入口、未 `--force`**。
- 报告：`reports/oa-pyodide-wire-20261201.md` + `reports/oa-pyodide-wire-20261201/`（3 张截图 + `evidence.json`）。
- 未碰：vault/密钥落盘路径、`OA_SECRET_SOURCE` 默认值、任何默认值、任何入口删除。
- 留给下一步（**本轮不做**）：入口切到新 hash chunk（需改 `public/index.html`，属部署动作）；生产上若要让 `micropip` 在 live shell 也可用，再按 `/sandbox` 的写法补 `connect-src https://pypi.org https://files.pythonhosted.org`（本轮不需要，故未改 `connect-src`）；`v314.0.7` 字面量三处重复（Worker 常量 / `/sandbox` / `main.tsx`）值得收敛成一个导出（勘误 E3）。

OA-PYODIDE-WIRE-DONE
