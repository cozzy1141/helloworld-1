# OA-Wave4-EntryRendering · 实施与回测报告

- Marker: `OA-Wave4-EntryRendering`
- 日期: 2026-11-27 (UTC)
- 执行环境: Colab 执行器 `b33017a3f0a9`（native shell / 真实 Chromium），控制面仅作状态挂载
- 最终标记: **DONE-BLOCKED**（代码、全门、E2E 全绿；git 基线与远端分支/交付同步被基础设施阻断，详见 §0/§6）

---

## §0 起点核对（实测，不美化）

| 项 | 期望 | 实测 | 结论 |
|---|---|---|---|
| 工作区 | `/home/collin/one-agent`（控制面） | **不存在**；控制面 `/home/collin` 为只读 overlay，只有 `.config` / `.local` / `bridge` 可写 | **FAIL（基础设施）** |
| 执行器副本 | `/work/one-agent` | 存在且完整（源码 + `node_modules`，11:47 生成） | OK |
| `git log --oneline -1 main` | `9f3c230` | **无法核对**：执行器副本无 `.git`；全盘未找到 one-agent 的 `.git`；无 git 远端配置/凭据 | **BLOCKED** |
| 新分支 `oa-wave4-entry-rendering-20261127` | 建分支并先推空分支 | **未创建/未推送**：无 `.git`，私有远端 `github.com/stickland1101/one-agent` 返回 404 且无凭据；ECS `8.219.203.228` 的 22/19000/19001/443 全部超时 | **BLOCKED** |
| live bundle md5 | `062c3ed66686c707853eeedd454ca829` | `062c3ed66686c707853eeedd454ca829` | **MATCH** |
| 旧新 bundle md5 | `d92761c8cae75ffff75f31f6e56ec481` | `d92761c8cae75ffff75f31f6e56ec481` | **MATCH** |
| `grep -c wave3-app public/index.html` | `0` | `0` | **MATCH** |
| `src/index.js` md5 / 大小 | `60d901a75d39a07a3f1032926b0614a7` / 101,086 B | 改前实测同上；用改后文件逆推基线仍得 `60d901…`、101,086 B | **MATCH** |

补充（与“容器/控制面混淆”教训相关）：
- 本轮没有把“执行器看不到 `.git`”当成结论。控制面 `/home/collin/one-agent` 是**路径不存在 + 根文件系统只读**，属环境重置/挂载缺失，不是仓库被删。
- 控制面 `workspace_control_bash` 实测：`hostname=hcss-ecs-47d5`，`mount` 显示 `/` 为 `ro`，仅 `/home/collin/.local/state/bridge` 为 `rw ext4`；`touch /home/collin/one-agent` 返回 `Read-only file system`。
- 远端仓库所在 ECS `8.219.203.228` SSH/HTTP 全端口超时；`bridge status` 显示 `agent` 后端 503。
- 后端优先级按要求执行：构建、测试、浏览器 E2E 全部在 remote 执行器完成，控制面（2 CPU/1.8 GiB）未跑重活。

---

## §1 改动文件清单

| 文件 | 性质 | md5 |
|---|---|---|
| `src/ui/SessionTree.tsx` | 任务 1：4 类 entry 专门渲染 | `50ed5c654891efeae0877c6ad0dccc5b` |
| `src/app/wave3-app.tsx` | 任务 1：预览外壳注入 4 条演示 entry（让浏览器真实测到） | `95bed4824cdd5eb22c3d6e4b0778984c` |
| `tests/session_tree_meta_rendering.test.tsx` | 新增 SSR 单测（3 个） | `f3bbe0cf697428ba5aa07892cb424a6b` |
| `src/index.js` | 任务 2：live Worker 入口接 `withMcpProxy` | `15f226a59b43cb4e96af13c79248759d` |
| `tests/mcp_proxy_entry.test.ts` | 新增入口单测（4 个） | `5156f29fcb185965f96087bf99856980` |
| `eval/e2e/acceptance.e2e.mjs` | E2E 默认指向新 bundle，并加 4 类新渲染断言 | `cbecb644bdae9a5fa032cc28a3bb5e40` |
| `public/assets/wave3-app-CIgYGLr8.js` | 新构建 bundle（312,877 B） | `1db0840aabe1c47a6c36c1e67b903dfb` |

未动：`public/index.html`、`public/assets/wave3-app-Cvq9KQYX.js`、`public/assets/index-6b43af336f.js`、`src/compaction/entries.ts`、`worker/src/*`。

---

## §2 任务 1：4 类 entry 专门渲染

