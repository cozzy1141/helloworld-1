import { mountWave3App } from "./wave3-app.tsx";
import { installAppHostBridge } from "./host-health.ts";
import { PyodideBackend, type PyodideFactory } from "../execution/backends.ts";
import type { PyodideLike } from "../execution/backends.ts";
import { createCredentialResolver, type SecretSource } from "../execution/host-credentials.ts";
import { createIdbSnapshotStorage, createVaultSnapshotStorage } from "../execution/snapshot-storage-async.ts";
import { bridgeResolverToSnapshotStorage } from "../execution/vault-snapshot-bridge.ts";
import { createVaultSession } from "../execution/vault-session.ts";
import { PROVIDER_CREDENTIAL_KEY } from "../providers/credential.ts";

/**
 * Deployment source switch. Stays "env" in this wiring slice: the deployment
 * switch (window.__OA_SECRET_SOURCE__ + env fallback + rollback) is a separate,
 * independently revertible change. This constant exists only so that slice can
 * flip one line.
 */
const SECRET_SOURCE: SecretSource = "env" as SecretSource;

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

// OA-P0-57A: publish the structured host health snapshot for app-layer readers.
// The probe is lazy and fail-closed; no UI copy or styling is touched.
installAppHostBridge();

const root = document.getElementById("app");
if (root) {
  // executionBackend 传入点：wave3-app 的 Terminal → runCommandToBuffer 走这里。
  // boot() 保持懒启动（首次终端命令时拉起），不拖慢首屏。
  const pyodide = new PyodideBackend({ factory: loadPyodideRuntime });

  // S3 wiring (B6): vault mode builds the storage/resolver/session once here and
  // injects them; env mode spreads `{}`, so the options handed to the shell are
  // byte-for-byte what they were before this slice (R5).
  const vaultMode = SECRET_SOURCE === "vault";
  // One IDB adapter shared by both legs; the vault owns the single index key.
  const idbStorage = createIdbSnapshotStorage();
  const resolver = vaultMode ? createCredentialResolver({ source: "vault", storage: idbStorage }) : null;
  const snapshotStorage = vaultMode ? createVaultSnapshotStorage({ storage: idbStorage }) : null;
  const bridgedResolver =
    resolver && snapshotStorage ? bridgeResolverToSnapshotStorage(resolver, snapshotStorage) : resolver;
  const vaultSession = bridgedResolver
    ? createVaultSession({ resolver: bridgedResolver, verifyKey: PROVIDER_CREDENTIAL_KEY })
    : undefined;
  const vaultOptions = vaultMode
    ? {
        credentialResolver: bridgedResolver as NonNullable<typeof resolver>,
        credentialKey: PROVIDER_CREDENTIAL_KEY,
        snapshotStorage,
        snapshotBackend: "vault+async" as const,
        vaultSession,
      }
    : {};

  if (!vaultMode) {
    // env mode (the committed default): identical call shape to the pre-wiring
    // shell — no injected storage/resolver/session (R5).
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
