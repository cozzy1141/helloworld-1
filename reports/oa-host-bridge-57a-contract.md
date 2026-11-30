# OA-P0-57A · 执行宿主桥接 / 宿主健康状态契约（issue #57 P0）

> 基线：main `1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`（2026-11-30 审计头，开工前 `ls-remote` 复核一致）。
> 分支：`oa-host-bridge-57a-20261130`。本文是**契约先行**产物；实现位于
> `src/execution/host-bridge.ts`，app 层只读接线位于 `src/app/host-health.ts`。
> 对应 issue #57「P0 — 把执行宿主缺口产品化」两条：① 执行宿主桥（Execution Host Bridge）；
> ② 宿主健康度作为结构化状态（工具选择前置门禁）。

## 1. 术语：host 指什么

**host（宿主）= 当前浏览器标签页内的 JS 运行时集合，可选地加上页面显式注入的同源适配器。**

- 浏览器内运行时沿用冻结的 `ExecutionBackend` 契约（`src/contracts/execution-backend.ts`）：
  WebContainer（Node/jsh）、Pyodide（Python WASM）、QuickJS/codemode（受限 JS），
  外加浏览器内 VFS（OPFS）。关闭标签页即停止，全部生命周期属于浏览器。
- Worker **只**做 proxy / gateway / D1 logs；桥接不得把执行搬到 Worker 或服务端。
- 可选适配器由宿主页面注入（与 `window.__piWebContainerFactory` /
  `window.__piPyodideFactory` / `window.__piQuickJsFactory` 同范式），用于测试或用户自建 runner；
  本契约只定义探测、版本协商与调用语义，**不实现 ACP agent 本体**（OA-P1-57B 待产品决策）。
- 不是 host：Cloudflare Sandbox / E2B / Daytona / 服务端执行沙箱 / 任意远端进程。
  这类能力被枚举为 `native.process` 并恒定返回 `unsupported`。

## 2. 桥接面

### 2.1 能力枚举（`HostCapability`）

| 能力 id | 含义 | 浏览器内可得条件 | 不可得时的原因码 |
|---|---|---|---|
| `webcontainer.node` | WebContainer 中的 Node/jsh 命令 | 注入的 WebContainer 实例或 factory 可用 | `RUNTIME_NOT_AVAILABLE` |
| `pyodide.python` | Pyodide WASM Python（stdlib + micropip wasm） | 注入的 Pyodide 实例或 factory 可用 | `RUNTIME_NOT_AVAILABLE` |
| `codemode.js` | QuickJS 受限 JS（纯计算） | 注入的 QuickJS 运行时/factory 可用 | `RUNTIME_NOT_AVAILABLE` |
| `vfs.opfs` | 浏览器内文件系统（OPFS） | `navigator.storage.getDirectory` 存在 | `RUNTIME_NOT_AVAILABLE` |
| `worker.proxy` | 网络出口：同源 Worker `/api/*` 代理 | `location.origin` 与 `fetch` 存在；仅同源入口 | `RUNTIME_NOT_AVAILABLE` |
| `native.process` | 真实系统进程 / shell（需服务端或外部 runner） | **永不提供**（硬边界） | `SERVER_EXEC_OUT_OF_SCOPE` |

能力状态为 `available | degraded | unsupported`；`unsupported` 必须携带原因码，
不得静默成功，也不得把「未探测」伪装为可用。

### 2.2 调用入口

- `createHostBridge({ adapter?, environment?, clock? })`：构造桥接实例。无 adapter 时使用**检测型适配器**：
  从浏览器全局注入点探测，缺失即 `unsupported`；它只报告探测结果，**不声称执行成功**，
  此时 `invoke` 明确返回 `HOST_CALL_FAILED`。真实调用必须注入适配器（mock 亦可，需标注）。
- `bridge.probe(): Promise<HostHealth>`：探测 + 版本协商，幂等合并并发调用；返回结构化健康快照。
- `bridge.health(): HostHealth`：同步读取最近一次快照（探测中返回 `busy`）。
- `bridge.subscribe(listener): () => void`：健康变化通知，供 app 层状态选择器订阅。
- `bridge.invoke(request): Promise<HostBridgeResponse>`：统一调用入口。请求字段
  `{ capability, origin, operation, payload?, signal?, timeoutMs? }`；`origin` 必须与宿主
  `location.origin` 相同，否则拒绝（不发往适配器）。响应字段
  `{ ok, capability, result?, errorCode? }`；`ok:false` 与抛错均带原因码。
- `bridge.requireCapability(capability)`：工具选择前置门禁；不可用/降级时抛
  `HostBridgeError(code, capability)`，让 agent 在一轮内退守到纯生成路径，而不是反复重试。