### 2.1 语义来源（Pi 1.6.1，不凭空编）

`node_modules/@earendil-works/pi-ai|pi-agent-core` 的 `dist/*.d.ts` 未导出 session entry 联合类型（只有 `pi-agent-core` 的 message 类型）；本仓库 `original/` 亦无对应源码。**实际可核验的 Pi 1.6.1 语义在 live 产物 `public/assets/index-6b43af336f.js` 中**（该 bundle 内嵌 Pi 1.6.1 会话渲染器与 v49 字段透传白名单），实测提取：

| 类型 | 持久化字段 | Pi 原文案 | 采用 |
|---|---|---|---|
| `thinking_level_change` | `thinkingLevel` | `"思考级别 " + (thinkingLevel \|\| "off")` | `思考级别 {level}`，缺省 `off` |
| `label` | `label` | `"标签 " + (label \|\| "（清除）")` | `标签 {label}`；空串 → `标签 （清除）` |
| `custom` | `customType`（另有 `data`） | `"扩展状态 " + (customType \|\| "")` | `扩展状态 {customType}`，有 `data` 时附 ` · {json}` |
| `system_checkpoint` | `message`（system 消息）、`meta.checkpoint` | 默认 `"系统配置检查点"`，`message` 为系统提示快照 | `系统配置检查点 · {message 文本}` |

`entries.ts` 的 `ENTRY_TYPES` 与 v49 白名单（`provider/modelId/thinkingLevel/.../customType/data/.../label/message/meta`）一致，未改数据层。

### 2.2 渲染实现

`src/ui/SessionTree.tsx`：
- `TYPE_MARKER` 增补 4 个专门图标：`thinking_level_change=◐`、`label=#`、`custom=◈`、`system_checkpoint=⚑`（其余 7 类不变）。
- `previewOf()` 为 4 类生成专门文案（见上表），不再落到 `（无文本）`；`system_checkpoint.message` 支持字符串 / `{content}` / content block 数组。
- `META_ACCENT` 为 4 类各配一种强调色（紫/蓝/青/灰），行结构与其它 7 类同级（marker + role + preview + leaf/branch 徽标）；新增 `data-kind="meta"` 便于断言。
- `treeNodeLabel()` 同步带语义，供 SSR 测试与外部使用。
- 回退 `?` 仅保留给未知类型。

`src/app/wave3-app.tsx`：`createWave3Services()` 在启动消息后追加 4 条演示 entry（`thinkingLevel:"high"`、`label:"wave4-entry-rendering"`、`customType:"wave4.demo"`、`system_checkpoint.message:"Wave 4 演示系统提示快照"`），使新 App 外壳与浏览器 E2E 真正渲染这 4 类。仅演示数据，不影响会话重建/压缩语义（这些类型本就 `entryToMessage() → undefined`）。

### 2.3 开源复用调研（采用/不采用）

| 方案 | 版本 / 证据 | 许可证 | 结论与理由 |
|---|---|---|---|
| Pi `earendil-works/pi`（含 `pi-coding-agent` 会话渲染） | 1.6.1（本仓库依赖固定 1.6.1；语义在 live bundle 内实测）· https://github.com/earendil-works/pi | **MIT**（GitHub API 实测 `spdx_id=MIT`） | **采用语义**：4 类 entry 字段与文案以 Pi 为准；React 渲染为本仓库自写，未整段拷贝，无许可证负担 |
| OpenHands `OpenHands/OpenHands` | 2026-11-27 仓库页 · https://github.com/OpenHands/OpenHands | **MIT**（API 实测；旧 `All-Hands-AI/OpenHands` 已迁移） | **不采用代码**：其事件模型是 OpenHands event stream，不是 Pi JSONL；接入会引入运行时/状态层依赖，收益低于成本；仅作交互参考 |
| OnePagent `sligter/OnePagent` | https://github.com/sligter/OnePagent | **无 LICENSE 文件**（API `license=null`） | **拒绝抄代码**：无授权默认保留全部权利；不复制其渲染实现 |
| ZenFS `zen-fs/core` | https://github.com/zen-fs/core | **LGPL-3.0**（API 实测） | **拒绝**：非 MIT，且与本任务（会话树元数据渲染）无关，不引入 |
| React 19.3.1 / react-dom | 仓库既有依赖 | MIT | 沿用，无新增 UI 框架 |
| Headless UI / Radix 等组件库 | — | MIT | 不采用：4 个单行元数据节点无需新抽象/新依赖 |

---

## §3 任务 2：P8 `routeMcpProxy` 入口接线

