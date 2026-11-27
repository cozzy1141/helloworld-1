# STATUS · OA-Wave4-EntryRendering

- Marker: `OA-Wave4-EntryRendering`
- Updated: 2026-11-27T14:22Z
- Final: **DONE-BLOCKED**（代码/全门/E2E 全绿；git 基线与分支推送被基础设施阻断）

## 实测起点
- 控制面 `/home/collin/one-agent` 不存在，`/home/collin` 只读；执行器 `/work/one-agent` 完整但**无 `.git`**。
- 不变量全 MATCH：live `062c3e…`、旧新 bundle `d92761…`、`src/index.js` `60d901…`/101,086 B、`grep -c wave3-app public/index.html`=0。
- `main=9f3c230` 无法核对；分支 `oa-wave4-entry-rendering-20261127` 未创建/未推送（私有远端 404、无凭据、ECS 全端口超时）。

## 完成
- 任务1：`thinking_level_change/label/custom/system_checkpoint` 专门图标+文案+配色+`data-kind`；Pi 1.6.1 语义取自 live bundle；SSR 单测 3 个。
- 任务2：`src/index.js` 以 `withMcpProxy(baseFetch)` 接 `/api/mcp/*`，其余路由不变；入口单测 4 个；worker tsc exit 0。
- 任务3：P0 67/67；全量 TS 197/197；tsc project/app 0；eval 10/10+20/20 PASS；App 回测 6/6；Chromium E2E 29/29（4 类新渲染 PASS，console/pageerror/failedReq=0/0/0）。
- 新 bundle：`public/assets/wave3-app-CIgYGLr8.js` 312,877 B md5 `1db0840aabe1c47a6c36c1e67b903dfb`；旧 bundle/live/index.html 未动。

## 交付
- 报告：`/work/pi-spike-20261125/reports/iteration-oa-wave4-entry-rendering-20261127.md`
- 本目录：`report.md`、`md5.txt`、`files/`、`diffs/index-entry.diff`、`evidence/`
- 控制面同步：**未完成**（`/home/collin` 只读 + `codeg-mcp` 持续断连）；未虚报已核对