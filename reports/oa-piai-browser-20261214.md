# pi-ai 浏览器可运行性验证（one-agent，只推分支不合入）

- 分支：`investigate/one-agent-piai-browser-20261214`（基于 `origin/beta`，基线提交 `f87044b`）
- marker：`OA-PIAI-BROWSER-20261214-DONE`
- 隔离目录：`/work/one-agent-piai-7f3a`；临时产物仅写 `/tmp/lane-oa-piai/`
- 结论：**可用（PASS）**，限定在“import/初始化 + faux provider + compat/openai-completions 打到本地假端点”这条链路；有明确边界（见「阻塞点与边界」），本次未发现会卡住该链路的阻塞点。
- UI 未动、未部署、未使用任何真实密钥（仅 `placeholder-not-a-real-key`）。

## 1. Gate0

| 检查 | 结果 |
| --- | --- |
| 宿主 | `45ff738df99c`（12 位 hex，按规则不单独据此判定沙箱） |
| `/work` 存在 | 是（overlay，`/work` 可写） |
| staged 凭据 | `/work/gitcred-stage/.git-credentials` 存在（root-only, 128B） |
| 磁盘预检 | `/work` 可用 107G ≥ 20G |
| 判定 | **PASS**（正面条件全部满足，未触发 BLOCKED 零写） |

Clone 使用 `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' clone`，未匿名、未 `--no-filter`/`--unshallow`、未批量 blob 比对、未 force push。

## 2. 验证方法

1. `npm ci`（Node v22.23.5 / npm 11.21.3，registry.npmjs.org）安装 `@earendil-works/pi-ai@1.8.0`。
2. 基线构建：仓库原有 `vite build`（Wave3 配置）→ 绿（1m22s，87 个 JS chunk）。
3. 隔离验证构建：`eval/piai-browser-verify`（独立 vite 配置，browser target es2022，产物写 `/tmp`，不进仓）→ 绿（29s）。
4. **真实浏览器**（权威口径）：Chromium headless 160.0.8195.19（Playwright），HTTP 提供产物、无任何 Node 全局注入，等待 `window.__PIAI_EVIDENCE__`；断言 `processDefined === false`。
5. **等价 DOM 环境**（第二口径）：jsdom 26.1.0 + 同一份构建产物动态 import；注明该环境 `process` 存在，因此证据强度弱于真实浏览器。
6. 调用链：本地 `http.createServer` 假 OpenAI 兼容端点（SSE，CORS 开启），占位 key；`compat.streamSimple()` 收事件流 + `compat.completeSimple()` 收最终消息，服务端记录到 2 次 `POST /v1/chat/completions`。
7. 体积/依赖：`measure.mjs` 用 esbuild（platform=browser, minify, es2022）逐入口打包，metafile 归因到 npm 包；另用真实 Vite 构建的产物统计 entry chunk 与懒加载 chunk。

复现命令见 `eval/piai-browser-verify/README.md`。

## 3. 证据（逐项）

### 3.1 构建绿

| 构建 | 结果 |
| --- | --- |
| 基线 `vite build`（Wave3） | exit 0，`✓ built in 1m 22s`（日志 `build-baseline.txt`） |
| 验证构建（browser target） | exit 0，`✓ built in 29.35s`（日志 `build-lane.txt`） |
| `npm run typecheck:app` | exit 0 |

### 3.2 浏览器运行证据

真实 Chromium（`evidence-browser.json`，verdict=PASS，4/4）：

| 步骤 | 结果 | 关键数据 |
| --- | --- | --- |
| `init:entrypoints` | PASS | pi-ai 1.8.0；`/`、`/models`、`/compat` 三入口导入成功；`supportedLevels=["off","minimal","low","medium","high"]`，`clampThinkingLevel(model,"xhigh")="high"` |
| `init:uuidv7-webcrypto` | PASS | `uuidv7()` 走 WebCrypto `getRandomValues`，未触 `node:crypto` |
| `call:faux-provider-stream` | PASS | 事件序列 `start → thinking_start/delta/end → text_start/delta/end → done`，文本 `faux-ok` |
| `call:compat-openai-completions-local-endpoint` | PASS | 事件 `start → text_start/delta/end → done`；流式与 complete 均为 `pong-from-mock`；`stopReason=stop`；usage `input=3/output=3/total=6`；假端点收到 2 次 POST |

环境：`processDefined=false`、`nodeVersion=null`、`hasFetch=true`、`hasWebCrypto=true`、`hasSubtleCrypto=true`；无 console error、无 pageerror。

等价 DOM 环境 jsdom（`evidence-jsdom.json`）：同样 4/4 PASS；该环境 `processDefined=true`（Node 宿主），仅作为第二口径，不作为“无 Node 依赖”的证明。

### 3.3 体积数据

真实 Vite 构建（`dist-piai`，39 个 chunk）：

| 指标 | 数值 |
| --- | --- |
| 首屏 entry chunk | 1021 KiB / **82.4 KiB gzip** |
| 全部懒加载 provider chunk | 合计 2.18 MiB / **367 KiB gzip** |
| 最大懒加载 chunk | `google-shared` 462 KiB / 86.9 KiB gzip；`client`(openai sdk) 387 KiB / 84.5 KiB gzip |

esbuild 隔离打包（minified / gzip -9，metafile 归因）：