### 3.1 接线方式

`src/index.js` 仅做两件事：顶层 import `withMcpProxy`；把原 fetch 体原样改名为 `baseFetch`，默认导出改为 `fetch: withMcpProxy(baseFetch)`。`/api/mcp` 与 `/api/mcp/*` 由 `handleMcpProxy` 处理，其余请求（含 `/api/proxy`、`/api/github`、日志、静态资源）**逐字节原样**走原逻辑。MCP 仅 Streamable HTTP 经 Worker；不引入 stdio，不接服务端沙箱。

### 3.2 前后 diff（单独标出）

基线用改后文件逆推重建，重建文件 md5 = `60d901a75d39a07a3f1032926b0614a7`（与 §0 起点不变量一致），故 diff 可信：

```diff
--- a/src/index.js
+++ b/src/index.js
@@ -1,5 +1,6 @@
 import { Logger, safeUrl } from "./logger.js";
 import { handleLogsApi } from "./log-api.js";
+import { withMcpProxy } from "../worker/src/mcp-entry.ts";
 
 var __defProp = Object.defineProperty;
 var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
@@ -1903,8 +1904,7 @@
     return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
   }
 }
-var index_default = {
-  async fetch(request, env, ctx) {
+const baseFetch = async (request, env, ctx) => {
     const path = new URL(request.url).pathname;
     const isLogPath = path.startsWith("/api/logs/");
     const logger = new Logger(request, env, ctx, { isAsset: isStaticPath(path) });
@@ -1941,7 +1941,11 @@
     if (isLogPath) await logger.flush();
     else await logger.finish(response, { attrs: { route_kind: routeKind }, err: pendingErr });
     return response;
-  }
+  };
+// P8 MCP gateway: `/api/mcp/*` goes to handleMcpProxy; every other request is
+// delegated to the existing handler above, byte-for-byte unchanged.
+var index_default = {
+  fetch: withMcpProxy(baseFetch),
 };
 export {
   assertGithubUrl,
```

### 3.3 单测（新增 `tests/mcp_proxy_entry.test.ts`，4 个）

1. **代理路由可达**：`POST /api/mcp/demo` → 200，上游 URL 为白名单地址，请求体透传，响应原样返回。
2. **非法路径拒绝**：`/api/mcp/not-allowlisted` → 403 `MCP_SERVER_NOT_ALLOWED`；`/api/mcp`（缺 id）→ 400 `MCP_BAD_TARGET`；均不落到 base。
3. **非 MCP 不受影响**：`/health`、`/api/proxy`、`/api/mcpx`、`/assets/index.js` 全部命中 base，路径序列完全一致。
4. **入口静态守卫**：`src/index.js` 含 `withMcpProxy` import 与 `fetch: withMcpProxy(baseFetch)`，且 `/api/proxy`、`/api/github` 路由仍在。

### 3.4 Worker tsc

`/tmp/oa-deps` 仅存在于控制面、执行器不可用；改用仓库自带 TypeScript 5.9 + `--skipLibCheck`（等价目的：跳过传递类型包）：

```bash
./node_modules/.bin/tsc --noEmit --skipLibCheck --target ES2022 --module ESNext \
  --moduleResolution Bundler --lib ES2022,DOM --strict --allowImportingTsExtensions \
  --types node worker/src/*.ts
# exit 0
```

---

## §4 任务 3：全门回测

| 门 | 命令 | 结果 |
|---|---|---|
| P0 oracle（旧 bundle） | `python3 tests/session_entries_v49_backtest.py --js public/assets/index-6b43af336f.js --baseline-js public/assets/index-96f833cf00.js` | **67/67 PASS** |
| 全量 TS 套件 | `tests/run_oa_wave3_full_suite.sh` | **197/197 PASS**（上轮 190 + 本轮新增 7：4 MCP + 3 SessionTree） |
| `tsc -p tsconfig.json` | — | **exit 0** |
| `tsc -p tsconfig.app.json` | — | **exit 0** |
| Worker tsc（skipLibCheck） | 见 §3.4 | **exit 0** |
| eval reference | `node eval/runner.mjs --mode reference` | **Tier A 10/10 + Tier B 20/20**，gate **PASS** |
| Wave3 App 回测 | `tests/run_oa_wave3_app_backtest.sh` | **6/6 PASS** |
| 浏览器 E2E（新 bundle） | `node eval/e2e/acceptance.e2e.mjs`（默认 `assets/wave3-app-CIgYGLr8.js`，可 `OA_E2E_BUNDLE` 覆盖） | **29/29 PASS**，console.error/pageerror/failedRequest = **0/0/0** |

### 4.1 构建

`npm run build:wave3` → `public/assets/wave3-app-CIgYGLr8.js`，312,877 B，md5 `1db0840aabe1c47a6c36c1e67b903dfb`。
- 旧预览 bundle `wave3-app-Cvq9KQYX.js` md5 仍 `d92761…`，未覆盖。
- live bundle `index-6b43af336f.js` md5 仍 `062c3e…`，未覆盖。
- `public/index.html` 未改（`grep -c wave3-app` = 0），**未切 live**。
- 新 bundle 含新文案（`思考级别/系统配置检查点/扩展状态`、`wave4-entry-rendering`）。

### 4.2 E2E 证据（真实 Chromium + Playwright 1.65.1）

- 4 类新渲染逐项 PASS：
  - `5.thinking_level_change`：`◐ thinking_level_change … 思考级别 high`
  - `5.label`：`# label … 标签 wave4-entry-rendering`
  - `5.custom`：`◈ custom … 扩展状态 wave4.demo · {"source":"preview shell"}`
  - `5.system_checkpoint`：`⚑ system_checkpoint … 系统配置检查点 · Wave 4 演示系统提示快照`
  - `5.metaKinds`：`data-kind="meta"` 节点数 = 4
  - 4 项均 `fallback=false`（不再出现 `?`）
- 其余 Wave1/Wave2 检查全部 PASS（Composer 5→6 条、审批、终端诚实无后端、预算、Cron、MCP read-only 硬门）。
- 产物：`eval/acceptance-evidence/results.json`（bundle=`assets/wave3-app-CIgYGLr8.js`）、`console.log`、`06-entry-rendering.png`（另 01–05 截图）。

---

## §5 检查点与交付落点

执行器落点（控制面 path_map `/home/collin → /work` 的对侧）：

- 报告：`/work/pi-spike-20261125/reports/iteration-oa-wave4-entry-rendering-20261127.md`（另存 `/work/one-agent/reports/` 同名）
- 检查点：`/work/.local/state/bridge/oa-rescue/oa-wave4-entry-rendering/`（`STATUS.md`、`md5.txt`、`report.md`、`files/`、`diffs/`、`evidence/`、`logs/`）
  - `logs/`：`tsc-project.log`、`tsc-app.log`、`tsc-worker.log`、`full-suite.log`、`p0.log`、`eval.log`、`app-backtest.log`、`e2e.log`
- 证据：`/work/one-agent/eval/acceptance-evidence/*`

控制面复核：`/home/collin/one-agent` 与 `/home/collin/pi-spike-20261125` 均不存在且 `/home/collin` 只读。尝试经 `codeg-mcp` 写入可写的 `/home/collin/.local/state/bridge/oa-rescue/oa-wave4-entry-rendering/`，但本轮通道持续断连（`MCP server 'codeg-mcp' is not connected`，间隔重试 3 次均失败），**控制面侧未能落盘/未做 md5 核对**。执行器侧检查点已完整落盘并自校验（见 §6）。

---

## §6 未完成项 / 阻断（诚实）

1. **git 基线、分支、push 全部未完成**：无 `.git`、无远端凭据、私有远端 404、ECS 8.219.203.228 不可达。未伪造 `9f3c230`，未创建假分支，未向 main 提交任何内容。
2. **任务指定报告路径不可写、控制面同步未完成**：控制面无 `/home/collin/pi-spike-20261125` 且根只读；`codeg-mcp` 断连导致连可写状态目录也未同步。报告与检查点仅在执行器落盘（md5 已自校验），不符合“必须同步回控制面并核对 md5”的交付条件，故标记 DONE-BLOCKED。
3. **live 切换/合并/部署**：按指令未做。

## §7 回滚

1. 删除新产物：`rm public/assets/wave3-app-CIgYGLr8.js`。
2. 恢复源码（baseline 可从 bridge 检查点 `oa-wave3-app-shell` 取）：
   - `src/ui/SessionTree.tsx`、`src/app/wave3-app.tsx`、`src/index.js` 还原；
   - 删除 `tests/mcp_proxy_entry.test.ts`、`tests/session_tree_meta_rendering.test.tsx`；
   - `eval/e2e/acceptance.e2e.mjs` 还原（或保留 `OA_E2E_BUNDLE` 兼容，默认仍指旧 bundle）。
3. 旧预览/live bundle 与 `public/index.html` 自始至终未动，无需回滚。

**DONE-BLOCKED**