版本协商固定字符串 `oa-host-bridge/1`（major=1）。适配器声明的 `version` major 不匹配时，
整体健康置 `unsupported` + `HOST_VERSION_MISMATCH`，全部能力置 `unsupported`；不放行任何调用。

### 2.3 错误语义

`HostBridgeError.code` 与健康快照 `reasonCode` 共用封闭枚举；健康快照**只**记录原因码，
不记录原始异常文本、令牌、环境变量或请求体。

| 原因码 | 语义 |
|---|---|
| `NONE` | 正常（`ready` 时 `reasonCode = null`） |
| `PROBE_IN_FLIGHT` | 探测进行中（`busy`） |
| `PROBE_NOT_RUN` | 尚未探测 |
| `CAPABILITY_UNSUPPORTED` | 单能力不可用 / `requireCapability` 被门禁拒绝 |
| `ALL_CAPABILITIES_UNAVAILABLE` | 没有任何可用能力，整体 `unsupported` |
| `CAPABILITY_DEGRADED` | 至少一项能力降级，整体 `degraded` |
| `HOST_PROBE_FAILED` | 适配器探测异常，整体 `degraded` |
| `HOST_VERSION_MISMATCH` | 版本协商失败，整体 `unsupported` |
| `HOST_ORIGIN_BLOCKED` | 调用声明的 origin 与浏览器 origin 不一致，拒绝 |
| `HOST_BUSY` | 并发调用中 |
| `HOST_CALL_FAILED` | 调用异常 / 适配器返回 `ok:false`，整体转 `degraded` |
| `HOST_TIMEOUT` | 调用超时，整体转 `degraded` |
| `HOST_CANCELLED` | 调用方 `AbortSignal` 取消，整体转 `degraded` |
| `RUNTIME_NOT_AVAILABLE` | 浏览器内运行时/API 缺失 |
| `SERVER_EXEC_OUT_OF_SCOPE` | 服务端执行不属于本议题边界 |

约定：**命令失败**（如 shell 退出码非 0）沿用 `ExecutionBackend.run` 的
`RunResult.exitCode` 语义，不算宿主降级；**桥接/运行时不可用**才产生上述原因码。

## 3. 健康状态字段

```ts
interface HostHealth {
  status: "ready" | "busy" | "degraded" | "unsupported";
  reasonCode: HostBridgeReasonCode | null;
  contractVersion: "oa-host-bridge/1";
  hostVersion: string | null;      // 适配器声明版本；不匹配也如实记录
  capabilities: Record<HostCapability, { status: "available"|"degraded"|"unsupported"; reasonCode: HostBridgeReasonCode | null }>;
  checkedAt: number;               // 注入时钟，便于确定性回测
  boundary: "browser";             // 恒为 browser
}
```

判定优先级：版本不匹配 > 探测异常 > 任一能力降级 > 零可用能力 > 至少一项可用。
`busy` 只覆盖探测/调用进行中；调用结束后的异常落到 `degraded`，不会静默回到 `ready`。

app 层只读接线：`src/app/host-health.ts` 提供 `createHostHealthStore` / `installAppHostBridge` /
`selectHostHealth`；`src/app/main.tsx` 在挂载时安装并把只读快照暴露到
`globalThis.__oaHostHealth`，UI 样式与文案不变。

## 4. 浏览器边界与不做的事

- 执行永远发生在浏览器（WebContainer + Pyodide + codemode + OPFS）；Worker 只代理网络与日志。
- **不**新增服务端执行沙箱 / WebSocket runner 服务端 / stdio 连接（属 OA-P0-SERVER-SANDBOX，待产品决策）。
- **不**实现 ACP agent 本体（OA-P1-57B）；演示用适配器明确标注为 mock。
- **不**跨 origin：桥接调用要求 `origin === location.origin`，健康快照不含凭据或跨站 URL。
- **不**改 `src/ui/**`、`src/app/wave3-app.tsx`、`public/index.html` 的样式/文案，不改 `package.json`。
- **不**碰 UI 合并、OAuth、`＋` 菜单/空态文案等禁区。

## 5. 验收路径（与 `tests/oa_host_bridge_57a.test.ts` 一一对应）

| 路径 | 期望 |
|---|---|
| 正常 ready | 两项运行时可用 → `status=ready`、`reasonCode=null`；`invoke` 成功 |
| 能力缺失 unsupported | 无注入运行时 → 各能力 `unsupported` + 原因码，整体 `unsupported`；`invoke` 抛门禁错误 |
| 异常 degraded | 适配器探测/调用异常或能力降级 → `degraded` + 原因码 |
| 版本不匹配 | `version=oa-host-bridge/2` → `unsupported` + `HOST_VERSION_MISMATCH`，不放行调用 |

运行方式：`bash tests/run_oa_host_bridge_57a.sh`（tsc 编译到临时目录 + `node --test`）。
