import { mountWave3App } from "./wave3-app.tsx";
import { installAppHostBridge } from "./host-health.ts";
import { PyodideBackend, type PyodideFactory } from "../execution/backends.ts";
import type { PyodideLike } from "../execution/backends.ts";
import { createPyodideWorkerFactory, type PyodideWorkerFactory } from "../execution/pyodide-worker.ts";
import type { SecretSource } from "../execution/host-credentials.ts";
import { buildVaultWiring } from "./host-vault-wiring.ts";
import { resolveEntrySecretSource } from "./entry-secret-source.ts";

/**
 * Deployment source switch (G0 fix). Resolved at entry from
 * `window.__OA_SECRET_SOURCE__` → env `OA_SECRET_SOURCE` → default `vault`;
 * unknown values fail closed. Explicit `env` stays the rollback path.
 * See `entry-secret-source.ts` for the order and the fail-closed rule.
 */
const SECRET_SOURCE: SecretSource = resolveEntrySecretSource();

/**
 * Pyodide 接线点（1502/1511 认定的缺口）。
 *
 * `/sandbox` 早已具备完整供给链：同源反向代理 `/proxy/pyodide/**` → jsdelivr 多镜像
 * 竞速 + 边缘缓存，版本v314.0.7。live shell 缺的只是「谁来调 loadPyodide」和
 * 「谁把后端传给 mountWave3App」。这里复用同一条供给链：不新增资产、不新增 Worker
 * 路由、不改版本号、不回滚任何 bundle。
 */
const PYODIDE_INDEX = "/proxy/pyodide/v314.0.7/full/";

const loadPyodideRuntime: PyodideFactory = async () => {
  // 变量 URL + @vite-ignore：运行时才拼 URL，构建期不把 pyodide 打进 bundle。
  const mod = (await import(/* @vite-ignore */ `${PYODIDE_INDEX}pyodide.mjs`)) as {
    loadPyodide?: (options: { indexURL: string }) => Promise<PyodideLike>;
  };
  if (typeof mod.loadPyodide !== "function") {
    throw new Error("pyodide.mjs 未导出 loadPyodide（/proxy/pyodide 供给链异常）");
  }
  return await mod.loadPyodide({ indexURL: PYODIDE_INDEX });
};

// PyodideFactory 赋值点：src/execution/backends.ts 的 defaultPyodideFactory()
// 读 globalThis.__piPyodideFactory；同时供 createExecutionBackends() 里
// ToolLoop 的 pyodide 后端懒启动使用。
(globalThis as { __piPyodideFactory?: PyodideFactory }).__piPyodideFactory = loadPyodideRuntime;

// 工具面 python 的硬超时接线点：主线程 Pyodide 无法被 timeout 打断（CPU 密集
// Python 阻塞事件循环），所以 agent 工具调用走 Worker 里的 Pyodide。这里只做
// 「工厂 + 供给链索引」注入；Worker 自身按需懒启动，首屏不额外下载任何资源。
// 同一条 /proxy/pyodide 供给链，无新资产、无版本号变更。
(globalThis as { __piPyodideIndexURL?: string }).__piPyodideIndexURL = PYODIDE_INDEX;
(globalThis as { __piPyodideWorkerFactory?: PyodideWorkerFactory }).__piPyodideWorkerFactory =
  createPyodideWorkerFactory();

// OA-P0-57A: publish the structured host health snapshot for app-layer readers.
// The probe is lazy and fail-closed; no UI copy or styling is touched.
installAppHostBridge();

const root = document.getElementById("app");
if (root) {
  // executionBackend 传入点：wave3-app 的 Terminal → runCommandToBuffer 走这里。
  // boot() 保持懒启动（首次终端命令时拉起），不拖慢首屏。
  const pyodide = new PyodideBackend({ factory: loadPyodideRuntime });

  // S3 wiring (B6): vault mode builds the storage/resolver/session once and
  // injects them; env mode spreads `{}`, so the options handed to the shell are
  // byte-for-byte what they were before this slice (R5).
  const vaultOptions = buildVaultWiring(SECRET_SOURCE);
  if (SECRET_SOURCE !== "vault") {
    // env mode (explicit rollback path): identical call shape to the pre-wiring shell.
    void mountWave3App(root, { executionBackend: pyodide });
  } else {
    void mountWave3App(root, { executionBackend: pyodide, ...vaultOptions });
  }
  // 启动壳由 bundle 自行移除：首页 CSP 只放行两个旧内联脚本的 hash，
  // 内联 <script type="module"> 移除 #boot 会被 CSP 拦截导致加载超时，
  // 故改由外部 bundle（script-src 'self' 放行）在挂载发起后立即移除。
  document.getElementById("boot")?.remove();
} else {
  console.error("wave3-app: #app container not found");
}
