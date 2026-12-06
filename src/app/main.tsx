import { mountWave3App } from "./wave3-app.tsx";
import { installAppHostBridge } from "./host-health.ts";
import { PyodideBackend, type PyodideFactory } from "../execution/backends.ts";
import type { PyodideLike } from "../execution/backends.ts";
import type {
  QuickJsFactory,
  QuickJsRuntimeLike,
  WebContainerFactory,
  WebContainerLike,
} from "../execution/backends.ts";
import quickjsWasmUrl from "quickjs-wasi/quickjs.wasm?url";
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

/**
 * WebContainer 接线点（OA-GAP-Q2，reaudit §Q2）。
 *
 * 与旧单体 /container 同版同源：esm.sh `@webcontainer/api@1.6.4` 懒加载、
 * `WebContainer.boot` 全页一次（官方单实例约束）——bootPromise 在本闭包缓存，
 * 工厂被重复调用（后端 dispose 后 re-boot）也只回同一实例；boot 失败才清缓存
 * 允许下次重试。闸门在 boot 之前：本页在 `crossOriginIsolated===false` 时
 * （无 COOP/COEP 头，如本地 vite 预览）立刻以结构化 EBACKEND 拒绝，由
 * ToolLoop/backends 层转成 boot 阶段错误，绝不假绿、绝不回退服务端执行。
 * COEP 取 `credentialless` 与主页面既有响应头对齐（src/index.js handleAsset
 * 的 v25 口径：COOP same-origin + COEP credentialless）；/container 同源页
 * 自身用 `require-corp`，是另一页面的头、不是本页面的头。
 */
const WC_CDN = "https://esm.sh/@webcontainer/api@1.6.4";
const WC_COEP = "credentialless";
let wcBootPromise: Promise<WebContainerLike> | null = null;

const loadWebContainerRuntime: WebContainerFactory = () => {
  if (typeof globalThis.crossOriginIsolated === "boolean" && !globalThis.crossOriginIsolated) {
    return Promise.reject(
      new Error(
        "EBACKEND: WebContainer unavailable: crossOriginIsolated=false" +
          "（当前页面缺少 COOP/COEP 跨源隔离，请在 /container 同源页打开，或为本页配置" +
          " Cross-Origin-Opener-Policy: same-origin + Cross-Origin-Embedder-Policy: credentialless 后重试）",
      ),
    );
  }
  if (!wcBootPromise) {
    const boot = (async () => {
      const mod = (await import(/* @vite-ignore */ WC_CDN)) as {
        WebContainer?: { boot: (options: { coep: string }) => Promise<WebContainerLike> };
        default?: {
          WebContainer?: { boot: (options: { coep: string }) => Promise<WebContainerLike> };
        };
      };
      const WebContainer = mod.WebContainer ?? mod.default?.WebContainer;
      if (!WebContainer || typeof WebContainer.boot !== "function") {
        throw new Error("@webcontainer/api 未导出 WebContainer.boot（esm.sh @webcontainer/api@1.6.4 供给链异常）");
      }
      return await WebContainer.boot({ coep: WC_COEP });
    })();
    wcBootPromise = boot;
    boot.catch(() => {
      if (wcBootPromise === boot) wcBootPromise = null;
    });
  }
  return wcBootPromise;
};

// WebContainerFactory 赋值点：backends.ts 的 defaultWebContainerFactory()
// 读 globalThis.__piWebContainerFactory；boot 懒启动在首次 shell/node 调用时。
(globalThis as { __piWebContainerFactory?: WebContainerFactory }).__piWebContainerFactory =
  loadWebContainerRuntime;

/**
 * QuickJS/codemode 接线点（OA-GAP-Q2，reaudit §Q2）。
 *
 * 用上游 pi-codemode 的 portable Inline 沙箱（官方明示无需 Node 内建、可在
 * 浏览器调用线程运行）：动态 import 只在本工厂被调时拉 chunk，wasm 经
 * Vite `?url` 同源资产首次取用时 fetch + WebAssembly.compile（不用
 * instantiateStreaming，故不依赖资产 MIME）。脚本能力面与 Pi codemode 一致
 * （纯计算 + console/text/return，无 fs/network/process，见 codemode.md）；
 * 本仓既有 isRestrictedJs 门仍在 backend 层先行拒绝 require/fetch 等显式面。
 * 结果映射：output 的 text 项逐项回 stdout，value 原样返回给 backend，
 * 脚本失败抛 `kind: message` 由 backend 层收成结构化结果。沙箱单例复用
 * （每次 execute 自带 VM），页面生命周期内不 close。
 */
let quickJsRuntimePromise: Promise<QuickJsRuntimeLike> | null = null;

const loadQuickJsRuntime: QuickJsFactory = () => {
  if (!quickJsRuntimePromise) {
    const load = (async (): Promise<QuickJsRuntimeLike> => {
      const { InlineCodemodeSandbox } = await import("@earendil-works/pi-codemode/portable");
      const response = await fetch(quickjsWasmUrl);
      if (!response.ok) {
        throw new Error(`QuickJS wasm 加载失败：HTTP ${response.status}（${quickjsWasmUrl}）`);
      }
      const wasm = await WebAssembly.compile(await response.arrayBuffer());
      const sandbox = new InlineCodemodeSandbox({ wasm });
      return {
        async evalCode(code: string, options?: {
          timeoutMs?: number;
          stdout?: (line: string) => void;
          stderr?: (line: string) => void;
        }): Promise<unknown> {
          const result = await sandbox.execute(code, {
            ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          });
          for (const item of result.output) {
            if (item.type === "text") options?.stdout?.(`${item.text}\n`);
          }
          if (!result.ok) {
            throw new Error(`${result.error.kind}: ${result.error.message}`);
          }
          return result.value;
        },
      };
    })();
    quickJsRuntimePromise = load;
    load.catch(() => {
      if (quickJsRuntimePromise === load) quickJsRuntimePromise = null;
    });
  }
  return quickJsRuntimePromise;
};

// QuickJsFactory 赋值点：backends.ts 的 defaultQuickJsFactory()
// 读 globalThis.__piQuickJsFactory；沙箱懒启动在首次 codemode 调用时。
(globalThis as { __piQuickJsFactory?: QuickJsFactory }).__piQuickJsFactory = loadQuickJsRuntime;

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
