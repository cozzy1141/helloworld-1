# Wave 6 R4 — 真 key 生成烟雾（Phase 0）证据

## 运行条件

- 时间：2026-11-28T07:46:38.152Z（startedAt，`results.json`）
- 隔离目录：`/work/one-agent-w6`（未触碰共享 `/work/one-agent`）；租约 hostname `aea809c86936`
- Key：仅按标识记录 —— **id `7`，name `TEST-wave6-smoke`**。值只在运行时由 `/work/wave6-key-stage/key.txt` 经 `SMOKE_KEY` 环境变量注入浏览器 localStorage；未打印、未写入脚本/证据/报告，未提交，未新建 key。烟雾结束后该文件已删除，目录复查为空（只有 `.` / `..`）。
- 命令（key 值未出现在命令文本中）：
  `IFS= read -r SMOKE_KEY < /work/wave6-key-stage/key.txt; export SMOKE_KEY; OA_SMOKE_GATEWAY=https://gptload.stickland.top/v1 OA_E2E_BUNDLE=assets/wave3-app-2P5dUjSc.js node eval/e2e/generation.e2e.mjs`
- 网关：E2E 环境变量覆盖为 `https://gptload.stickland.top/v1`；App 默认网关未改。模型 `deepseek/deepseek-flash`。本地 E2E 的 `/api/proxy` 原样 POST 到未修改的 live Worker `https://agent.stickland.top/api/proxy`。
- Bundle：`assets/wave3-app-2P5dUjSc.js`，877139 B，md5 `9257b0fc16b586929160724e8ed934ab`（`npm run build:wave3` 本次重建产物）。

## 结果（以 `results.json` 为准，未预支结论）

- `generationObserved=true`，`meta.status="生成完成"`，`meta.responsePreview100="OK"`（生成文本非空，2 字符）。
- checks **10/10 PASS**：`1.nav`、`2.model`、`3.key.injection`、`4.generationObserved`、`5.content`、`6.usage`、`7.noPageError`、`8.noFailedReq`、`9.sessionHeader`、`10.sessionStable`。
- 首 token `5164 ms`，总耗时 `5203 ms`，wall `6515 ms`。
- usage：`usage in=68 out=2 cost=$0.000011 (catalog) · session in=68 out=2 cost=$0.000011 (catalog 2026-11-26)`。价格来自仓库快照，非 pi-ai 内置价。
- 第二回合（同一浏览器会话）同样 `observed=true`、文本 `OK`，新增 1 次 `/api/proxy` 请求。
- 上游两次响应均 **HTTP 200**（SSE `chat.completion.chunk`，`finish_reason` 正常结束），无 `MissingSessionID`、无 4xx/5xx 错误原文可记录；`pageErrors=0`、`failedRequests=0`。

## x-opencode-session 头证据（UUID 非秘密）

E2E 本地 `/api/proxy` 桩把信封 headers 转小写后记录头名与该头的值：

| 请求 | 上游状态 | `x-opencode-session` |
|---|---|---|
| 第 1 次（首轮生成） | 200 | `7a806ce5-dbca-4e77-913a-10b1ec4f4f3f` |
| 第 2 次（同会话第二轮） | 200 | `7a806ce5-dbca-4e77-913a-10b1ec4f4f3f` |

- `results.meta.opencodeSession.proxyRequestCount=2`，`observedHeaderValues=["7a806ce5-dbca-4e77-913a-10b1ec4f4f3f"]`，`sameValueWithinSession=true`，`allValuesAreUuid=true`。
- 头值由会话创建时的 `crypto.randomUUID()` 生成一次，存于 `SessionManager` 的 JSONL header（`opencodeSessionId`），每次 `createGatewayStreamFn` 调用复用；同会话内多次请求共用同一个 UUID。
- `authorizationSent=true` 仅记录有无该头，未记录 key 值。

## 中途发现与修正（如实记录）

- 用首版新 bundle `wave3-app-pLEa7fnl.js` 跑同链路时，上游已返回 200 并流出 `OK`，但 App 在 `message_end` 抛出 `Cannot read properties of undefined (reading 'tiers')`（`results.meta.generationObserved=false`、文本 `OK`）。该错误来自 pi-ai 1.6.1 `calculateCost()` 读取 `model.cost.tiers`，而网关模型为避开内置定价把 `cost` 置成了 `undefined`。
- `src/providers/gateway-stream.ts` 改为零费率 `cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }`（不声称价格；展示/记账仍只走 models.dev 快照），重建后重跑得到上面的通过结果。
- 结论仅针对本次实测：真 key + gpt-load 网关 + deepseek-flash 在浏览器链路中产生真实生成；没有部署、没有改 live 入口、没有改 Worker。