| 入口 | raw | gzip | 归因要点 |
| --- | --- | --- | --- |
| `@earendil-works/pi-ai`（root） | 117.5 KiB | 36.3 KiB | pi-ai 55.7 KiB + pi-schema 54.3 KiB |
| `.../models` | 26.7 KiB | 8.3 KiB | 仅 models，无 provider SDK |
| root + `providers/openai` | 500.8 KiB | 115.1 KiB | openai SDK 约 393 KiB |
| `.../compat`（全 provider） | 2279.5 KiB | 373.5 KiB | pi-ai 1184.8 + genai 435 + openai 396 + anthropic 181，K |
| 本 lane 验证入口（root+models+compat） | 2211.1 KiB | 352.8 KiB | — |

基线 Wave3 应用（本次同仓构建）：entry chunk 6585 KiB / 2751 KiB gzip，87 chunk 合计 47.3 MiB raw（含 `public/` 预置产物）。pi-ai 已在其中（provider chunk 命名可见），说明**现有前端打包链路本就把 pi-ai 打进了浏览器包**，本次补的是“运行时真的能跑”的证明。

### 3.4 Node 专有依赖清单

pi-ai dist 内静态 `node:` 引用共 7 处：

| 文件 | specifier |
| --- | --- |
| `auth/oauth/callback-server.js` | `node:http` |
| `auth/oauth/openai-chatgpt.js` | `node:crypto`、`node:http` |
| `cli.js` | `node:crypto`、`node:fs`、`node:readline` |
| `utils/provider-env.js` | `node:fs`（仅 Bun 沙箱分支；产物中已确认被 `typeof process > "u" || !process.versions?.bun` 包住） |

间接/受保护路径：

- `env-api-keys.js`、`auth/context.js`：用变量 specifier 动态 import `node:fs`/`node:os`/`node:path`，并由 `typeof process.versions.node/bun` 守卫；
- `auth/oauth/load.js`：变量 specifier 使 bundler 不跟随 OAuth 流程；
- `api/openai-codex-responses.js`：`process.getBuiltinModule("node:zlib")` 守卫，浏览器有回退。

边界实测（esbuild browser platform）：

| 入口 | 可打包 | 说明 |
| --- | --- | --- |
| `pi-ai/oauth` | 是 | 靠变量 specifier 通过打包；但流程本体（`callback-server` 的 `node:http`、PKCE 的 `node:crypto`）运行时不可用 |
| `pi-ai/bun-oauth` | **否** | 直接解析失败：`node:http`、`node:crypto` |
| `pi-ai/session-resources` | 是 | Node 存储实现是显式抛错的 browser stub |

声明的 Node 向依赖（`@smithy/node-http-handler`、`@aws-sdk/credential-provider-node`、`http-proxy-agent`、`https-proxy-agent`）**未进入**已验证的浏览器依赖图；已打进浏览器包的是 `openai`、`@anthropic-ai/sdk`、`@google/genai`、`standardwebhooks`、`partial-json` 等浏览器可用包。构建产物中无静态 `from "node:..."`，`require("node:fs")` 仅出现在 Bun 守卫分支。

### 3.5 diff 无密钥

新增文件密钥扫描（`sk-`/`AKIA`/`ghp_`/`PRIVATE KEY`/`apiKey=<≥16 chars>`）仅命中两处显式占位符 `placeholder-not-a-real-key`；无真实密钥、无 token、无 `.env`。

## 4. 结论与阻塞点

**结论：pi-ai 1.8.0 可以在浏览器运行。** 真实 Chromium 中完成：三入口 import/初始化、WebCrypto UUID、faux provider 流式链路、compat + openai-completions 到本地假端点的流式与 complete 调用，且运行时 `process` 未定义、无 pageerror。

**阻塞点与边界（均不阻塞本次验证链路，但影响后续 1:1 复刻的范围）：**

1. **OAuth 流程不可在浏览器跑**：`auth/oauth/*` 依赖 `node:http` 回调服务器与 `node:crypto` PKCE。若 one-agent 前端要做 Anthropic/ChatGPT OAuth，必须改用浏览器 PKCE + 后端换 token，或走服务端。
2. **Bedrock / Node 代理类 provider 出界**：`@aws-sdk/*`、`@smithy/node-http-handler`、`http(s)-proxy-agent` 为 Node 向，本次未做浏览器验证，按“不可用/未验证”对待。
3. **`compat` 全量入口很重**：单包 373.5 KiB gzip（首屏 82.4 KiB gzip，其余为懒加载 SDK）。浏览器侧建议深导入 `@earendil-works/pi-ai` + `/providers/<x>` + `/models`，避免 `compat` 把全部 provider SDK 拉进图；one-agent 现有 `summarize.ts` 用了 `compat` 的动态 import，属可接受但需关注包体。
4. **浏览器无 `process.env`**：密钥必须经 options/credential store 显式传入（本次即如此）；任何依赖 env 的路径在浏览器会得到 undefined，这是设计行为，不是故障。
5. **`cli` / `bun-oauth` 入口**天生不可浏览器打包，勿在前端引用。

## 5. 分支头

- 分支：`investigate/one-agent-piai-browser-20261214`
- 分支头：**本提交**（报告、`eval/piai-browser-verify/` 验证装置与 `reports/oa-piai-browser-20261214-evidence/` 证据同属该提交；精确 sha 见 lane_notify / 推送回执）
- 未合入 `main`/`beta`，未部署。

## 6. 证据文件

`reports/oa-piai-browser-20261214-evidence/`：

- `evidence-browser.json` — 真实 Chromium 运行证据（含 runtime/mock 请求记录）
- `evidence-jsdom.json` — jsdom 等价 DOM 证据
- `measure.json` — 体积、包归因、Node 引用清单、边界实测
- `build-baseline.txt`、`build-lane.txt` — 两条构建日志

OA-PIAI-BROWSER-20261214-DONE
