/**
 * Wave 3 App shell composition.
 *
 * Mounts the Wave 1 UI (Composer, SessionTree, TaskPanel, Approval,
 * DiffPreview, Terminal) and the Wave 2 surfaces (CronPanel with the in-tab
 * ticker, budget/gate status, MCP tool registry) into one React tree.
 *
 * Everything here is pure frontend: WebContainer/Pyodide/QuickJS only (the
 * execution backend is injected, never a server sandbox), and MCP is reached
 * exclusively through the Worker Streamable-HTTP proxy. Session state lives in
 * `SessionManager` (a pi-style JSONL tree), tasks in `TaskStore`, schedules in
 * `CronStore` — all with in-memory persistence for this shell.
 *
 * The built asset is intentionally NOT referenced by `public/index.html`; the
 * live bundle keeps running until the switch is approved.
 *
 * Ownership: App shell (Wave 3).
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ChangeEvent, ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";

import { createExecutionBackends } from "../execution/backends.ts";
import { routeTerminalCommand } from "../execution/terminalRoute.ts";
import { createPyodideWorkerBackend, type PyodideWorkerFactory } from "../execution/pyodide-worker.ts";
import { createToolLoop, type ToolLoop } from "../agent/toolLoop.ts";
import {
  compactSessionBeforePrompt,
  createStreamFnSummaryGenerator,
  runGenerationTurn,
} from "../agent/turn.ts";
import {
  assembleGenerationTools,
  withTaskToolGuide,
} from "../agent/generationTools.ts";
import { AgentQueues } from "../agent/queues.ts";
import { TaskStore, createMemoryTaskPersistence } from "../agent/taskStore.ts";
import type { TranscriptMessage } from "../compaction/entries.ts";
import type { CompactionSettings } from "../compaction/settings.ts";
import { CronStore, createMemoryCronPersistence, type CreateScheduleInput } from "../cron/schedules.ts";
import { createCronTicker, type CronTicker } from "../cron/wake.ts";
import { Budget, type BudgetSnapshot } from "../execution/budget.ts";
import { lookupModel, makePriceCost, type CatalogSnapshot } from "../providers/catalog.ts";
import { createGatewayStreamFn } from "../providers/gateway-stream.ts";
import { resolveProviderCredential } from "../providers/credential.ts";
import { CredentialResolutionError } from "../execution/host-credentials.ts";
import {
  describeCredentialFailure,
  type CredentialGuide,
} from "./credential-guide.ts";
import type { VaultOpenRequest } from "../ui/VaultUnlockPanel.tsx";
import type { CredentialResolver, SecretSource } from "../execution/host-credentials.ts";
import { resolveEntrySecretSource } from "./entry-secret-source.ts";
import { attemptUsageId, UsageLedger } from "../providers/metering.ts";
import {
  attachSubagentUsageRecorder,
  createSubagentUsageSink,
  subagentRunFromResult,
  type SubagentUsageSink,
} from "../providers/subagentUsage.ts";
import { createProviderRegistry, type ProviderRegistry } from "../providers/registry.ts";
import {
  catalogMeta,
  catalogSnapshot,
  loadSettings,
  chatModelOptions,
  modelOptions,
  normalizeThinkingLevel,
  persistSettingsKeyToVault,
  saveSettings,
  thinkingLevelOptions,
  type AppSettings,
  type AppThinkingLevel,
  type SettingsSaveResult,
  type SettingsMigrationResult,
} from "../providers/settings.ts";
import { applyComposerModelPreset, COMPOSER_MODEL_PRESETS, composerModelChipLabel, composerModelLabel } from "../providers/composerModels.ts";
import {
  clampMenuBox,
  placeModelMenu,
  type ModelMenuPlacement,
} from "../providers/modelMenuPlacement.ts";
import {
  buildModelGroups,
  entryMatchesQuery,
  filterModelGroups,
  MODEL_FAVORITE_STORAGE_KEY,
  MODEL_RECENT_LIMIT,
  MODEL_RECENT_STORAGE_KEY,
  pickerEntryKey,
  pickerStorage,
  pushRecent,
  readKeyList,
  resolveEntryKeys,
  sectionGroups,
  writeKeyList,
  type PickerEntry,
} from "../providers/modelPicker.ts";
import { SessionManager } from "../session/manager.ts";
import {
  downloadSessionExport,
  forkSessionAt,
  navigateSessionTo,
  parseSessionImport,
  readSessionFileText,
  serializeSessionExport,
} from "../session/sessionActions.ts";
import { Approval, ApprovalController, approvalBeforeToolCall } from "../ui/Approval.tsx";
import { BudgetGate } from "../ui/BudgetGate.tsx";
import { VaultUnlockPanel } from "../ui/VaultUnlockPanel.tsx";
import { ErrorToast } from "../ui/ErrorToast.tsx";
import { TranscriptError } from "../ui/TranscriptError.tsx";
import { toUserFacingError, type UserFacingError } from "./error-toast-copy.ts";
import {
  loadDismissedFailures,
  resolveStoredFailure,
  saveDismissedFailures,
  withDismissedFailure,
} from "./error-plain.ts";
import { Composer } from "../ui/Composer.tsx";
import { CronPanel } from "../ui/CronPanel.tsx";
import { DiffPreview, type FileChange } from "../ui/DiffPreview.tsx";
import { McpToolsPanel } from "../ui/McpToolsPanel.tsx";
import { GlobalSearch, useGlobalSearchShortcut } from "../ui/GlobalSearch.tsx";
import { ThemeToggle, useOaTheme } from "../ui/ThemeToggle.tsx";
import { OA_THEME_CSS } from "../ui/theme.ts";
import { SessionTree } from "../ui/SessionTree.tsx";
import { loadDevMode, saveDevMode } from "./dev-mode.ts";
import { SnapshotVaultPanel, type SnapshotBackend } from "../ui/SnapshotStoragePanel.tsx";
import type { AsyncSnapshotStorage } from "../execution/snapshot-storage-async.ts";
import type { VaultSession, VaultSessionSnapshot } from "../execution/vault-session.ts";
import { TaskPanel } from "../ui/TaskPanel.tsx";
import { Terminal, TerminalBuffer, runCommandToBuffer } from "../ui/Terminal.tsx";
import {
  loadRightPanelPreference,
  resolveRightPanelOpen,
  saveRightPanelPreference,
} from "./ui-prefs.ts";
import type { ExecutionBackend, ExecutionBackendKind } from "../contracts/execution-backend.ts";
import type { Tool } from "../contracts/tool.ts";
import type { VFS } from "../contracts/vfs.ts";
import { applyProposedFileChanges, createFileTools, isReadOnlyFileTool, isWriteFileTool } from "../tools/fileTools.ts";
import { READ_ONLY_BANNER, type WriterLease } from "../vfs/sync.ts";
import type { McpToolSource } from "../tools/mcpTools.ts";
import { activeSecretValues } from "../execution/secret-redaction.ts";
import { combineTools } from "../tools/mcpTools.ts";
import { McpToolRegistry } from "./mcp-registry.ts";
import { SessionStore, formatRelativeTime, titleFromPrompt, type SessionSummary, type StoredSession } from "./sessionStore.ts";
import { createSessionHistory, type SessionHistoryStore } from "./session-history.ts";
import {
  createSessionHistoryGateway,
  restoreSessionManager,
  type HistoryListSnapshot,
  type SessionHistoryGateway,
} from "./session-history-wiring.ts";
import { buildSearchDocuments, type SearchDocument } from "./globalSearch.ts";

export interface Wave3AppOptions {
  systemPrompt?: string;
  /** Pure-frontend backend (WebContainer / Pyodide / QuickJS). None → command echo. */
  executionBackend?: ExecutionBackend;
  /** Browser-only backends exposed to model tool calls, keyed by contract kind. */
  executionBackends?: Partial<Record<ExecutionBackendKind, ExecutionBackend>>;
  /** Host-owned VFS used by ToolLoop for OPFS overflow (optional). */
  vfs?: VFS;
  /**
   * Q3 file tools: true = always wire them (memory VFS fallback when OPFS is
   * unavailable); false = never; undefined = wire when a vfs is injected or
   * OPFS is available in this browser, otherwise leave the tool surface as-is.
   */
  enableFileTools?: boolean;
  /** Single-writer lease for the workspace VFS; readOnly=true rejects writes. */
  vfsWriterLease?: WriterLease;
  /** Post-write lint/test gate options for ToolLoop (optional). */
  lintTest?: ConstructorParameters<typeof ToolLoop>[0]["lintTest"];
  /** Files whose diffs the agent proposed; rendered for accept/reject review. */
  proposedChanges?: FileChange[];
  /** Connected MCP clients (Streamable HTTP through the Worker proxy). */
  mcpSources?: McpToolSource[];
  /** Fail-closed default: write tools stay hidden unless explicitly allowlisted. */
  mcpReadOnlyMode?: boolean;
  mcpAllowWriteTools?: string[];
  /** Optional resolver injection; absent means the unchanged env default. */
  credentialResolver?: CredentialResolver;
  /** Optional vault entry name; does not change env-mode values. */
  credentialKey?: string;
  /**
   * S3 wiring: host-injected snapshot storage. Absent means the panel keeps its
   * current default (plain IDB) — the pre-wiring behaviour, unchanged.
   */
  snapshotStorage?: AsyncSnapshotStorage | null;
  /** Declared snapshot backend; only "vault+async" enables the locked surface. */
  snapshotBackend?: SnapshotBackend;
  /** Host-owned vault session; the unlock panel and this shell share it. */
  vaultSession?: VaultSession;
  budgetLimits?: ConstructorParameters<typeof Budget>[0];
  /**
   * Stored per-session id to reuse on restore (from the session JSONL header).
   * Omitted for a brand-new session, which generates a fresh UUID.
   */
  opencodeSessionId?: string;
  /**
   * Host-provided subagent runtime (`window.__piSub`-shaped: `run`/`runMany`).
   * When present — or when the host page already published `__piSubRuntime` /
   * `__piSub` on globalThis — finished runs are folded into the session usage
   * ledger under `subagent:<id>:<seq>` (P1-2 residual D2). Absent → no-op.
   */
  subagentRuntime?: object;
  /**
   * Q4 compaction host override: settings for the pre-turn entry checkpoint
   * and the live turn's in-loop checkpoints. Absent = Pi defaults resolved
   * per model (`resolveCompactionSettings`).
   */
  compactionSettings?: CompactionSettings;
  /** Q4: context-window override (host/test seam); absent = model window. */
  compactionContextWindow?: number;
}

export interface Wave3Services {
  manager: SessionManager;
  /** Stable per-session id sent as x-opencode-session on every proxy request. */
  opencodeSessionId: string;
  queues: AgentQueues<AgentMessage>;
  taskStore: TaskStore;
  cronStore: CronStore;
  ticker: CronTicker;
  budget: Budget;
  approvals: ApprovalController;
  terminal: TerminalBuffer;
  mcp: McpToolRegistry;
  proposedChanges: FileChange[];
  /** Browser-side provider registry — built only from providers/* subpaths. */
  registry: ProviderRegistry;
  /** Optional credential resolver injected by the host (vault mode only). */
  credentialResolver?: CredentialResolver;
  credentialKey?: string;
  /** S3 wiring: snapshot storage/backend + shared vault session (vault mode only). */
  snapshotStorage?: AsyncSnapshotStorage | null;
  snapshotBackend?: SnapshotBackend;
  vaultSession?: VaultSession;
  /** models.dev snapshot (vendored, never fetched at runtime). */
  catalog: CatalogSnapshot;
  catalogAsOf: string;
  /** Frozen usage/cost ledger fed by every Pi assistant message. */
  usage: UsageLedger;
  /** Delegated runs recorded into `usage` as `subagent:<id>:<seq>` entries. */
  recordSubagentUsage?: SubagentUsageSink;
  /** True when a host subagent runtime was found and wrapped at boot. */
  subagentRuntimeAttached?: boolean;
  systemPrompt: string;
  runCommand?: (command: string, buffer: TerminalBuffer) => Promise<void>;
  /** Tool-call loop bound to the injected browser backends and this session's budget. */
  toolLoop?: ToolLoop;
  /** A4 R-a: outcome of the legacy-plaintext settings migration on load. */
  settingsMigration?: SettingsMigrationResult;
  /**
   * Contract tools declared to the generation turn, assembled live on every
   * read (OA-GAP-Q1 dynamic registry): ToolLoop `execute` (when a browser
   * backend exists) + Q3 file tools (when a VFS is wired, part of the base
   * set) + goal-ledger task tools + the MCP registry's current tools. Kept
   * as a getter so existing hosts reading `generationTools` observe servers
   * connected/refreshed/removed after startup.
   */
  generationTools: Tool[];
  /** Assemble the generation tools for `sessionId` (default: creation session). */
  getGenerationTools(sessionId?: string): Tool[];
  /** Q3: the six VFS file tools when wired, else empty. */
  fileTools: Tool[];
  /** Effective workspace VFS (injected, OPFS, or explicit memory fallback). */
  vfs?: VFS;
  vfsKind?: "injected" | "opfs" | "memory";
  /** True when another tab holds the writer lease; writes are rejected EROFS. */
  vfsReadOnly?: boolean;
  releaseVfsLease?: () => Promise<void>;
  /**
   * Q4 compaction settings override (absent = Pi defaults per model).
   */
  compactionSettings?: CompactionSettings;
  /** Q4 context-window override (absent = model window at generation time). */
  compactionContextWindow?: number;
}

/** Stable identity for "no vault session injected" (SSR + client agree). */
const UNAVAILABLE_VAULT_SNAPSHOT = Object.freeze({
  status: "unavailable",
  source: "none",
}) as unknown as VaultSessionSnapshot;

const SYSTEM_PROMPT =
  "You are the one-agent assistant. Sessions are a JSONL tree; tools run in a browser sandbox only " +
  "(WebContainer for shell/Node, Pyodide for Python, QuickJS for restricted JS) or through the Worker MCP proxy. " +
  "A runtime that is unavailable (for example WebContainer without cross-origin isolation) returns a structured " +
  "EBACKEND error; nothing executes server-side.";

const userMessage = (text: string): AgentMessage =>
  ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }) as AgentMessage;

export async function createWave3Services(options: Wave3AppOptions = {}): Promise<Wave3Services> {
  // One stable id per session, sent as x-opencode-session. The SessionManager
  // header is the JSONL persistence channel for session metadata
  // (toJsonl/fromJsonl round-trip): a restored session reuses its stored id,
  // a new session generates a fresh UUID.
  const opencodeSessionId = options.opencodeSessionId ?? globalThis.crypto.randomUUID();
  const manager = SessionManager.inMemory({
    systemPrompt: options.systemPrompt ?? SYSTEM_PROMPT,
    header: { opencodeSessionId },
  });
  // No seeded assistant text and no demo metadata entries: a fresh app starts
  // with an honest empty session. Every tree node must come from a real event.

  const queues = new AgentQueues<AgentMessage>();
  const taskStore = await TaskStore.open({ persistence: createMemoryTaskPersistence() });
  const cronStore = await CronStore.open({ persistence: createMemoryCronPersistence() });
  const ticker = createCronTicker(cronStore, {
    queues: { followUp: (message: string) => queues.followUp(userMessage(message)) },
    tasks: taskStore,
  });
  const budget = new Budget(options.budgetLimits ?? {});
  const registry = createProviderRegistry();
  const catalog = catalogSnapshot();
  const catalogAsOf = catalogMeta().fetchDate;
  const usage = new UsageLedger();
  const initialSettingsMigration: { result?: SettingsMigrationResult } = {};
  const initialSettings = loadSettings(undefined, undefined, {
    onMigration: (result) => {
      initialSettingsMigration.result = result;
    },
  });
  usage.setActiveModel(initialSettings.provider, initialSettings.modelId);
  // P1-2 residual (postmerge D2): the subagent sink/attach pair was test-only
  // because no app entry wired it. Create the sink over this session's ledger
  // (catalog pricing for the boot model) and wrap any host subagent runtime
  // that is actually present; metering failures never break boot/delegation.
  const recordSubagentUsage: SubagentUsageSink = createSubagentUsageSink({
    ledger: usage,
    provider: initialSettings.provider,
    model: initialSettings.modelId,
    priceCost: makePriceCost(catalog, initialSettings.provider, initialSettings.modelId, {}),
  });
  const subagentRuntimeCandidate =
    options.subagentRuntime ??
    (globalThis as { __piSubRuntime?: object; __piSub?: object }).__piSubRuntime ??
    (globalThis as { __piSub?: object }).__piSub;
  let subagentRuntimeAttached = false;
  if (subagentRuntimeCandidate && typeof subagentRuntimeCandidate === "object") {
    try {
      attachSubagentUsageRecorder(subagentRuntimeCandidate, recordSubagentUsage);
      subagentRuntimeAttached = true;
    } catch {
      subagentRuntimeAttached = false;
    }
  }
  const approvals = new ApprovalController({ mode: "ask" });
  const terminal = new TerminalBuffer();
  terminal.pushLine("system", "Wave 3 shell ready · MCP via Worker (Streamable HTTP) · sandbox = WebContainer/Pyodide/QuickJS (浏览器内)");

  const mcp = new McpToolRegistry({
    readOnlyMode: options.mcpReadOnlyMode ?? true,
    allowWriteTools: options.mcpAllowWriteTools ?? [],
  });
  if (options.mcpSources?.length) await mcp.addSources(options.mcpSources);

  // Q3 workspace VFS + file tools. Precedence: host-injected vfs, then OPFS
  // when this browser offers it, then (only on explicit enableFileTools) an
  // in-session memory VFS. With none of those the generation surface is left
  // byte-identical to before Q3 — no fake file tools. The same effective VFS
  // is handed to ToolLoop below, so overflow spill and file tools share the
  // one host-owned writer; `vfs.sync()` at tool boundaries is the flush line.
  const proposedChanges: FileChange[] = [...(options.proposedChanges ?? [])];
  let effectiveVfs: VFS | undefined = options.vfs;
  let vfsKind: Wave3Services["vfsKind"] = options.vfs ? "injected" : undefined;
  let vfsLease: WriterLease | undefined = options.vfsWriterLease;
  const fileToolsWanted = options.enableFileTools !== false;
  if (!effectiveVfs && fileToolsWanted) {
    try {
      const { createOpfsBackend, opfsSupported } = await import("../vfs/opfs.ts");
      if (opfsSupported()) {
        const { Vfs } = await import("../vfs/vfs.ts");
        effectiveVfs = new Vfs(await createOpfsBackend());
        vfsKind = "opfs";
        if (!vfsLease) {
          const { acquireWriterLease } = await import("../vfs/sync.ts");
          vfsLease = await acquireWriterLease("oa.workspace.writer");
        }
        terminal.pushLine("system", "工作区 VFS 已接入 OPFS（文件工具 read/list/grep/find/write/edit 可用）");
      }
    } catch {
      effectiveVfs = undefined;
      vfsKind = undefined;
    }
  }
  if (!effectiveVfs && options.enableFileTools === true) {
    const [{ MemoryBackend }, { Vfs }] = await Promise.all([
      import("../vfs/adapters.ts"),
      import("../vfs/vfs.ts"),
    ]);
    effectiveVfs = new Vfs(new MemoryBackend());
    vfsKind = "memory";
    terminal.pushLine("system", "文件工具使用内存 VFS（当前环境无 OPFS；刷新页面后工作区文件不保留）");
  }
  const leaseForFileTools = vfsLease;
  const fileTools: Tool[] =
    effectiveVfs && fileToolsWanted
      ? createFileTools({
          vfs: effectiveVfs,
          isReadOnly: () => leaseForFileTools?.readOnly ?? false,
          approveWrite: ({ path, toolName, preview }) =>
            approvals.request({ kind: "write", target: path, toolName, preview }),
          onProposeChange: (change) => {
            proposedChanges.push(change);
          },
        })
      : [];
  // One backend is enough for manual terminal commands; model tool calls need
  // all three browser runtimes, created lazily from host-injected factories.
  // An injected map replaces the defaults (used by tests / host overrides).
  const backends: Partial<Record<ExecutionBackendKind, ExecutionBackend>> =
    options.executionBackends && Object.keys(options.executionBackends).length > 0
      ? { ...options.executionBackends }
      : createExecutionBackends();
  // 工具面 python 必须跑在 Worker 里的 Pyodide：主线程 Pyodide 的超时只能「设置
  // 定时器」，而 CPU 密集的 Python 会阻塞事件循环，定时器永不触发（既不超时也不
  // 返回）。浏览器注入了 __piPyodideWorkerFactory（main.tsx）时，用 Worker 后端
  // 替换同 kind 的主线程后端；没有 Worker 的宿主（node 测试）保持原样。
  const pyodideWorkerFactory = (globalThis as { __piPyodideWorkerFactory?: PyodideWorkerFactory })
    .__piPyodideWorkerFactory;
  if (pyodideWorkerFactory) backends.pyodide = createPyodideWorkerBackend({ factory: pyodideWorkerFactory });
  if (options.executionBackend && !(options.executionBackend.kind === "pyodide" && pyodideWorkerFactory)) {
    backends[options.executionBackend.kind] = options.executionBackend;
  }

  // Terminal dispatch (OA-GAP-Q2): route each typed line to its browser
  // backend instead of sending everything to the single injected backend.
  // A routed kind with no registered backend falls back to the injected
  // executionBackend; with neither, the line is reported, never faked.
  const runCommand =
    options.executionBackend ||
    (options.executionBackends && Object.keys(options.executionBackends).length > 0)
      ? async (command: string, buffer: TerminalBuffer) => {
          const route = routeTerminalCommand(command);
          const fallback = options.executionBackend
            ? (backends[options.executionBackend!.kind] ?? options.executionBackend!)
            : undefined;
          const backend = backends[route.kind] ?? fallback;
          if (!backend) {
            buffer.pushLine("command", `$ ${command}`);
            buffer.pushLine("system", `（未接入 ${route.kind} 执行后端：命令未执行）`);
            return;
          }
          buffer.pushLine("system", `route → ${route.kind}/${route.language}`);
          await runCommandToBuffer(backend, route.command, buffer);
        }
      : undefined;
  if (Object.keys(backends).length > 0) budget.start();
  const toolLoop = Object.keys(backends).length > 0
    ? createToolLoop({
        backends,
        budget,
        ...(effectiveVfs ? { vfs: effectiveVfs } : {}),
        ...(options.lintTest ? { lintTest: options.lintTest } : {}),
        onEvent: (event) => {
          switch (event.type) {
            case "route":
              terminal.pushLine("system", `tool ${event.toolCallId} → ${event.kind}/${event.language}`);
              break;
            case "route-error":
              terminal.pushLine("stderr", `tool ${event.toolCallId} route error: ${event.code}`);
              break;
            case "budget-denied":
              terminal.pushLine("stderr", `tool ${event.toolCallId} budget denied (${event.dimension ?? "budget"})`);
              break;
            case "overflow":
              if (event.path) terminal.pushLine("system", `tool output overflow → ${event.path}`);
              break;
            case "lint-gate":
              terminal.pushLine("system", `lint/test gate ${event.ok ? "PASS" : "FAIL"} (${event.toolCallId})`);
              break;
          }
        },
      })
    : undefined;
  // OA-GAP-Q1: generation tools are assembled from live sources, not pinned
  // here. Base = ToolLoop `execute` (browser backends only) + Q3 file tools
  // (OA-GAPQ3-MERGEPREP resolution per Q1 mergeprep section 3.2: fileTools
  // join the base set, so assembleGenerationTools' first-name-wins dedup
  // keeps them ahead of task/MCP sources on any name collision); task tools
  // bind to this shell's TaskStore; MCP tools are read from the registry on
  // every assembly so late connections / tool-list changes / removals take
  // effect from the next request (Pi dynamic tool loading semantics).
  // OA-MCP-P8: read `agentTools()` so exposure (`direct` only) gates which
  // MCP tools reach the model, including the resource tools; the read-only
  // hard gate still lives in the registry.
  const baseGenerationTools: Tool[] = [...(toolLoop ? [toolLoop.asTool()] : []), ...fileTools];
  const getGenerationTools = (sessionId?: string): Tool[] =>
    assembleGenerationTools(
      {
        baseTools: baseGenerationTools,
        taskStore,
        sessionId: opencodeSessionId,
        getMcpTools: () => mcp.agentTools(),
      },
      sessionId,
    );

  return {
    manager,
    opencodeSessionId,
    queues,
    taskStore,
    cronStore,
    ticker,
    budget,
    approvals,
    terminal,
    mcp,
    proposedChanges,
    registry,
    ...(options.credentialResolver ? { credentialResolver: options.credentialResolver } : {}),
    ...(options.credentialKey ? { credentialKey: options.credentialKey } : {}),
    ...(options.snapshotStorage ? { snapshotStorage: options.snapshotStorage } : {}),
    ...(options.snapshotBackend ? { snapshotBackend: options.snapshotBackend } : {}),
    ...(options.vaultSession ? { vaultSession: options.vaultSession } : {}),
    catalog,
    catalogAsOf,
    usage,
    recordSubagentUsage,
    subagentRuntimeAttached,
    systemPrompt: options.systemPrompt ?? SYSTEM_PROMPT,
    ...(runCommand ? { runCommand } : {}),
    ...(toolLoop ? { toolLoop } : {}),
    ...(initialSettingsMigration.result ? { settingsMigration: initialSettingsMigration.result } : {}),
  get generationTools(): Tool[] {
    return getGenerationTools();
  },
  getGenerationTools,
  fileTools,
  ...(effectiveVfs ? { vfs: effectiveVfs } : {}),
  ...(vfsKind ? { vfsKind } : {}),
  ...(vfsLease ? { vfsReadOnly: vfsLease.readOnly, releaseVfsLease: () => vfsLease!.release() } : {}),
  ...(options.compactionSettings ? { compactionSettings: options.compactionSettings } : {}),
  ...(options.compactionContextWindow ? { compactionContextWindow: options.compactionContextWindow } : {}),
  };
}

export interface Wave3AppProps {
  services: Wave3Services;
  /**
   * 开发者模式的初始值。不传 = 读 localStorage（默认关闭）；显式传值给
   * 无 DOM 的 SSR 渲染 / 测试一个确定的起点。用户在设置里切换后以状态为准。
   */
  devMode?: boolean;
}

interface GenerationState {
  phase: "idle" | "streaming" | "done" | "error" | "stopped";
  text: string;
  status: string;
  model: string;
  firstTokenMs: number | null;
  totalMs: number | null;
  usage: { input: number; output: number; cost: number; costSource: string };
}

const idleGeneration = (): GenerationState => ({
  phase: "idle",
  text: "",
  status: "未发起生成",
  model: "",
  firstTokenMs: null,
  totalMs: null,
  usage: { input: 0, output: 0, cost: 0, costSource: "none" },
});

/** Never surface key material in the UI, terminal, or evidence. */
function safeError(error: unknown, apiKey: string): string {
  let message = error instanceof Error ? error.message : String(error);
  if (apiKey) message = message.split(apiKey).join("[redacted]");
  return message.slice(0, 300) || "未知错误";
}

function toolResultText(value: unknown): string {
  const content = (value as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function assistantText(message: AgentMessage | undefined): string {
  if (!message || message.role !== "assistant") return "";
  return (message.content as Array<{ type?: string; text?: string }>)
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("");
}

/** A fenced block rendered as a real code card, never as literal ``` text. */
export function CodeCard({ language, code }: { language: string; code: string }): ReactElement {
  const [feedback, setFeedback] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(code);
      setFeedback(navigator.clipboard ? "copied" : "failed");
    } catch {
      setFeedback("failed");
    }
    window.setTimeout(() => setFeedback("idle"), 1600);
  };
  return (
    <section className="oa-code-card" data-testid="code-block" data-language={language}>
      <header className="oa-code-head">
        <code className="oa-code-lang">{language}</code>
        <button type="button" data-testid="code-copy" className="oa-code-copy" onClick={() => void copy()}>
          {feedback === "copied" ? "✓ 已复制" : feedback === "failed" ? "复制失败" : "复制代码"}
        </button>
      </header>
      <pre className="oa-code-pre"><code>{code}</code></pre>
    </section>
  );
}

/** One icon set for the whole shell: no mixed text glyphs. */
type AppIconName = "menu" | "close" | "plus" | "search" | "panel" | "chevron" | "spark" | "trash" | "download" | "upload" | "more";
const APP_ICON_PATHS: Record<AppIconName, ReactElement> = {
  menu: <><path d="M4 6h16" /><path d="M4 12h16" /><path d="M4 18h16" /></>,
  close: <><path d="M6 6l12 12" /><path d="M18 6L6 18" /></>,
  plus: <><path d="M12 5v14" /><path d="M5 12h14" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="M16.5 16.5L21 21" /></>,
  panel: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>,
  chevron: <path d="M6 9l6 6 6-6" />,
  spark: <><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" /><path d="M18 16l.7 2.3L21 19l-2.3.7L18 22l-.7-2.3L15 19l2.3-.7z" /></>,
  trash: <><path d="M4 7h16" /><path d="M9 7V4h6v3" /><path d="M6 7l1 13h10l1-13" /></>,
  download: <><path d="M12 3v12" /><path d="M7 11l5 5 5-5" /><path d="M4 20h16" /></>,
  upload: <><path d="M12 20V8" /><path d="M7 12l5-5 5 5" /><path d="M4 4h16" /></>,
  more: <><circle cx="5.5" cy="12" r="1.3" /><circle cx="12" cy="12" r="1.3" /><circle cx="18.5" cy="12" r="1.3" /></>,
};
/**
 * The empty state is one hint + one concrete example. Clicking the example seeds
 * the composer, replacing the old three-step onboarding cards (they repeated
 * entries that already exist in the sidebar / right panel / composer).
 */
export const EMPTY_STATE_EXAMPLE = "读一下这个仓库的构建脚本，告诉我它是怎么打包的。";

function AppIcon({ name, size = 18 }: { name: AppIconName; size?: number }): ReactElement {
  return (
    <svg className="oa-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {APP_ICON_PATHS[name]}
    </svg>
  );
}

export function Wave3App({ services, devMode: devModeInitial }: Wave3AppProps): ReactElement {
  const { queues, taskStore, cronStore, ticker, budget, approvals, terminal, mcp } = services;
  // The deployment's *actual* secret source, resolved with the same order as
  // the app entry (window → build flag → process.env → vault default). It only
  // selects the correct VAULT-UNAVAILABLE banner/hint copy; it never switches
  // the wiring. An injected resolver still wins below (it is vault-only).
  const deploymentSecretSource: SecretSource = (() => {
    try {
      return resolveEntrySecretSource();
    } catch {
      return "vault";
    }
  })();
  const sessionStoreRef = useRef<SessionStore | undefined>(undefined);
  if (!sessionStoreRef.current) sessionStoreRef.current = new SessionStore();
  const sessionStore = sessionStoreRef.current;
  // Durable mirror: IndexedDB per-session records, localStorage fallback.
  const historyRef = useRef<SessionHistoryStore | undefined>(undefined);
  if (!historyRef.current) historyRef.current = createSessionHistory();
  const history = historyRef.current;
  // ⑤ the three user-facing entry points (list/restore/delete) live in the
  // gateway so a durable-only session is listed, restorable and really deleted;
  // the decoder is the same SessionManager the rest of the shell uses, so a
  // restore result is validated against the real parser, not a JSON line count.
  const gatewayRef = useRef<SessionHistoryGateway | undefined>(undefined);
  if (!gatewayRef.current) {
    gatewayRef.current = createSessionHistoryGateway({
      history,
      sessions: sessionStore,
      decode: (jsonl) => {
        const parsed = SessionManager.fromJsonl(jsonl, services.systemPrompt);
        const header = parsed.header as { opencodeSessionId?: unknown } | undefined;
        const sessionId = typeof header?.opencodeSessionId === "string" ? header.opencodeSessionId : undefined;
        return { entries: parsed.entries.length, ...(sessionId ? { sessionId } : {}) };
      },
    });
  }
  const gateway = gatewayRef.current;
  const [manager, setManager] = useState(services.manager);
  const [activeSessionId, setActiveSessionId] = useState(services.opencodeSessionId);
  const [sessions, setSessions] = useState<SessionSummary[]>(() => sessionStore.list());
  const [budgetSnapshot, setBudgetSnapshot] = useState<BudgetSnapshot>(() => budget.snapshot());
  const [sessionRev, setSessionRev] = useState(0);
  /** OA-GAP-Q6: last session-import failure, rendered in the sidebar (file-picker path). */
  const [sessionImportError, setSessionImportError] = useState<string | null>(null);
  const sessionImportInputRef = useRef<HTMLInputElement | null>(null);
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  /** Non-null after a settings write failed: rendered as a persistent alert (V12b). */
  const [settingsSaveError, setSettingsSaveError] = useState<SettingsSaveResult | null>(null);
  /**
   * OA-VAULT-KEYFIX: last apiKey value known to have landed in the vault entry
   * (null = none known this session). Dedupes the per-keystroke save path and
   * lets the generation path complete a pending write exactly once. Holds no
   * key material beyond what `settings` state already holds.
   */
  const vaultPersistedKeyRef = useRef<string | null>(null);
  /** A4 R-d′: the mirror's last failed write, read on every render (setSessions
   *  and setSessionRev re-render right after the failing call, so no new
   *  subscription machinery is needed). */
  const sessionWriteState = sessionStore.getWriteState();
  /** A4 R-a: a failed legacy-plaintext rewrite, captured during service start. */
  const settingsMigration = services.settingsMigration;
  const [generation, setGeneration] = useState<GenerationState>(idleGeneration);
  /**
   * OA-VAULT-FLOW: the single place a credential failure is reported. Rendered
   * once, next to the composer, in Chinese and with the button that fixes it —
   * never duplicated into the transcript + status line as raw English.
   */
  const [credentialGuide, setCredentialGuide] = useState<CredentialGuide | null>(null);
  /** Host-driven "jump into the vault form" request (panel open, one click). */
  const [vaultOpenRequest, setVaultOpenRequest] = useState<VaultOpenRequest | null>(null);
  const vaultSeqRef = useRef(0);
  const vaultDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const [usageSnapshot, setUsageSnapshot] = useState(() => services.usage.snapshot());
  const busyRef = useRef(false);
  const subagentFallbackSeq = useRef(0);
  // Q4: real generation-running flag driving Composer's steer/follow-up
  // surface (was hardcoded false, making the queue UI unreachable).
  const [isRunning, setIsRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // OBS-1 Stop/Retry (3432): the last failed generation request in this
  // session, kept so the Retry entry can re-send the identical prompt with
  // its original prior context. Cleared when a turn succeeds or is stopped.
  const [lastFailedGeneration, setLastFailedGeneration] = useState<{
    text: string;
    sessionId: string;
    prior: AgentMessage[];
  } | null>(null);
  const stopCurrentRef = useRef<(() => void) | null>(null);
  // OA-ERROR-TOAST-V2: one compact, user-dismissible error toast replaces the
  // old full-width error strip. The raw status stays in `generation.status`
  // for retry/debug; only the Chinese copy is rendered visibly.
  const [errorToast, setErrorToast] = useState<UserFacingError | null>(null);
  // OA-ERROR-PLAIN: transcript failures are dismissible; closed ids persist on
  // this browser so a dismissed historical error never pops back.
  const [dismissedFailures, setDismissedFailures] = useState<string[]>(() => loadDismissedFailures());
  const dismissFailureEntry = useCallback((id: string) => {
    setDismissedFailures((current) => {
      const next = withDismissedFailure(current, id);
      saveDismissedFailures(next);
      return next;
    });
  }, []);

  // S3 wiring (B4/B9): the host owns the vault session; subscribe so the
  // snapshot panel re-reads on lock transitions. No session → unavailable.
  const vaultSession = services.vaultSession;
  const subscribeVault = useCallback(
    (listener: () => void) => (vaultSession ? vaultSession.subscribe(listener) : () => {}),
    [vaultSession],
  );
  const vaultRead = useCallback(
    () => vaultSession?.snapshot() ?? UNAVAILABLE_VAULT_SNAPSHOT,
    [vaultSession],
  );
  const vaultSnapshot = useSyncExternalStore(subscribeVault, vaultRead, vaultRead);
  const vaultStatus = vaultSession ? vaultSnapshot.status : "unavailable";

  // R11: the shell owns the injected session and disposes it exactly once.
  useEffect(() => {
    if (!vaultSession) return;
    return () => vaultSession.dispose();
  }, [vaultSession]);

  // OA-VAULT-FLOW (2026-12-14): in vault mode a locked vault blocks sending.
  // That is a fact of the credential path, so the UI states it up front instead
  // of calling the panel "optional".
  const vaultResolver = services.credentialResolver;
  const vaultRequired = Boolean(vaultResolver && vaultResolver.source === "vault" && vaultResolver.locked);
  const vaultSummaryLabel = deploymentSecretSource === "env"
    ? "本机密钥（环境变量）"
    : !vaultResolver
      ? "本机密钥（未接入）"
      : vaultStatus === "unlocked"
        ? "本机密钥（已解锁）"
        : "本机密钥（发送前需解锁）";

  /**
   * Land the user in the vault form that unblocks sending: open the sidebar
   * details (and the narrow-screen drawer), then hand the panel an open request.
   */
  const openVaultPanel = useCallback((panel: "unlock" | "init") => {
    vaultSeqRef.current += 1;
    setVaultOpenRequest({ panel, seq: vaultSeqRef.current });
    setDrawerOpen(true);
    const details = vaultDetailsRef.current;
    if (details) {
      details.open = true;
      details.scrollIntoView({ block: "nearest" });
    }
  }, []);

  /**
   * One report path for credential failures. Returns false for anything else,
   * so the caller's existing (redacted) error handling stays untouched.
   * The action is refined by probing the vault: an empty vault offers
   * "设置金库", an existing one "解锁金库".
   */
  const reportCredentialFailure = useCallback(async (error: unknown): Promise<boolean> => {
    const guide = describeCredentialFailure(error);
    if (!guide) return false;
    let action = guide.action;
    if (action === "unlock") {
      if (!services.credentialResolver) action = null;
      else if (vaultSession) {
        try {
          if ((await vaultSession.probeInitialization()) === "empty") action = "init";
        } catch {
          // Probe failure keeps the conservative unlock path.
        }
      }
    }
    setCredentialGuide({ ...guide, action });
    return true;
  }, [services.credentialResolver, vaultSession]);

  // A successful unlock makes the guidance obsolete — but it is the only
  // pointer back to the failed request, so it flips to a "可以重试" state
  // instead of vanishing. The next send clears it.

  // OA-ERROR-TOAST-V2: a new turn (or a successful one) retires the old toast;
  // the error phase itself keeps it until the user closes it or acts on it.
  useEffect(() => {
    if (generation.phase !== "error") setErrorToast(null);
  }, [generation.phase]);

  /** Panel props come straight from host injection (B3); no new default. */
  const snapshotSource = useMemo(() => {
    if (services.snapshotStorage === undefined) return {};
    const locked = vaultSession ? vaultStatus !== "unlocked" : services.snapshotBackend === "vault+async";
    return { storage: services.snapshotStorage, backend: services.snapshotBackend, locked };
  }, [services.snapshotStorage, services.snapshotBackend, vaultSession, vaultStatus]);

  const subscribeApprovals = useCallback((listener: () => void) => approvals.subscribe(listener), [approvals]);
  const approvalSnapshot = useSyncExternalStore(
    subscribeApprovals,
    useCallback(() => approvals.snapshot(), [approvals]),
    useCallback(() => approvals.snapshot(), [approvals]),
  );

  const subscribeMcp = useCallback((listener: () => void) => mcp.subscribe(listener), [mcp]);
  const mcpVersion = useCallback(() => mcp.exposed.length * 1000 + mcp.failures.length, [mcp]);
  useSyncExternalStore(subscribeMcp, mcpVersion, mcpVersion);

  useEffect(() => {
    const handle = setInterval(() => setBudgetSnapshot(budget.snapshot()), 1000);
    return () => clearInterval(handle);
  }, [budget]);

  const applySettings = (next: AppSettings, options?: { apiKeyExplicit?: boolean }) => {
    const saved = saveSettings(next);
    // V12b: a failed write must be visible, not silently swallowed. A later
    // successful write clears the notice; the in-memory value always applies
    // (fail-open), and the notice never carries key material.
    setSettingsSaveError(saved.ok ? null : saved);
    // OA-VAULT-KEYFIX: in vault mode the sink write above is invisible to the
    // provider call site (it reads only the vault entry), so land the same
    // value through the resolver's `put` face — the same face vault
    // initialization uses for the verifier. Env mode is a no-op inside the
    // helper. A failure is loud, never a silent env downgrade.
    // OA-GAP-Q5 eviction fix: after a reload the in-memory apiKey is "" by
    // design (memory-only contract) while the real key sits in the vault
    // entry, and `vaultPersistedKeyRef` is still null. A settings patch that
    // does not touch the key field (thinking level, model, base URL, …)
    // therefore carries "" without the operator clearing anything — landing
    // it would overwrite the vault entry and the next generation would fail
    // UNKNOWN_KEY. Only an explicit apiKey patch (the panel key input,
    // including an explicit clear to "", whose overwrite semantics are the
    // K4 contract) or a non-empty new key may write through to the vault;
    // a carried empty value from a non-key patch never evicts the entry.
    // The generation path still heals a non-empty unlanded key before
    // resolving, and `persistSettingsKeyToVault` itself is unchanged.
    const vaultResolver = services.credentialResolver;
    if (
      vaultResolver?.source === "vault" &&
      typeof vaultResolver.put === "function" &&
      next.apiKey !== vaultPersistedKeyRef.current &&
      (options?.apiKeyExplicit || next.apiKey)
    ) {
      const writtenKey = next.apiKey;
      void persistSettingsKeyToVault(next, vaultResolver, services.credentialKey).then((vaultSaved) => {
        if (vaultSaved.ok) {
          vaultPersistedKeyRef.current = writtenKey;
          setSettingsSaveError((current) =>
            current?.code === "VAULT_KEY_WRITE_FAILED" ? null : current,
          );
        } else {
          setSettingsSaveError(vaultSaved);
        }
      });
    }
    const modelChanged =
      next.provider !== settings.provider || next.modelId !== settings.modelId;
    if (modelChanged) {
      // Wave 6 wiring: a model switch re-scopes both stores. The budget takes
      // the selected model's catalog output ceiling; the usage ledger switches
      // to reporting only that model's *recorded* spend (never synthetic usage).
      const model = lookupModel(services.catalog, next.provider, next.modelId);
      if (model && model.maxTokens > 0) {
        services.budget.extend({ maxTokens: model.maxTokens });
        setBudgetSnapshot(services.budget.snapshot());
      }
      setUsageSnapshot(services.usage.setActiveModel(next.provider, next.modelId));
    }
    setSettings(next);
    setSavedFlash(true);
    window.setTimeout(() => setSavedFlash(false), 1400);
  };

  const updateSettings = (patch: Partial<AppSettings>) => {
    applySettings(
      { ...settings, ...patch },
      { apiKeyExplicit: Object.prototype.hasOwnProperty.call(patch, "apiKey") },
    );
  };

  /** Persist the live manager as the one JSONL record the sidebar reads. */
  const saveActiveSession = (title?: string) => {
    const previous = sessionStore.get(activeSessionId);
    const resolvedTitle = title ?? previous?.title ?? "未命名会话";
    const record = {
      id: activeSessionId,
      opencodeSessionId: activeSessionId,
      title: resolvedTitle,
      updatedAt: Date.now(),
      // OA-GAP-Q6: export serializer carries the current leaf in the header
      // so a persisted navigate/fork restores to the same leaf, not the
      // last entry in flat order.
      jsonl: serializeSessionExport(manager, { title: resolvedTitle }),
    };
    setSessions(sessionStore.save(record));
    sessionStore.writeActiveId(activeSessionId);
    // Durable layer is best-effort by contract: a failed IDB write must never
    // break the turn that produced it. The whitelist is every value in the
    // session secret sink (provider key + all MCP auth headers), not just the
    // provider key.
    void history.save(record, { secrets: activeSecretValues() });
  };

  const appendTranscript = (message: TranscriptMessage, title?: string) => {
    manager.appendMessage(message);
    saveActiveSession(title);
    setSessionRev((value) => value + 1);
  };

  /**
   * Fresh manager + session id.
   *
   * `persist` also lists it in the sidebar/history (＋新建任务 does that).
   * `persist: false` is the honest "vacuum" after deleting the last session:
   * the pane is empty, no row is created, no toast fires. The first real turn
   * still persists through `saveActiveSession`, so nothing is lost.
   */
  const resetSessionWorkspace = (options: { persist: boolean; notify: boolean }) => {
    abortRef.current?.abort();
    busyRef.current = false;
    setIsRunning(false);
    const id = globalThis.crypto?.randomUUID?.() ?? `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const fresh = SessionManager.inMemory({
      systemPrompt: services.systemPrompt,
      header: { opencodeSessionId: id },
    });
    fresh.append({
      type: "custom",
      id: globalThis.crypto?.randomUUID?.() ?? `custom-${Date.now()}`,
      parentId: null,
      customType: "session.created",
      data: { sessionId: id },
      timestamp: new Date().toISOString(),
    });
    setManager(fresh);
    setActiveSessionId(id);
    // Even in vacuum the active id must move off the deleted one, or the next
    // save would resurrect it under the same id.
    sessionStore.writeActiveId(id);
    if (options.persist) {
      const record = {
        id,
        opencodeSessionId: id,
        title: "未命名会话",
        updatedAt: Date.now(),
        jsonl: serializeSessionExport(fresh, { title: "未命名会话" }),
      };
      setSessions(sessionStore.save(record));
      void history.save(record, { secrets: activeSecretValues() });
    }
    // `persist: false` leaves the sidebar list alone: the caller has already
    // replaced it with the post-delete snapshot (empty when nothing is left).
    setGeneration(idleGeneration());
    setLastFailedGeneration(null);
    setSessionRev((value) => value + 1);
    setPlusOpen(false);
    setDrawerOpen(false);
    if (options.notify) notify("已新建任务");
    window.setTimeout(() => document.getElementById("composer-input")?.focus(), 0);
  };

  /** ＋新建任务: a fresh manager + session id, not a cosmetic focus change. */
  const startNewSession = () => resetSessionWorkspace({ persist: true, notify: true });

  /** Apply one validated record to the live manager (shared by sync + durable paths). */
  const openSessionRecord = (record: { opencodeSessionId?: string; id: string; jsonl: string }) => {
    abortRef.current?.abort();
    busyRef.current = false;
    setIsRunning(false);
    // Header-preserving restore: the helper re-attaches the typeless header
    // line (and falls back to the record id), so the next save never writes
    // a session with no opencodeSessionId in its payload (see
    // `restoreSessionManager`; since OA-GAP-Q6 `fromJsonl` also retains it).
    const restored = restoreSessionManager(record.jsonl, services.systemPrompt, record.opencodeSessionId || record.id);
    setManager(restored);
    setActiveSessionId(record.opencodeSessionId || record.id);
    sessionStore.writeActiveId(record.opencodeSessionId || record.id);
    setGeneration(idleGeneration());
    setLastFailedGeneration(null);
    setSessionRev((value) => value + 1);
    setDrawerOpen(false);
  };

  /**
   * Clicking a real recent task restores its JSONL instead of showing a fake
   * list item. The mirror is tried first (same-page, synchronous); when the row
   * came from the durable layer only, the gateway fetches it from IndexedDB and
   * the restore happens instead of the click silently doing nothing.
   */
  const openRecentSession = (id: string) => {
    const mirrored = sessionStore.get(id);
    if (mirrored) {
      openSessionRecord(mirrored);
      return;
    }
    void (async () => {
      const result = await gateway.restore(id);
      if (!result.ok || !result.record) {
        setSessions(sessionStore.list());
        terminal.pushLine("system", `未能恢复会话：${result.reason ?? "NOT_FOUND"}`);
        return;
      }
      setSessions(sessionStore.list());
      openSessionRecord(result.record);
    })();
  };

  /** Re-read the sidebar from both layers (durable ∪ mirror); used on drawer open. */
  const refreshHistory = async (): Promise<HistoryListSnapshot | undefined> => {
    try {
      const snapshot = await gateway.list();
      setSessions(snapshot.summaries);
      setSessionRev((value) => value + 1);
      return snapshot;
    } catch {
      return undefined;
    }
  };

  /**
   * Restore history on mount: hydrate the durable IndexedDB records into the
   * synchronous SessionStore, then reopen the session that was active before
   * the refresh. Both steps are best-effort — a parse/storage failure leaves an
   * honest empty shell instead of a white screen.
   */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const snapshot = await gateway.list();
        if (cancelled) return;
        const bootActiveId = sessionStore.readActiveId();
        // The shell auto-creates a session at boot. Register it once so the
        // sidebar can never say "no sessions" while the main pane has one.
        if ((!bootActiveId || bootActiveId === activeSessionId) &&
            !snapshot.summaries.some((record) => record.id === activeSessionId)) {
          const record = {
            id: activeSessionId,
            opencodeSessionId: activeSessionId,
            title: "未命名会话",
            updatedAt: Date.now(),
            jsonl: serializeSessionExport(manager, { title: "未命名会话" }),
          };
          // Mirror-only: the sidebar must show the pane's session, but an empty
          // unnamed boot session must not enter the durable history layer — it
          // would add one dead record per fresh visit. The first real turn (or
          // 新建任务) persists it durably through saveActiveSession.
          sessionStore.save(record);
        }
        setSessions(sessionStore.list().length > 0 ? sessionStore.list() : snapshot.summaries);
        if (snapshot.corrupt.length > 0) {
          terminal.pushLine("system", `历史中有 ${snapshot.corrupt.length} 条记录无法读取，已隔离。`);
        }
        const lastId = sessionStore.readActiveId();
        if (cancelled || !lastId || lastId === activeSessionId) return;
        const restored = await gateway.restore(lastId);
        if (cancelled) return;
        if (!restored.ok || !restored.record) {
          terminal.pushLine("system", `上次会话未能恢复：${restored.reason ?? "NOT_FOUND"}`);
          return;
        }
        setSessions(sessionStore.list());
        openSessionRecord(restored.record);
      } catch {
        // Never bubble storage failures into render; the empty state is honest.
      }
    })();
    return () => {
      cancelled = true;
    };
    // Mount-only: activeSessionId at mount is the freshly generated id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * OA-DELETE-CONFIRM: put a just-deleted record back into both layers.
   *
   * Only called from the undo action on the delete toast, i.e. after the
   * gateway has already finished deleting the id, so the write cannot be
   * erased by an in-flight delete. The original `updatedAt` is kept, so the
   * row returns to the same place in the list.
   */
  const restoreDeletedSession = (record: StoredSession, wasActive: boolean) => {
    setSessions(sessionStore.save(record));
    setSessionRev((value) => value + 1);
    void history.save(record, { secrets: activeSecretValues() });
    notify(`已恢复会话「${record.title}」`);
    if (wasActive) openSessionRecord(record);
  };

  /**
   * Delete one stored session and fall back to a fresh one.
   *
   * The gateway removes the mirror row and awaits the durable delete; if the
   * durable layer keeps the record, the row is restored and the failure is
   * reported — a deletion the next reload undoes is worse than a visible error.
   *
   * OA-DELETE-CONFIRM: the row is captured before it is removed and the
   * success path offers a 6s undo toast, so a mis-click is recoverable without
   * a blocking dialog. A delete whose bytes could not be captured is refused
   * (row restored) rather than done irreversibly.
   */
  const deleteSession = (id: string) => {
    const mirrored = sessionStore.get(id);
    const title = mirrored?.title ?? sessions.find((session) => session.id === id)?.title ?? "该会话";
    const wasActive = id === activeSessionId;
    // Optimistic row removal only: the store record must stay readable until
    // `gateway.delete` resolves, otherwise a mirror-only row (the boot session)
    // looks like NOT_FOUND to the gateway and the undo toast never fires.
    setSessions(sessions.filter((session) => session.id !== id));
    setSessionRev((value) => value + 1);
    void (async () => {
      const captured = mirrored ?? (await gateway.restore(id)).record;
      if (!captured) {
        setSessions(sessionStore.list());
        setSessionRev((value) => value + 1);
        terminal.pushLine("system", `未能读取会话「${title}」的内容，已取消删除。`);
        return;
      }
      const result = await gateway.delete(id);
      setSessions(result.summaries);
      setSessionRev((value) => value + 1);
      if (!result.ok) {
        if (result.reason === "DELETE_FAILED") {
          terminal.pushLine("system", "删除失败：持久化层未删除该会话，列表条目已恢复（刷新后仍会存在）。");
        } else if (result.reason === "NOT_FOUND") {
          terminal.pushLine("system", "该会话已不存在。");
        }
        return;
      }
      notify(
        `已删除会话「${title}」`,
        { label: "撤销", run: () => restoreDeletedSession(captured, wasActive) },
        6000,
      );
      if (id !== activeSessionId) return;
      // Deleting the open session never creates a replacement row: land on an
      // existing session, or on an honest empty workspace (no toast either way).
      const next = result.summaries[0];
      if (next) openRecentSession(next.id);
      else resetSessionWorkspace({ persist: false, notify: false });
    })();
  };

  // OA-GAP-Q6 session actions: SessionTree navigate/fork + JSONL export/import.
  // All pure frontend (Blob download / file picker); no gateway route is hit.
  // Mutating actions refuse while a generation is streaming, when the leaf
  // is owned by the in-flight turn.
  const handleTreeNavigate = (entryId: string) => {
    if (busyRef.current) {
      terminal.pushLine("system", "生成进行中，无法跳转会话树；请等待当前回合结束或先停止生成。");
      return;
    }
    const result = navigateSessionTo(manager, entryId);
    if (!result.ok) {
      terminal.pushLine("system", `跳转失败：${result.error.message}`);
      return;
    }
    saveActiveSession();
    setSessionRev((value) => value + 1);
    terminal.pushLine("system", `已跳转到条目 ${entryId.slice(0, 8)}，后续写入从这里继续分支。`);
  };

  const handleTreeFork = (entryId: string) => {
    if (busyRef.current) {
      terminal.pushLine("system", "生成进行中，无法 fork 会话树；请等待当前回合结束或先停止生成。");
      return;
    }
    const result = forkSessionAt(manager, entryId);
    if (!result.ok) {
      terminal.pushLine("system", `fork 失败：${result.error.message}`);
      return;
    }
    saveActiveSession();
    setSessionRev((value) => value + 1);
    terminal.pushLine("system", `已在条目 ${entryId.slice(0, 8)} fork 新分支，原分支摘要已记录为边界。`);
  };

  const exportSessionRow = (session: SessionSummary) => {
    let targetManager: SessionManager | undefined;
    if (session.id === activeSessionId) {
      targetManager = manager;
    } else {
      const record = sessionStore.get(session.id);
      if (record) targetManager = SessionManager.fromJsonl(record.jsonl, services.systemPrompt);
    }
    if (!targetManager || targetManager.entries.length === 0) {
      terminal.pushLine("system", `导出失败：「${session.title}」不在本机镜像中或没有条目，无法读取内容。`);
      return;
    }
    const result = downloadSessionExport(targetManager, { title: session.title });
    if (result.ok) {
      terminal.pushLine("system", `已导出会话「${session.title}」为 ${result.filename}。`);
    } else {
      terminal.pushLine("system", `导出失败：${result.error.message}`);
    }
  };

  const adoptImportedJsonl = (jsonl: string) => {
    if (busyRef.current) {
      setSessionImportError("导入失败：生成进行中，无法导入会话；请等待当前回合结束或先停止生成。");
      return;
    }
    const parsed = parseSessionImport(jsonl, services.systemPrompt);
    if (!parsed.ok) {
      // Structured failure; the current session is untouched (parsing built
      // a throwaway candidate, never adopted).
      setSessionImportError(`导入失败：${parsed.error.message}`);
      terminal.pushLine("system", `导入失败：${parsed.error.message}`);
      return;
    }
    abortRef.current?.abort();
    busyRef.current = false;
    const candidateId =
      parsed.sessionId && !sessionStore.get(parsed.sessionId) ? parsed.sessionId : undefined;
    const id =
      candidateId ??
      (globalThis.crypto?.randomUUID?.() ?? `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const title = parsed.title ?? "导入的会话";
    const imported = SessionManager.inMemory({
      systemPrompt: services.systemPrompt,
      entries: parsed.manager.entries,
      header: { opencodeSessionId: id, title },
      leafId: parsed.manager.leafId,
    });
    const record = {
      id,
      opencodeSessionId: id,
      title,
      updatedAt: Date.now(),
      jsonl: serializeSessionExport(imported, { title }),
    };
    setSessions(sessionStore.save(record));
    sessionStore.writeActiveId(id);
    void history.save(record, { secrets: activeSecretValues() });
    setManager(imported);
    setActiveSessionId(id);
    setGeneration(idleGeneration());
    setLastFailedGeneration(null);
    setSessionImportError(null);
    setSessionRev((value) => value + 1);
    setDrawerOpen(false);
    terminal.pushLine("system", `已导入会话「${title}」（${parsed.entries} 条）。`);
  };

  const onSessionImportFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset so picking the same file again still fires a change next time.
    event.target.value = "";
    if (!file) return;
    setSessionImportError(null);
    void (async () => {
      let text: string;
      try {
        text = await readSessionFileText(file);
      } catch {
        setSessionImportError("导入失败：读取文件失败。");
        terminal.pushLine("system", "导入失败：读取文件失败。");
        return;
      }
      adoptImportedJsonl(text);
    })();
  };

  const onSend = async (
    text: string,
    options?: { appendUser?: boolean; priorOverride?: AgentMessage[] },
  ) => {
    const user = userMessage(text);
    const appendUser = options?.appendUser !== false;
    if (!appendUser && busyRef.current) return;
    if (appendUser) {
      const existing = sessionStore.get(activeSessionId);
      const title =
        !existing || existing.title === "未命名会话" ? titleFromPrompt(text) : undefined;
      appendTranscript(
        { role: "user", content: [{ type: "text", text }], timestamp: new Date().toISOString() },
        title,
      );
      terminal.pushLine("system", `user ▸ ${text}`);
      budget.recordTokens(Math.ceil(text.length / 4));
      setBudgetSnapshot(budget.snapshot());
    } else {
      terminal.pushLine("system", `retry ▸ ${text}`);
    }
    // Snapshot the exact prior context this request runs with, before any
    // failure transcript entries are appended. Retry reuses this snapshot so
    // it re-sends the same request instead of re-reading a transcript that
    // now also contains the failure record.
    const turnPrior = (options?.priorOverride ??
      (appendUser ? (manager.transcript().slice(0, -1) as AgentMessage[]) : manager.transcript())) as AgentMessage[];
    const rememberFailed = () =>
      setLastFailedGeneration({ text, sessionId: activeSessionId, prior: turnPrior });

    // OA-VAULT-FLOW: a locked vault makes `resolveProviderCredential` fail
    // closed for every send. Intercept it here, before the provider call, so
    // the only thing shown is one Chinese guidance line with the way in (the
    // typed message stays in the transcript, so nothing is lost). The check
    // reads the resolver live, so an unlock made through the panel is honoured
    // even when the host injected no VaultSession to subscribe to.
    const sendResolver = services.credentialResolver;
    if (sendResolver && sendResolver.source === "vault" && sendResolver.locked) {
      setGeneration(idleGeneration());
      rememberFailed();
      await reportCredentialFailure(new CredentialResolutionError("VAULT_LOCKED"));
      return;
    }
    setCredentialGuide(null);

    if (busyRef.current) {
      // Q4: a running turn no longer swallows input into a dead-end note.
      // The user message is already appended above (durable transcript);
      // enqueue the same message as steering so the loop injects it at the
      // next turn boundary. (Composer normally queues directly and never
      // reaches onSend while running; this is the programmatic-entry guard.
      // No failed-generation record: the queued message will be delivered,
      // so a Retry resend would duplicate it.)
      queues.steer(user);
      terminal.pushLine("system", `steer ▸ ${text}`);
      setGeneration((current) => ({
        ...current,
        status: "生成进行中，输入已排队（steering），将于下一回合边界送达模型。",
      }));
      return;
    }

    let active = { ...settings, baseUrl: settings.baseUrl.replace(/\/$/, "") };
    const label = `${active.provider}/${active.modelId}`;
    const startedAt = Date.now();
    const turnId = `wave6-${startedAt}-${Math.random().toString(36).slice(2, 8)}`;
    setGeneration({
      phase: "streaming",
      text: "",
      status: active.apiKey.trim() ? "等待首 token…" : "未配置 API key",
      model: label,
      firstTokenMs: null,
      totalMs: null,
      usage: { input: 0, output: 0, cost: 0, costSource: "none" },
    });

    // Provider call-site adoption (14C3, kept across the beautify refactor): default
    // env mode returns the settings key verbatim; vault mode is fail-closed and
    // never falls back to env.
    // OA-VAULT-KEYFIX: complete a not-yet-landed vault write for the current
    // in-memory key before resolving, so save-then-generate cannot race the
    // async put. This writes only — the value returned below still comes
    // exclusively from the vault entry (or the env rollback), never from the
    // sink, and a locked/corrupt vault still fails closed at resolve.
    const generationResolver = services.credentialResolver;
    if (
      generationResolver?.source === "vault" &&
      typeof generationResolver.put === "function" &&
      active.apiKey &&
      active.apiKey !== vaultPersistedKeyRef.current
    ) {
      const healSaved = await persistSettingsKeyToVault(
        active,
        generationResolver,
        services.credentialKey,
      );
      if (healSaved.ok) vaultPersistedKeyRef.current = active.apiKey;
    }
    try {
      active = {
        ...active,
        apiKey: await resolveProviderCredential({
          legacyApiKey: active.apiKey,
          ...(services.credentialKey ? { credentialKey: services.credentialKey } : {}),
          ...(services.credentialResolver ? { resolver: services.credentialResolver } : {}),
        }),
      };
    } catch (error) {
      rememberFailed();
      setGeneration(idleGeneration());
      if (await reportCredentialFailure(error)) return;
      const message = safeError(error, active.apiKey);
      // OA-ERROR-TOAST-V2: a credential/vault failure is user-actionable, so
      // it is shown once as Chinese copy + unlock/settings entry instead of the
      // raw English resolver text. Send/retry mechanics are unchanged.
      const failure = toUserFacingError(message);
      appendTranscript({
        role: "assistant",
        content: [{ type: "text", text: `生成失败：${failure.message}` }],
        timestamp: new Date().toISOString(),
      });
      setGeneration((current) => ({ ...current, phase: "error", status: failure.message, totalMs: Date.now() - startedAt }));
      setErrorToast(failure);
      rememberFailed();
      return;
    }

    if (!active.apiKey.trim()) {
      const note = "未配置 API key 或网关地址，请在「模型与网关」填写。";
      appendTranscript({ role: "assistant", content: [{ type: "text", text: note }], timestamp: new Date().toISOString() });
      setGeneration((current) => ({ ...current, phase: "error", status: note, totalMs: Date.now() - startedAt }));
      rememberFailed();
      return;
    }

    busyRef.current = true;
    setIsRunning(true);
    const controller = new AbortController();
    abortRef.current = controller;
    let prior = turnPrior;
    let streamText = "";
    let firstTokenMs: number | null = null;
    let providerError = "";
    // Dedicated Stop (OBS-1/3432 gap 2): only a turn the user explicitly
    // stopped takes the stopped path below. Aborts caused by switching or
    // creating a session keep their previous behaviour and are not relabelled.
    let stopRequested = false;
    let stoppedPersisted = false;
    const requestStop = () => {
      stopRequested = true;
      controller.abort();
    };
    stopCurrentRef.current = requestStop;
    const persistStoppedPartial = () => {
      if (stoppedPersisted) return;
      stoppedPersisted = true;
      stopCurrentRef.current = null;
      setLastFailedGeneration(null);
      const partial = streamText;
      appendTranscript({
        role: "assistant",
        content: [
          {
            type: "text",
            text: partial.trim() ? partial : "生成已停止（尚无已生成文本）。",
          },
        ],
        timestamp: new Date().toISOString(),
      });
      terminal.pushLine("system", "生成已停止：已生成的部分文本已保存到会话。");
      setGeneration((current) => ({
        ...current,
        phase: "stopped",
        text: partial || current.text,
        status: "已停止生成（部分文本已保存到会话）",
        firstTokenMs,
        totalMs: Date.now() - startedAt,
      }));
    };

    const handleEvent = (event: AgentEvent) => {
      if (event.type === "tool_execution_start") {
        terminal.pushLine("command", `$ tool ${event.toolName} ${JSON.stringify(event.args)}`);
      }
      if (event.type === "tool_execution_end") {
        const output = safeError(toolResultText(event.result), active.apiKey).slice(0, 500);
        terminal.pushLine(event.isError ? "stderr" : "stdout", `[tool:${event.toolName}] ${output || (event.isError ? "failed" : "ok")}`);
        // P1-2 residual (D2): a delegated subagent's spend lives on its own
        // child messages / `details.subagent` record, never in this turn's
        // assistant usage. Offer the result to the subagent sink so it lands
        // as `subagent:<id>:<seq>` in the same ledger (no-op without usage).
        if (event.toolName === "subagent") {
          try {
            subagentFallbackSeq.current += 1;
            const run = subagentRunFromResult(event.result, `legacy-sub-${subagentFallbackSeq.current}`);
            if (run && services.recordSubagentUsage?.({ ...run, turnId })) {
              setUsageSnapshot(services.usage.snapshot());
            }
          } catch {
            // Metering must never break the generation path.
          }
        }
      }
      if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        if (update.type === "text_delta" && update.delta) {
          if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
          streamText += update.delta;
          const observed = firstTokenMs;
          setGeneration((current) => ({ ...current, text: streamText, firstTokenMs: observed, status: "流式生成中…" }));
        }
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        const assistant = event.message;
        if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
          if (stopRequested) return;
          // Record only — do not persist a failure entry yet. The same run
          // may still recover (turn-level overflow compact-and-retry emits a
          // later successful message_end through this handler); a terminal
          // error is persisted exactly once by the catch below when the
          // post-run throw fires because no later success cleared this.
          providerError = safeError(assistant.errorMessage || `provider stopped: ${assistant.stopReason}`, active.apiKey);
          return;
        }
        // A successful assistant message supersedes any earlier error in
        // this run (latest outcome wins): clear the recorded error so an
        // overflow-recovered turn settles done instead of throwing on the
        // first attempt's failure at the post-run check.
        providerError = "";
        const mapped = services.usage.recordPi({
          usageId: attemptUsageId(turnId, 1),
          kind: "turn",
          turnId,
          provider: active.provider,
          model: active.modelId,
          attempt: 1,
          piUsage: assistant.usage,
          priceCost: makePriceCost(services.catalog, active.provider, active.modelId, {}),
        });
        setUsageSnapshot(services.usage.snapshot());
        budget.recordTokens(assistant.usage?.output ?? 0);
        setBudgetSnapshot(budget.snapshot());
        setGeneration((current) => ({
          ...current,
          usage: {
            input: mapped.usage.input,
            output: mapped.usage.output,
            cost: mapped.usage.cost,
            costSource: mapped.costSource,
          },
        }));
      }
    };

    try {
      const provider = services.registry.models.getProvider(active.provider);
      if (!provider) throw new Error(`provider ${active.provider} 未注册`);
      const model = services.registry.getModel(active.provider, active.modelId);
      if (!model) throw new Error(`model ${label} 不在注册表中`);
      const streamFn = createGatewayStreamFn(provider, active, undefined, undefined, activeSessionId);
      // Q4: one gateway-backed summary generator shared by the pre-turn
      // entry checkpoint and the turn's in-loop checkpoints — summaries go
      // through the same Worker /api/proxy streamFn as generation, never a
      // direct provider call and never a new server surface.
      const summaryGenerate = createStreamFnSummaryGenerator(streamFn, model);
      const modelContextWindow =
        (model as { contextWindow?: number }).contextWindow ||
        lookupModel(services.catalog, active.provider, active.modelId)?.contextWindow ||
        128000;
      const modelMaxOutputTokens =
        (model as { maxTokens?: number }).maxTokens || 8192;
      // Q4 pre-turn entry compaction (new user prompts only; Retry keeps its
      // identical prior-context snapshot by SR contract). On success a real
      // `compaction` entry lands in SessionManager + persisted JSONL, and
      // the turn runs over summary + kept tail. Fail-open: a summary error
      // leaves the original transcript untouched and the turn proceeds.
      if (appendUser) {
        try {
          const compacted = await compactSessionBeforePrompt(manager, {
            generate: summaryGenerate,
            contextWindow: services.compactionContextWindow ?? modelContextWindow,
            maxOutputTokens: modelMaxOutputTokens,
            signal: controller.signal,
            modelKey: `${active.provider}/${active.modelId}`,
            ...(services.compactionSettings ? { settings: services.compactionSettings } : {}),
          });
          if (compacted) {
            terminal.pushLine(
              "system",
              `上下文已压缩（compaction ${compacted.entry.id}）：${compacted.tokensBefore} → ${compacted.tokensAfter} tokens`,
            );
            saveActiveSession();
            setSessionRev((value) => value + 1);
            // Rebuilt transcript ends with the just-appended user prompt
            // inside the kept tail; excluding it keeps the snapshot shape
            // (prior + prompt) the turn expects.
            prior = manager.transcript().slice(0, -1) as AgentMessage[];
            setGeneration((current) => ({ ...current, status: "上下文已压缩，生成中…" }));
          }
        } catch (error) {
          if (stopRequested) throw error;
          terminal.pushLine("stderr", `压缩失败，已按原上下文继续：${safeError(error, active.apiKey)}`);
        }
      }
      // OA-GAP-Q1: assemble from live sources for the session active at send
      // time; `getTools` lets `runGenerationTurn` refresh the declared set
      // at prepareNextTurn boundaries if the MCP registry changes mid-run.
      const turnTools = services.getGenerationTools(activeSessionId);
      const guidedSystemPrompt = withTaskToolGuide(services.systemPrompt, turnTools);
      // The session transcript carries its own leading system message (from
      // `manager.transcript()`), which `runGenerationTurn` keeps verbatim;
      // apply the same active-tool guidance to that copy after Q4 entry
      // compaction has rewritten `prior`.
      const turnPriorWithGuide = prior.map((message, index) =>
        index === 0 && message.role === "system" && typeof message.content === "string"
          ? { ...message, content: withTaskToolGuide(message.content, turnTools) }
          : message,
      );
      const produced = await runGenerationTurn({
        model,
        systemPrompt: guidedSystemPrompt,
        messages: turnPriorWithGuide,
        prompt: user,
        apiKey: active.apiKey,
        streamFn,
        signal: controller.signal,
        onEvent: handleEvent,
        tools: turnTools,
        getTools: () => services.getGenerationTools(activeSessionId),
        // OA-GAP-Q5: the persisted selection travels with the turn; pi-ai
        // clamps it inside turn.ts and any fallback is surfaced, not silent.
        thinkingLevel: active.thinkingLevel,
        onThinkingLevelResolved: (resolution) => {
          const note = `思考级别不可用：所选模型不支持 ${resolution.requested}，已回落为 ${resolution.resolved}。`;
          terminal.pushLine("system", note);
          setGeneration((current) => ({ ...current, status: note }));
        },
        // Real ask-mode gate: no tool executes before the human decides.
        // Q3 file tools skip this layer: reads are approval-free by design
        // and write/edit ask once inside their own execute (single prompt).
        beforeToolCall: approvalBeforeToolCall(approvals, undefined, {
          skipTool: (name) => isReadOnlyFileTool(name) || isWriteFileTool(name),
        }),
        // Q4 live orchestration: shared queues (Composer chips + cron
        // follow-ups drain at Pi boundaries) and compaction checkpoints
        // (pre-turn / prepareNextTurn / overflow-recovery, single retry).
        queues,
        compaction: {
          contextWindow: services.compactionContextWindow ?? modelContextWindow,
          maxOutputTokens: modelMaxOutputTokens,
          generate: summaryGenerate,
          ...(services.compactionSettings ? { settings: services.compactionSettings } : {}),
        },
        onCompaction: (outcome) => {
          terminal.pushLine(
            "system",
            `compaction（${outcome.mode}，${outcome.checkpoint}）：${outcome.tokensBefore} → ${outcome.tokensAfter} tokens`,
          );
        },
      });
      if (stopRequested) {
        const producedText = produced.map((message) => assistantText(message)).join("");
        if (producedText && !streamText) streamText = producedText;
        persistStoppedPartial();
        return;
      }
      if (providerError) throw new Error(providerError);
      const finalText = produced.map((message) => assistantText(message)).join("").trim();
      const textToShow = finalText || streamText.trim();
      if (!textToShow) throw new Error("模型返回空内容（没有可展示的生成文本）");
      appendTranscript({
        role: "assistant",
        content: [{ type: "text", text: textToShow }],
        timestamp: new Date().toISOString(),
      });
      setLastFailedGeneration(null);
      setGeneration((current) => ({
        ...current,
        phase: "done",
        text: textToShow,
        status: "生成完成",
        firstTokenMs,
        totalMs: Date.now() - startedAt,
      }));
    } catch (error) {
      if (stopRequested) {
        persistStoppedPartial();
        return;
      }
      const message = safeError(error, active.apiKey);
      const failure = toUserFacingError(message);
      appendTranscript({
        role: "assistant",
        content: [{ type: "text", text: `生成失败：${failure.message}` }],
        timestamp: new Date().toISOString(),
      });
      setGeneration((current) => ({ ...current, phase: "error", status: message, totalMs: Date.now() - startedAt }));
      setErrorToast(failure);
      rememberFailed();
    } finally {
      busyRef.current = false;
      setIsRunning(false);
      abortRef.current = null;
      if (stopCurrentRef.current === requestStop) stopCurrentRef.current = null;
    }
  };

  // OBS-1 Stop/Retry (3432): Stop aborts only the current turn (the turn
  // closure persists its partial text); Retry clears the failed-generation
  // record and re-sends the same prompt with its original prior context,
  // without appending a duplicate user message to the transcript.
  const stopGeneration = useCallback(() => {
    stopCurrentRef.current?.();
  }, []);
  const retryFailedGeneration = () => {
    const failed = lastFailedGeneration;
    if (!failed || failed.sessionId !== activeSessionId || busyRef.current) return;
    setLastFailedGeneration(null);
    setErrorToast(null);
    setGeneration((current) => ({ ...current, phase: "idle", status: "等待首 token…" }));
    void onSend(failed.text, { appendUser: false, priorOverride: failed.prior });
  };

  const onTerminal = async (command: string) => {
    if (!services.runCommand) {
      terminal.pushLine("system", "（未接入执行后端：mountWave3App 传入 executionBackend 后命令将真正执行）");
      return;
    }
    await services.runCommand(command, terminal);
    setBudgetSnapshot(budget.snapshot());
  };

  const onCreateSchedule = async (input: CreateScheduleInput) => {
    await cronStore.create(input);
  };

  const tools = mcp.exposed;

  // Readiness is computed before the layout state: the right panel's *default*
  // visibility depends on whether setup is already done (see `ui-prefs.ts`).
  const gatewayReady = settings.baseUrl.trim().length > 0;
  // A vault source can be callable without a VaultSession: hosts may inject a
  // credential resolver directly (no session/store wiring). Send must not be
  // gated shut in that deployment; fail-closed still applies — a locked
  // resolver or a non-vault source never counts as ready.
  const injectedVaultReady = Boolean(
    services.credentialResolver &&
    services.credentialResolver.source === "vault" &&
    !services.credentialResolver.locked,
  );
  const keyReady = Boolean(settings.apiKey.trim()) || vaultStatus === "unlocked" || injectedVaultReady || deploymentSecretSource === "env";
  const composerReady = gatewayReady && keyReady;
  const composerReason = !gatewayReady && !keyReady
    ? "未配置网关地址和 API key"
    : !gatewayReady ? "未配置网关地址" : "未配置 API key";
  // A disabled field must state why it is disabled; "Enter 发送" contradicted it.
  const composerBlockReason = !composerReady
    ? vaultRequired ? "先解锁金库后再发送" : composerReason
    : null;

  // Layout-only state. All service wiring above is untouched: the same
  // callbacks, stores and component props are simply projected into a
  // one-agent three-zone shell (sidebar / conversation / right panel).
  const [drawerOpen, setDrawerOpen] = useState(false);
  // The right panel starts collapsed on every screen: it is settings, not a
  // permanent third column. Only an explicit user toggle (stored preference)
  // opens it, and that choice is remembered.
  const [rightOpen, setRightOpen] = useState(() => {
    if (typeof window === "undefined") return false;
    return resolveRightPanelOpen(loadRightPanelPreference());
  });
  /** Every user-initiated toggle goes through here so the choice is remembered. */
  const setRightPanelOpen = useCallback((open: boolean) => {
    setRightOpen(open);
    saveRightPanelPreference(open);
  }, []);
  const [rightFull, setRightFull] = useState(false);
  // Sidebar overflow menu (`⋯`) and the per-row session menu: import/export and
  // destructive row actions live here instead of in the prime list area.
  const [sidebarMenuOpen, setSidebarMenuOpen] = useState(false);
  // The row menu opens inside the scrolling list, so it must know whether there
  // is room below the trigger (otherwise the last row's menu is clipped away).
  const [rowMenu, setRowMenu] = useState<{ id: string; dir: "up" | "down" } | null>(null);
  const rowMenuId = rowMenu?.id ?? null;
  // The empty state offers one concrete example; clicking it seeds the composer.
  const [composerSeed, setComposerSeed] = useState<{ text: string; nonce: number } | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  // 「去配置」lands in the one field that unblocks sending: open the panel, then
  // scroll/focus/highlight the API key input instead of leaving the user to
  // hunt for it.
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const [focusKeyRequest, setFocusKeyRequest] = useState(0);
  const [keyAttention, setKeyAttention] = useState(false);
  const focusApiKey = useCallback(() => {
    setRightPanelOpen(true);
    setFocusKeyRequest((value) => value + 1);
  }, [setRightPanelOpen]);
  useEffect(() => {
    if (focusKeyRequest === 0) return;
    const input = apiKeyInputRef.current;
    if (!input) return;
    input.scrollIntoView?.({ block: "nearest" });
    input.focus({ preventScroll: true });
    setKeyAttention(true);
    const timer = window.setTimeout(() => setKeyAttention(false), 1800);
    return () => window.clearTimeout(timer);
  }, [focusKeyRequest]);

  /** OA-ERROR-TOAST-V2: route the toast action to the one place that fixes it. */
  const onErrorToastAction = (action: "unlock-vault" | "settings" | "retry") => {
    if (action === "retry") {
      retryFailedGeneration();
      return;
    }
    setErrorToast(null);
    if (action === "settings") {
      focusApiKey();
      return;
    }
    // Vault panel lives in the sidebar bottom; open it (and the mobile drawer).
    setSidebarCollapsed(false);
    setDrawerOpen(true);
    const details = vaultDetailsRef.current;
    if (details) {
      details.open = true;
      details.scrollIntoView?.({ block: "center" });
    }
  };
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  // 开发者模式：默认关闭。关闭时 header 不显 session ID，侧栏不出会话树，
  // 右面板不渲染「详情」与「高级 / 调试」两块内部信息。
  const [devMode, setDevMode] = useState<boolean>(() => devModeInitial ?? loadDevMode());
  const [toast, setToast] = useState<{
    id: number;
    text: string;
    /** Optional single action (OA-DELETE-CONFIRM: undo a just-deleted session). */
    action?: { label: string; run: () => void };
  } | null>(null);
  const toastTimer = useRef<number | null>(null);
  const notify = useCallback((text: string, action?: { label: string; run: () => void }, ms = 1800) => {
    const id = Date.now();
    setToast({ id, text, ...(action ? { action } : {}) });
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast((current) => (current?.id === id ? null : current)), ms);
  }, []);
  // A toast timer must not outlive the shell (an unmounted React tree would
  // otherwise dispatch into a torn-down `window` when the 6s undo timer fires).
  useEffect(() => () => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
  }, []);
  // 开关即时生效；状态写进 localStorage（oa-dev-mode-v1），写失败时开关仍生效
  // 但明确告知「刷新后会回到默认关闭」——不静默假装已持久化。
  const toggleDevMode = () => {
    const next = !devMode;
    setDevMode(next);
    const persisted = saveDevMode(next);
    notify(
      next
        ? persisted ? "开发者模式已开启" : "开发者模式已开启（本地存储不可写，刷新后自动关闭）"
        : persisted ? "开发者模式已关闭" : "开发者模式已关闭（本地存储不可写，刷新后自动开启）",
    );
  };
  const [savedFlash, setSavedFlash] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [modelAnchor, setModelAnchor] = useState<ModelMenuPlacement | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({});
  const [recentModels, setRecentModels] = useState<string[]>(() => readKeyList(pickerStorage(), MODEL_RECENT_STORAGE_KEY));
  const [favoriteModels, setFavoriteModels] = useState<string[]>(() => readKeyList(pickerStorage(), MODEL_FAVORITE_STORAGE_KEY));
  const modelWrapRef = useRef<HTMLDivElement | null>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  const selectedKey = `${settings.provider}/${settings.modelId}`;
  const pickerOptions = modelOptions(services.catalog);
  // One picker: chat-capable models only, folded onto canonical model groups so
  // the same model is not listed once per provider/snapshot date (see
  // providers/modelPicker.ts). Variants stay reachable behind a disclosure.
  const modelGroups = useMemo(() => {
    const chatOptions = chatModelOptions(services.catalog);
    if (!chatOptions.some((option) => `${option.provider}/${option.id}` === selectedKey)) {
      chatOptions.unshift({ provider: settings.provider, id: settings.modelId, name: settings.modelId, label: selectedKey, price: "自定义" });
    }
    return buildModelGroups(chatOptions);
  }, [services.catalog, selectedKey, settings.provider, settings.modelId]);
  const modelSearching = modelQuery.trim().length > 0;
  const visibleModelGroups = useMemo(() => filterModelGroups(modelGroups, modelQuery), [modelGroups, modelQuery]);
  const modelSections = useMemo(() => {
    const sections = sectionGroups(visibleModelGroups);
    if (modelQuery.trim()) return sections;
    // Keep the active model at the top of its own section so the current
    // selection is never something the user has to scroll to find.
    return sections.map((section) => {
      const index = section.groups.findIndex((group) =>
        group.variants.some((variant) => pickerEntryKey(variant) === selectedKey),
      );
      if (index <= 0) return section;
      const groups = section.groups.slice();
      const [active] = groups.splice(index, 1);
      groups.unshift(active);
      return { ...section, groups };
    });
  }, [visibleModelGroups, modelQuery, selectedKey]);
  const recentEntries = useMemo(
    () => resolveEntryKeys(modelGroups, recentModels).filter((entry) => entryMatchesQuery(entry, modelQuery)).slice(0, MODEL_RECENT_LIMIT),
    [modelGroups, recentModels, modelQuery],
  );
  const favoriteEntries = useMemo(
    () => resolveEntryKeys(modelGroups, favoriteModels).filter((entry) => entryMatchesQuery(entry, modelQuery)),
    [modelGroups, favoriteModels, modelQuery],
  );
  if (!pickerOptions.some((option) => `${option.provider}/${option.id}` === selectedKey)) {
    pickerOptions.unshift({
      provider: settings.provider,
      id: settings.modelId,
      name: settings.modelId,
      label: selectedKey,
    });
  }
  const observed = generation.phase === "done" && generation.text.trim().length > 0;
  // OA-GAP-Q5: thinking options follow the selected model's catalog
  // `reasoning` capability. A selection the new model cannot offer is
  // displayed as its effective level ("off"); the stored setting is left
  // untouched and the turn-time clamp reports the fallback explicitly.
  const selectedThinkingOptions = thinkingLevelOptions(
    pickerOptions.find((option) => `${option.provider}/${option.id}` === selectedKey)?.reasoning,
  );
  const effectiveThinkingLevel = selectedThinkingOptions.includes(settings.thinkingLevel)
    ? settings.thinkingLevel
    : "off";
  // Light/dark: stored localStorage choice wins, else system preference.
  const [theme, baseToggleTheme] = useOaTheme();
  const toggleTheme = useCallback(() => {
    baseToggleTheme();
    notify("主题已切换");
  }, [baseToggleTheme, notify]);

  // Cmd/Ctrl+K is the only global shortcut; it opens the real search overlay.
  // Escape / arrows / Enter are handled inside GlobalSearch itself.
  const openSearch = useCallback(() => setSearchOpen(true), []);
  useGlobalSearchShortcut(openSearch);

  // Close transient popovers on Escape / outside click — a menu that stays open
  // after the mouse leaves is one of the "dead control" smells from the audit.
  const closeModelMenu = useCallback(() => {
    setModelOpen(false);
    setModelQuery("");
    setExpandedGroups({});
    setOpenSections({});
  }, []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setPlusOpen(false);
      closeModelMenu();
      setDrawerOpen(false);
      setSidebarMenuOpen(false);
      setRowMenu(null);
      setRightOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [closeModelMenu]);
  useEffect(() => {
    if (!plusOpen && !modelOpen && !sidebarMenuOpen && !rowMenuId) return;
    const onPointerDown = (event: PointerEvent | MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (plusOpen && !target.closest(".oa-plus-wrap")) setPlusOpen(false);
      // The picker is portalled to <body>, so it is outside .oa-model-wrap.
      if (modelOpen && !target.closest(".oa-model-wrap") && !target.closest(".oa-model-menu-layer")) closeModelMenu();
      if (sidebarMenuOpen && !target.closest(".oa-overflow-wrap")) setSidebarMenuOpen(false);
      if (rowMenuId && !target.closest(".oa-recent-row")) setRowMenu(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [plusOpen, modelOpen, sidebarMenuOpen, rowMenuId, closeModelMenu]);

  // The picker is anchored to the chip with viewport coordinates and portalled
  // out of the composer, so neither the composer dock's stacking context, the
  // sidebar nor the right panel can clip it. Re-measure on any viewport change.
  const measureModelMenu = useCallback(() => {
    const button = modelWrapRef.current?.querySelector('[data-testid="model-selector"]');
    if (!button || typeof window === "undefined") return;
    setModelAnchor(placeModelMenu(button.getBoundingClientRect(), menuViewport()));
  }, []);
  // Safety net after paint: if the real box is wider than computed (zoom, font
  // fallback, CSS min-width) nudge it back instead of letting the viewport or
  // the composer edge cut its left column away.
  useLayoutEffect(() => {
    if (!modelOpen) return;
    const element = modelMenuRef.current;
    if (!element) return;
    const box = element.getBoundingClientRect();
    const clamped = clampMenuBox({ left: box.left, width: box.width }, menuViewport());
    if (!clamped) return;
    setModelAnchor((previous) => (previous ? { ...previous, ...clamped } : previous));
  }, [modelOpen, modelAnchor, modelQuery]);
  useEffect(() => {
    if (!modelOpen) {
      setModelAnchor(null);
      return;
    }
    measureModelMenu();
    const onViewportChange = () => measureModelMenu();
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [modelOpen, measureModelMenu]);
  const toggleModelMenu = useCallback(() => {
    if (modelOpen) {
      setModelQuery("");
      setExpandedGroups({});
      setOpenSections({});
    }
    setModelOpen(!modelOpen);
  }, [modelOpen]);
  const chooseModelEntry = useCallback((entry: PickerEntry) => {
    updateSettings({ provider: entry.provider, modelId: entry.id });
    const key = pickerEntryKey(entry);
    setRecentModels((previous) => {
      const next = pushRecent(previous, key);
      writeKeyList(pickerStorage(), MODEL_RECENT_STORAGE_KEY, next);
      return next;
    });
    closeModelMenu();
  }, [closeModelMenu]);
  const toggleFavorite = useCallback((key: string) => {
    setFavoriteModels((previous) => {
      const next = previous.includes(key) ? previous.filter((item) => item !== key) : [key, ...previous];
      writeKeyList(pickerStorage(), MODEL_FAVORITE_STORAGE_KEY, next);
      return next;
    });
  }, []);
  const toggleSection = useCallback((provider: string, open: boolean) => {
    setOpenSections((previous) => ({ ...previous, [provider]: open }));
  }, []);
  const toggleGroup = useCallback((key: string) => {
    setExpandedGroups((previous) => ({ ...previous, [key]: !previous[key] }));
  }, []);

  // The chip is a view of `settings` — the same object generation reads.
  const presetLabel = composerModelLabel(settings);
  const activeModelKey = `${settings.provider}/${settings.modelId}`;
  const activeModelName = pickerOptions.find(
    (option) => option.provider === settings.provider && option.id === settings.modelId,
  )?.name;
  // The chip names the model, not just the preset tier: "Auto" alone left the
  // user guessing which model the next turn would actually use.
  const modelChipLabel = composerModelChipLabel(settings, activeModelName);
  const model = `${presetLabel} · ${activeModelKey}`;
  // The guide stays useful after unlocking (a failed send can be retried) and
  // stops being an "error" the moment the vault is open.
  const guideUnblocked = Boolean(
    credentialGuide && credentialGuide.code === "VAULT_LOCKED" && !vaultRequired,
  );
  const canRetryFailed = lastFailedGeneration?.sessionId === activeSessionId;

  const messageText = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((block) => Boolean(block) && typeof block === "object" && (block as { type?: string }).type === "text")
      .map((block) => String((block as { text?: unknown }).text ?? ""))
      .join("");
  };
  // OA-GAP-Q6: the live transcript follows the current leaf (active branch),
  // so a tree navigate/fork visibly rewinds the conversation; abandoned
  // branches remain in the JSONL/tree but leave the live transcript.
  const messages = manager.activeBranch().filter((entry) => entry.type === "message");

  // Real corpus for global search: SessionStore snapshots (titles + JSONL message
  // text) plus the live transcript of the active session. Nothing is invented;
  // when the store is empty the corpus is empty and search renders an empty state.
  const searchDocs = useMemo<SearchDocument[]>(() => {
    const liveBody = messages
      .map((entry) => messageText(entry.message.content))
      .filter((text) => text.trim().length > 0)
      .join("\n");
    const liveTitle = sessions.find((session) => session.id === activeSessionId)?.title;
    return buildSearchDocuments(sessionStore.all(), {
      sessionId: activeSessionId,
      title: liveTitle ?? titleFromPrompt(liveBody),
      updatedAt: Date.now(),
      body: liveBody,
    });
    // sessionRev bumps on every append, so the memo follows the live transcript.
  }, [manager, sessionRev, sessions, activeSessionId, sessionStore]);

  const focusComposer = () => {
    setDrawerOpen(false);
    const field = document.getElementById("composer-input") as HTMLTextAreaElement | null;
    field?.focus();
  };
  /** One-click example: seeds the composer instead of explaining in three steps. */
  const seedComposer = (text: string) => {
    setComposerSeed({ text, nonce: Date.now() });
    focusComposer();
  };

  /** Render assistant text: fenced blocks become real code cards with copy feedback. */
  const renderMessageBody = (text: string) => {
    const parts: ReactElement[] = [];
    const fence = /```([\w.+-]*)\n?([\s\S]*?)```/g;
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = fence.exec(text)) !== null) {
      if (match.index > last) {
        parts.push(
          <div className="oa-assistant-text" key={`t-${last}`} data-testid="assistant-text">
            {text.slice(last, match.index)}
          </div>,
        );
      }
      parts.push(<CodeCard key={`c-${match.index}`} language={match[1] || "code"} code={match[2].replace(/\n$/, "")} />);
      last = match.index + match[0].length;
    }
    if (last < text.length) {
      parts.push(
        <div className="oa-assistant-text" key={`t-${last}`} data-testid="assistant-text">
          {text.slice(last)}
        </div>,
      );
    }
    return parts.length > 0 ? parts : <div className="oa-assistant-text">{text}</div>;
  };

  return (
    <div
      data-testid="wave3-app"
      className="oa-app"
      data-drawer-open={drawerOpen}
      data-right-open={rightOpen}
      data-plus-open={plusOpen}
      data-right-full={rightFull}
      data-sidebar-collapsed={sidebarCollapsed}
      data-theme={theme}
      data-dev-mode={devMode ? "true" : "false"}
      data-session-rev={sessionRev}
    >
      <style>{`${OA_THEME_CSS}\n${OA_SHELL_CSS}`}</style>

      {/* V12b: a failed settings write is surfaced at the app root, so it stays
          visible even when the right panel is collapsed (fail-open but loud). */}
      {settingsSaveError ? (
        <div
          data-testid="settings-save-error"
          data-code={settingsSaveError.code ?? "STORAGE_WRITE_FAILED"}
          role="alert"
          aria-live="assertive"
          style={{ padding: "6px 10px", background: "var(--oa-error-bg,#f2ebeb)", color: "var(--oa-error,#7c4a4a)", borderBottom: "1px solid var(--oa-error-border,#cdb0b0)", fontSize: 12 }}
        >
          {settingsSaveError.message ?? "保存失败，请重试。"}
          {settingsSaveError.code === "VAULT_KEY_WRITE_FAILED" ? (
            <button
              type="button"
              className="oa-text-btn"
              data-testid="settings-save-error-vault"
              style={{ marginLeft: 8, color: "inherit", textDecoration: "underline" }}
              onClick={() => openVaultPanel("unlock")}
            >
              解锁金库
            </button>
          ) : null}
        </div>
      ) : null}

      {/* A4 R-a: the legacy-plaintext migration write failed. Fail-open (the turn
          runs on the in-memory value) but loud — the on-disk copy may still carry
          the pre-contract plaintext, so the operator is told to re-save. */}
      {settingsMigration && !settingsMigration.ok ? (
        <div
          data-testid="settings-migration-error"
          data-code={settingsMigration.code ?? "STORAGE_WRITE_FAILED"}
          role="alert"
          aria-live="assertive"
          style={{ padding: "6px 10px", background: "var(--oa-error-bg,#f2ebeb)", color: "var(--oa-error,#7c4a4a)", borderBottom: "1px solid var(--oa-error-border,#cdb0b0)", fontSize: 12 }}
        >
          设置迁移失败，请在下方重新保存。
        </div>
      ) : null}

      {/* Q3: another tab holds the workspace writer lease — file reads stay
          available, writes reject EROFS with this same banner copy. */}
      {services.vfsReadOnly ? (
        <div
          data-testid="vfs-readonly-banner"
          className="oa-readonly-banner"
          role="alert"
          style={{ padding: "6px 10px", background: "var(--oa-warning-bg,#f1efe8)", borderBottom: "1px solid var(--oa-warning-border,#c9bda0)", fontSize: 12 }}
        >
          {READ_ONLY_BANNER}
        </div>
      ) : null}

      {/* A4 R-d′: a session mirror write failed. The sidebar still shows the
          in-memory record, so without this the operator would reload and find
          the session gone with no warning. Retry re-attempts the same bytes. */}
      {sessionWriteState ? (
        <div
          data-testid="session-mirror-write-error"
          data-code={sessionWriteState.code}
          data-scope={sessionWriteState.scope}
          role="alert"
          aria-live="assertive"
          style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", padding: "6px 10px", background: "var(--oa-error-bg,#f2ebeb)", color: "var(--oa-error,#7c4a4a)", borderBottom: "1px solid var(--oa-error-border,#cdb0b0)", fontSize: 12 }}
        >
          <span>{sessionWriteState.message}</span>
          <button
            type="button"
            data-testid="session-mirror-write-retry"
            onClick={() => {
              sessionStore.retryMirrorWrite();
              setSessionRev((value) => value + 1);
            }}
            style={{ font: "inherit", fontSize: 11, padding: "2px 8px", cursor: "pointer" }}
          >
            重试保存
          </button>
        </div>
      ) : null}

      {/* OA-ERROR-TOAST-V2: compact top-right toast; fixed above the transcript,
          so it never covers the bottom model selector. */}
      {errorToast ? (
        <ErrorToast
          error={errorToast}
          onAction={onErrorToastAction}
          onClose={() => setErrorToast(null)}
        />
      ) : null}

      {drawerOpen ? (
        <button
          type="button"
          className="oa-backdrop"
          data-testid="drawer-backdrop"
          aria-label="关闭侧边栏"
          onClick={() => setDrawerOpen(false)}
        />
      ) : null}

      {rightOpen ? (
        <button
          type="button"
          className="oa-right-scrim"
          data-testid="right-scrim"
          aria-label="关闭右侧面板"
          onClick={() => setRightOpen(false)}
        />
      ) : null}

      <aside className="oa-sidebar" aria-label="主侧边栏">
        <div className="oa-brand-row">
          <button
            type="button"
            className="oa-icon-btn oa-hamburger"
            data-testid="sidebar-hamburger"
            aria-label="打开侧边栏"
            onClick={() => {
              setDrawerOpen(true);
              // List reads hit the durable layer: a session saved by another
              // tab (mirror not shared through localStorage events) shows up.
              void refreshHistory();
            }}
          >
            <AppIcon name="menu" size={18} />
          </button>
          <span className="oa-logo" aria-hidden="true"><AppIcon name="spark" size={16} /></span>
          <strong className="oa-brand-name">one-agent</strong>
          {/* Overflow (`⋯`) keeps occasional session actions out of the prime
              list area: JSONL import is user-facing (a saved session can be
              brought back), so it is available by default; debug-only export
              follows the developer-mode switch. The menu is mounted-but-closed
              (`data-open=false`), so its items stay out of the tab order. */}
          <div className="oa-overflow-wrap">
            <button
              type="button"
              className="oa-icon-btn oa-overflow-btn"
              data-testid="sidebar-overflow"
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={sidebarMenuOpen}
              title="更多操作"
              onClick={() => {
                setSidebarMenuOpen((value) => !value);
                setRowMenu(null);
              }}
            >
              <AppIcon name="more" size={18} />
            </button>
            <div className="oa-menu oa-sidebar-menu" data-testid="sidebar-overflow-menu" data-open={sidebarMenuOpen} role="menu">
              <button
                type="button"
                className="oa-menu-item"
                role="menuitem"
                data-testid="session-import"
                onClick={() => {
                  setSidebarMenuOpen(false);
                  sessionImportInputRef.current?.click();
                }}
              >
                <AppIcon name="upload" size={15} /> 导入会话 JSONL
              </button>
              {devMode ? (
                <button
                  type="button"
                  className="oa-menu-item"
                  role="menuitem"
                  data-testid="session-export-current"
                  disabled={sessions.length === 0}
                  onClick={() => {
                    setSidebarMenuOpen(false);
                    const current = sessions.find((session) => session.id === activeSessionId);
                    if (current) exportSessionRow(current);
                  }}
                >
                  <AppIcon name="download" size={15} /> 导出当前会话
                </button>
              ) : null}
            </div>
          </div>
          <input
            ref={sessionImportInputRef}
            type="file"
            data-testid="session-import-input"
            accept=".jsonl,.json,.txt,text/plain,application/json"
            aria-label="选择要导入的会话 JSONL 文件"
            tabIndex={-1}
            style={{ display: "none" }}
            onChange={onSessionImportFile}
          />
          <button
            type="button"
            className="oa-icon-btn oa-collapse-btn"
            data-testid="sidebar-collapse"
            aria-label="收起侧边栏"
            onClick={() => setSidebarCollapsed((value) => !value)}
          >
            <AppIcon name="panel" size={16} />
          </button>
          <button
            type="button"
            className="oa-icon-btn oa-drawer-close"
            data-testid="sidebar-close"
            aria-label="关闭侧边栏"
            onClick={() => setDrawerOpen(false)}
          >
            <AppIcon name="close" size={18} />
          </button>
        </div>

        <div className="oa-tab-panel">
          <button type="button" className="oa-new-task" data-testid="new-task" onClick={startNewSession}>
            <span className="oa-plus">＋</span> 新建任务
          </button>
          <div className="oa-group-label">最近 · 本机会话</div>
          {sessions.length === 0 ? (
            <p className="oa-empty-recent" data-testid="recent-empty">
              还没有会话。
            </p>
          ) : (
            <ul className="oa-recent">
              {sessions.map((session, index) => (
                <li key={session.id}>
                  <div className="oa-recent-row" data-active={session.id === activeSessionId} data-menu-open={rowMenuId === session.id}>
                    <button
                      type="button"
                      className="oa-recent-item"
                      data-active={session.id === activeSessionId}
                      data-testid={`recent-task-${index}`}
                      data-session-id={session.id}
                      title={session.title}
                      onClick={() => openRecentSession(session.id)}
                    >
                      <span className="oa-recent-title">{session.title}</span>
                      <span className="oa-recent-date">{formatRelativeTime(session.updatedAt)}</span>
                    </button>
                    {/* One `⋯` per row: export/delete are occasional actions, so
                        they no longer take a fixed slice of every row. */}
                    <div className="oa-overflow-wrap">
                      <button
                        type="button"
                        className="oa-recent-more"
                        data-testid={`recent-more-${index}`}
                        aria-label={`会话操作：${session.title}`}
                        aria-haspopup="menu"
                        aria-expanded={rowMenuId === session.id}
                        title="更多操作"
                        onClick={(event) => {
                          if (rowMenuId === session.id) {
                            setRowMenu(null);
                            return;
                          }
                          // Room below = the menu fits inside the scrolling list; else flip up.
                          const trigger = event.currentTarget.getBoundingClientRect();
                          const scroller = event.currentTarget.closest(".oa-tab-panel")?.getBoundingClientRect();
                          const bottom = scroller?.bottom ?? window.innerHeight;
                          setRowMenu({ id: session.id, dir: bottom - trigger.bottom < 104 ? "up" : "down" });
                        }}
                      >
                        ⋯
                      </button>
                      <div
                        className="oa-menu oa-recent-menu"
                        data-testid={`recent-menu-${index}`}
                        data-dir={rowMenu?.id === session.id ? rowMenu.dir : "down"}
                        data-open={rowMenuId === session.id}
                        role="menu"
                      >
                        {/* 导出 JSONL 是内部格式：默认不显，开发者模式下才给（OA-HIDE-DEBUG）。 */}
                        {devMode ? (
                          <button
                            type="button"
                            className="oa-menu-item"
                            role="menuitem"
                            data-testid={`recent-export-${index}`}
                            onClick={() => {
                              setRowMenu(null);
                              exportSessionRow(session);
                            }}
                          >
                            <AppIcon name="download" size={15} /> 导出 JSONL
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="oa-menu-item oa-menu-danger"
                          role="menuitem"
                          data-testid={`recent-delete-${index}`}
                          onClick={() => {
                            setRowMenu(null);
                            deleteSession(session.id);
                          }}
                        >
                          <AppIcon name="trash" size={15} /> 删除会话
                        </button>
                      </div>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {sessionImportError ? (
            <p className="oa-session-import-error" data-testid="session-import-error" role="alert">
              {sessionImportError}
            </p>
          ) : null}
          {/* 会话树（含 entry id/hash、custom/… 条目、fork）是内部结构：
              默认隐藏，开发者模式才展开。导入/导出入口已收进侧栏 ⋯ 菜单。 */}
          {devMode ? (
            <details className="oa-advanced-inline" data-testid="sidebar-advanced">
              <summary>更多 · 开发者</summary>
              <div className="oa-detail-line" data-testid="active-session-id">会话 {activeSessionId.slice(0, 8)}</div>
              <section className="oa-tree-section" aria-label="会话树">
                <SessionTree manager={manager} showIds onNavigate={handleTreeNavigate} onFork={handleTreeFork} />
              </section>
            </details>
          ) : null}
        </div>

        <div className="oa-sidebar-bottom">
          {/* 14C2 vault 最小解锁 UI：句柄来自既有 credentialResolver 注入面；
              未注入时面板显示 VAULT-UNAVAILABLE，其横幅 + hint 按实际 secret
              source 条件化（vault 源 fail-closed 不回退 env / env 回滚态明示 env）。
              OA-VAULT-FLOW：标题不再写“可选”——vault 源下发送前必须解锁。 */}
          <details ref={vaultDetailsRef} data-testid="vault-details" className="oa-advanced-inline oa-vault-details">
            <summary data-testid="vault-details-summary">{vaultSummaryLabel}</summary>
            <VaultUnlockPanel
              session={vaultSession}
              resolver={services.credentialResolver ?? null}
              secretSource={deploymentSecretSource}
              verifyKey={services.credentialKey ?? null}
              openRequest={vaultOpenRequest}
            />
          </details>
          <div className="oa-user-row" data-testid="user-row">
            <span className="oa-avatar" aria-hidden="true">oa</span>
            <span className="oa-user-name">stickland1101</span>
            <span className="oa-user-local" title="仅本机展示，无通知服务">本机</span>
          </div>
        </div>
      </aside>

      <main className="oa-main">
        <div className="oa-center">
          <header className="oa-chat-header">
            <div className="oa-chat-heading">
              <h1 className="oa-chat-title">one-agent</h1>
              {/* 会话 ID 是内部标识：不在 header 露出，只有开发者模式把它列在侧栏详情里。 */}
            </div>
            <div className="oa-chat-actions">
              <ThemeToggle theme={theme} onToggle={toggleTheme} />
              <button
                type="button"
                className="oa-icon-btn"
                data-testid="global-search-open"
                aria-label="全局搜索（⌘K）"
                title="全局搜索（⌘K）"
                onClick={() => setSearchOpen(true)}
              >
                <AppIcon name="search" size={17} />
              </button>
              <button type="button" className="oa-icon-btn oa-mobile-menu" data-testid="mobile-hamburger" aria-label="打开侧边栏" onClick={() => { setDrawerOpen(true); void refreshHistory(); }}><AppIcon name="menu" size={18} /></button>
              <button type="button" className="oa-icon-btn" data-testid="right-toggle" aria-label="打开设置面板" title="设置：模型与网关" onClick={() => setRightPanelOpen(true)}><AppIcon name="panel" size={18} /></button>
            </div>
          </header>

          <div className="oa-messages" data-testid="message-list">
            {approvalSnapshot.pending.map((request) => (
              <section className="oa-inline-approval" data-testid="inline-approval" key={request.id} data-kind={request.kind}>
                <strong>需要你的批准</strong>
                <code>{request.toolName ? `${request.toolName} → ` : ""}{request.target}</code>
                <div className="oa-inline-approval-actions">
                  <button type="button" data-testid="inline-approve" onClick={() => approvals.resolve(request.id, "approve")}>批准执行</button>
                  <button type="button" data-testid="inline-reject" onClick={() => approvals.resolve(request.id, "reject")}>拒绝</button>
                </div>
                <small>未作决定前工具不会执行。</small>
              </section>
            ))}
            {messages.length === 0 ? (
              <section className="oa-empty-state" data-testid="empty-state">
                {/* One line of guidance plus the one thing actually missing:
                    nothing repeats the sidebar / composer entries. */}
                {composerReady ? (
                  <>
                    <p className="oa-empty-hint">描述你要做的事，one-agent 会自己规划并执行。</p>
                    <button type="button" className="oa-empty-example" data-testid="empty-example" onClick={() => seedComposer(EMPTY_STATE_EXAMPLE)}>
                      {EMPTY_STATE_EXAMPLE}
                    </button>
                  </>
                ) : (
                  <p className="oa-empty-hint">
                    {vaultRequired ? (
                      <button type="button" className="oa-text-btn" data-testid="empty-open-vault" onClick={() => openVaultPanel("unlock")}>解锁金库</button>
                    ) : (
                      <button type="button" className="oa-text-btn" data-testid="empty-open-settings" onClick={focusApiKey}>填上网关与 API key</button>
                    )}
                  </p>
                )}
              </section>
            ) : null}
            {messages.map((entry) => {
              const isUser = entry.message.role === "user";
              const text = messageText(entry.message.content);
              // OA-ERROR-PLAIN: a stored generation failure renders as one
              // Chinese sentence + 详情, not the raw resolver text. Dismissing it
              // hides the entry until the user clears browser storage.
              const failure = isUser ? null : resolveStoredFailure(text);
              if (failure && dismissedFailures.includes(entry.id)) return null;
              return isUser ? (
                <div key={entry.id} className="oa-turn oa-turn-user" data-role="user">
                  <div className="oa-user-bubble">{text}</div>
                  <div className="oa-turn-meta">
                    <button
                      type="button"
                      className="oa-text-btn"
                      data-testid={`message-copy-${entry.id}`}
                      onClick={() => {
                        void navigator.clipboard?.writeText(text);
                        setCopiedId(entry.id);
                        window.setTimeout(() => setCopiedId((current) => (current === entry.id ? null : current)), 1600);
                      }}
                    >
                      {copiedId === entry.id ? "✓ 已复制" : "复制"}
                    </button>
                    <span>{new Date(entry.timestamp).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</span>
                  </div>
                </div>
              ) : (
                <div key={entry.id} className="oa-turn oa-turn-assistant" data-role="assistant">
                  <div className="oa-assistant-name">one-agent AI</div>
                  {failure ? (
                    <TranscriptError failure={failure} onDismiss={() => dismissFailureEntry(entry.id)} />
                  ) : (
                    <div className="oa-assistant-body">{renderMessageBody(text)}</div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div className="oa-composer-dock">
          <div className="oa-composer-shell">
            <Composer
              queues={queues}
              isRunning={isRunning}
              onSend={onSend}
              disabled={!composerReady}
              storageKey={false}
              inputId="composer-input"
              seed={composerSeed}
              placeholder={composerBlockReason ?? "输入任务，Enter 发送，Shift+Enter 换行"}
            />
            {!composerReady ? (
              <div
                className="oa-send-reason"
                data-testid="send-disabled-reason"
                role="status"
                aria-label={composerBlockReason ?? composerReason}
              >
                {composerBlockReason ?? composerReason}
                {" · "}
                {vaultRequired ? (
                  <>
                    <button
                      type="button"
                      className="oa-text-btn"
                      data-testid="send-disabled-unlock-vault"
                      onClick={() => openVaultPanel("unlock")}
                    >
                      解锁金库
                    </button>
                    {" · "}
                  </>
                ) : null}
                <button type="button" className="oa-text-btn" data-testid="send-disabled-config" onClick={focusApiKey}>去配置</button>
              </div>
            ) : null}
            {/* OA-VAULT-FLOW: the one place a credential failure is reported.
                Chinese sentence + the action that fixes it; never echoed into
                the transcript or the generation status line. */}
            {credentialGuide ? (
              <div
                className="oa-credential-guide"
                data-testid="credential-guide"
                data-code={credentialGuide.code}
                data-action={credentialGuide.action ?? "none"}
                role={guideUnblocked ? "status" : "alert"}
              >
                <span data-testid="credential-guide-text">
                  {guideUnblocked ? "金库已解锁。" : credentialGuide.text}
                </span>
                {!guideUnblocked && (credentialGuide.action === "unlock" || credentialGuide.action === "init") ? (
                  <button
                    type="button"
                    className="oa-text-btn"
                    data-testid="credential-guide-vault"
                    onClick={() => openVaultPanel(credentialGuide.action === "init" ? "init" : "unlock")}
                  >
                    {credentialGuide.action === "init" ? "设置金库" : "解锁金库"}
                  </button>
                ) : null}
                {!guideUnblocked && credentialGuide.action === "config" ? (
                  <button type="button" className="oa-text-btn" data-testid="credential-guide-config" onClick={focusApiKey}>
                    去填写
                  </button>
                ) : null}
                {guideUnblocked && canRetryFailed ? (
                  <button type="button" className="oa-text-btn" data-testid="credential-guide-retry" onClick={retryFailedGeneration}>
                    重试发送
                  </button>
                ) : null}
              </div>
            ) : null}
            {generation.phase === "streaming" || generation.phase === "error" ? (
              <div className="oa-generation-actions" data-testid="generation-actions" data-state={generation.phase}>
                {generation.phase === "streaming" && !generation.text ? (
                  <div className="oa-skeleton" data-testid="generation-skeleton" aria-hidden="true"><i /><i /><i /></div>
                ) : null}
                <span className={generation.phase === "error" ? "oa-generation-actions-status oa-sr-only" : "oa-generation-actions-status"} data-testid="generation-actions-status" aria-hidden={generation.phase === "error" ? true : undefined}>{generation.status}</span>
                {generation.phase === "streaming" ? (
                  <button type="button" className="oa-generation-stop" data-testid="generation-stop" aria-label="停止生成" onClick={stopGeneration}>
                    停止生成
                  </button>
                ) : null}
                {generation.phase === "error" && lastFailedGeneration?.sessionId === activeSessionId ? (
                  <button type="button" className="oa-generation-retry" data-testid="generation-retry" aria-label="重试生成" onClick={retryFailedGeneration}>
                    重试
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="oa-composer-tools">
              <div className="oa-plus-wrap">
                <button type="button" className="oa-round-tool" data-testid="composer-plus" aria-label="更多操作" onClick={() => setPlusOpen((value) => !value)}><AppIcon name="plus" size={17} /></button>
                {plusOpen ? (
                  <div className="oa-popover oa-plus-menu" data-testid="composer-plus-menu">
                    <button type="button" data-testid="plus-open-workspace" onClick={() => { setRightPanelOpen(true); setPlusOpen(false); }}>
                      打开工作区 <small>高级设置</small>
                    </button>
                    <button type="button" data-testid="plus-new-task" onClick={startNewSession}>
                      新建任务
                    </button>
                  </div>
                ) : null}
              </div>
              <div className="oa-model-wrap" ref={modelWrapRef}>
                <button
                  type="button"
                  className="oa-model-btn"
                  data-testid="model-selector"
                  aria-label={`模型选择器：${modelChipLabel}（${activeModelKey}）`}
                  title={`${modelChipLabel} · ${activeModelKey}`}
                  aria-haspopup="dialog"
                  aria-expanded={modelOpen}
                  onClick={toggleModelMenu}
                >
                <span className="oa-model-btn-label">{modelChipLabel}</span> <AppIcon name="chevron" size={14} />
              </button>
              {modelOpen && modelAnchor ? createPortal(
                <div className="oa-model-menu-layer" data-testid="model-menu-layer">
                  <div
                    className="oa-model-menu"
                    data-testid="model-menu"
                    ref={modelMenuRef}
                    role="dialog"
                    aria-label="选择模型"
                    style={{
                      left: `${modelAnchor.left}px`,
                      width: `${modelAnchor.width}px`,
                      maxHeight: `${modelAnchor.maxHeight}px`,
                      ...(modelAnchor.bottom !== undefined
                        ? { bottom: `${modelAnchor.bottom}px` }
                        : { top: `${modelAnchor.top ?? 0}px` }),
                    }}
                  >
                    <div className="oa-model-search">
                      <AppIcon name="search" size={14} />
                      <input
                        data-testid="model-search"
                        aria-label="搜索模型"
                        autoFocus
                        placeholder="搜索模型…"
                        value={modelQuery}
                        onChange={(event) => setModelQuery(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter") return;
                          const first = visibleModelGroups[0];
                          if (first) chooseModelEntry(first.preferred);
                        }}
                      />
                      {modelQuery ? (
                        <button type="button" className="oa-model-clear" aria-label="清空搜索" onClick={() => setModelQuery("")}>×</button>
                      ) : null}
                    </div>
                    <div className="oa-model-list" data-testid="model-list">
                      {recentEntries.length > 0 ? (
                        <div className="oa-model-section" data-testid="model-recent">
                          <div className="oa-model-section-static">最近使用</div>
                          {recentEntries.map((entry) => (
                            <ModelPickerRow
                              key={`recent-${pickerEntryKey(entry)}`}
                              entry={entry}
                              active={pickerEntryKey(entry) === activeModelKey}
                              favorite={favoriteModels.includes(pickerEntryKey(entry))}
                              onSelect={chooseModelEntry}
                              onToggleFavorite={toggleFavorite}
                            />
                          ))}
                        </div>
                      ) : null}
                      {favoriteEntries.length > 0 ? (
                        <div className="oa-model-section" data-testid="model-favorites">
                          <div className="oa-model-section-static">收藏</div>
                          {favoriteEntries.map((entry) => (
                            <ModelPickerRow
                              key={`fav-${pickerEntryKey(entry)}`}
                              entry={entry}
                              active={pickerEntryKey(entry) === activeModelKey}
                              favorite
                              onSelect={chooseModelEntry}
                              onToggleFavorite={toggleFavorite}
                            />
                          ))}
                        </div>
                      ) : null}
                      {visibleModelGroups.length === 0 && recentEntries.length === 0 && favoriteEntries.length === 0 ? (
                        <p className="oa-model-empty">没有匹配的模型</p>
                      ) : null}
                      {modelSections.map((section) => {
                        // Collapsed by default: the active provider is open so the
                        // current model is always one glance away, and any search
                        // auto-expands whatever matched.
                        const open = modelSearching || (openSections[section.provider] ?? section.provider === settings.provider);
                        return (
                          <div className="oa-model-section" key={section.provider} data-provider={section.provider}>
                            <button
                              type="button"
                              className="oa-model-section-head"
                              data-expanded={open}
                              data-testid={`model-section-${section.provider}`}
                              aria-expanded={open}
                              onClick={() => toggleSection(section.provider, !open)}
                            >
                              <span className="oa-model-section-name">{section.provider}</span>
                              <span className="oa-model-section-count">{section.groups.length}</span>
                              <AppIcon name="chevron" size={12} />
                            </button>
                            {open ? section.groups.map((group) => {
                              const groupKey = pickerEntryKey(group.preferred);
                              const expanded = Boolean(expandedGroups[group.key]);
                              const active = group.variants.some((variant) => pickerEntryKey(variant) === activeModelKey);
                              const detail = group.variants.length > 1
                                ? `${groupKey} · ${group.variants.length} 个来源 · ${group.preferred.price ?? "价格未知"}`
                                : `${groupKey} · ${group.preferred.price ?? "价格未知"}`;
                              return (
                                <div className="oa-model-item" key={group.key} data-expanded={expanded}>
                                  <button
                                    type="button"
                                    className="oa-model-row"
                                    data-active={active}
                                    data-model-id={groupKey}
                                    title={detail}
                                    onClick={() => chooseModelEntry(group.preferred)}
                                  >
                                    <span className="oa-model-name">{group.name}</span>
                                    {group.variants.length > 1 ? <span className="oa-model-count">+{group.variants.length - 1}</span> : null}
                                  </button>
                                  {group.variants.length > 1 ? (
                                    <button
                                      type="button"
                                      className="oa-model-expand"
                                      aria-label={`${group.name} 的其他来源`}
                                      aria-expanded={expanded}
                                      data-testid={`model-expand-${group.key}`}
                                      onClick={() => toggleGroup(group.key)}
                                    ><AppIcon name="chevron" size={11} /></button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="oa-model-fav"
                                    data-favorited={favoriteModels.includes(groupKey)}
                                    aria-label={favoriteModels.includes(groupKey) ? `取消收藏 ${group.name}` : `收藏 ${group.name}`}
                                    onClick={() => toggleFavorite(groupKey)}
                                  >★</button>
                                  {expanded ? (
                                    <div className="oa-model-variants" data-testid={`model-variants-${group.key}`}>
                                      {group.variants.map((variant) => {
                                        const variantKey = pickerEntryKey(variant);
                                        return (
                                          <div className="oa-model-item" data-variant="true" key={variantKey}>
                                            <button
                                              type="button"
                                              className="oa-model-row"
                                              data-active={variantKey === activeModelKey}
                                              data-model-id={variantKey}
                                              title={`${variantKey} · ${variant.price ?? "价格未知"}`}
                                              onClick={() => chooseModelEntry(variant)}
                                            >
                                              <span className="oa-model-provider">{variant.provider}</span>
                                              <span className="oa-model-name">{variant.id}</span>
                                            </button>
                                            <button
                                              type="button"
                                              className="oa-model-fav"
                                              data-favorited={favoriteModels.includes(variantKey)}
                                              aria-label={favoriteModels.includes(variantKey) ? `取消收藏 ${variantKey}` : `收藏 ${variantKey}`}
                                              onClick={() => toggleFavorite(variantKey)}
                                            >★</button>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  ) : null}
                                </div>
                              );
                            }) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>,
                document.body,
              ) : null}
              </div>
            </div>
          </div>
        </div>
      </main>

      <aside className="oa-right" aria-label="设置面板">
        <header className="oa-right-header">
          <strong>设置</strong>
          <div className="oa-right-actions">
            <button type="button" className="oa-text-btn" data-testid="right-fullscreen" onClick={() => setRightFull((value) => !value)}>{rightFull ? "退出全屏" : "全屏"}</button>
            <button type="button" className="oa-text-btn" data-testid="right-close" title="偏好会记住" onClick={() => setRightPanelOpen(false)}><AppIcon name="close" size={15} /> 收起</button>
          </div>
        </header>
        <div className="oa-right-scroll">

          <section className="oa-panel-section" data-testid="generation-settings" aria-label="模型与网关">
            <div className="oa-panel-head">
              <strong>模型与网关</strong>
              {savedFlash ? <span className="oa-saved" data-testid="settings-saved">已保存</span> : null}
            </div>
            <label className="oa-field" title="填自己的网关地址和 API key；价格仅供参考，能否调用取决于你的网关">网关地址
              <input
                data-testid="gateway-base"
                aria-label="网关地址"
                placeholder="https://your-provider.example/v1"
                value={settings.baseUrl}
                onChange={(event) => updateSettings({ baseUrl: event.target.value })}
              />
            </label>
            <label className="oa-field" title="API key 只发给你的网关；vault 口令只用于加密本机存储，两者不是一回事">API key
              {/*
                Deliberately uncontrolled: a controlled `value` would write the
                plaintext key into the value attribute / outerHTML.
              */}
              <input
                data-testid="api-key"
                ref={apiKeyInputRef}
                className={keyAttention ? "oa-field-attention" : undefined}
                type="password"
                autoComplete="off"
                aria-label="API key"
                placeholder="粘贴你的 API key"
                onChange={(event) => updateSettings({ apiKey: event.target.value })}
              />
            </label>
            {settingsSaveError ? <p className="oa-inline-error" role="alert">保存失败，请重试。</p> : null}
            {savedFlash || settingsSaveError ? null : (
              <p className="oa-panel-note" data-testid="settings-status">
                {composerReady ? "已就绪" : composerReason}
              </p>
            )}
            <div className="oa-config-row">
              <span>模型：{model}</span>
              <button type="button" className="oa-text-btn" data-testid="config-model-picker" onClick={() => setModelOpen(true)}>切换模型</button>
            </div>
            <div className="oa-config-row">
              <label>思考
                <select
                  data-testid="thinking-level-select"
                  aria-label="思考级别"
                  value={effectiveThinkingLevel}
                  onChange={(event) => {
                    const level: AppThinkingLevel = normalizeThinkingLevel(event.target.value);
                    updateSettings({ thinkingLevel: level });
                    manager.appendThinkingLevelChange(level);
                    saveActiveSession();
                    setSessionRev((value) => value + 1);
                    terminal.pushLine("system", `思考级别已切换为 ${level}`);
                  }}
                >
                  {selectedThinkingOptions.map((level) => <option key={level} value={level}>{level}</option>)}
                </select>
              </label>
            </div>
            {/* 注册表/目录/预算上限属于内部实现细节：默认不显。 */}
            {devMode ? (
              <details className="oa-advanced-inline" data-testid="settings-details">
                <summary>详情</summary>
                <div data-testid="provider-status" className="oa-detail-line">
                  注册表：{services.registry.status().map((status) => `${status.id}${status.enabled ? "✓" : "×"}`).join(" · ")}；
                  目录快照模型 {Object.values(services.catalog.providers).reduce((sum, provider) => sum + Object.keys(provider.models).length, 0)} 个
                </div>
                <div
                  data-testid="budget-store"
                  data-model={selectedKey}
                  data-max-tokens={budgetSnapshot.limits.maxTokens}
                  className="oa-detail-line"
                >
                  tokens 上限 {Number.isFinite(budgetSnapshot.limits.maxTokens) ? budgetSnapshot.limits.maxTokens : "∞"}
                </div>
              </details>
            ) : null}
          </section>

          {/* 开发者模式开关：放设置里（右面板顶部），状态落 localStorage。
              关闭时下方调试面板整块不渲染，不只 CSS 隐藏。 */}
          <section className="oa-panel-section" data-testid="dev-mode-section" aria-label="开发者模式">
            <div className="oa-panel-head">
              <strong>开发者模式</strong>
              <span className="oa-dev-state" data-testid="dev-mode-state" data-on={devMode ? "true" : "false"}>
                {devMode ? "已开启" : "已关闭"}
              </span>
            </div>
            <p className="oa-panel-note">会话 ID、会话树与调试面板只在这里露出。</p>
            <label className="oa-switch-row">
              <input
                type="checkbox"
                data-testid="dev-mode-toggle"
                aria-label="开发者模式"
                checked={devMode}
                onChange={toggleDevMode}
              />
              <span>显示内部与调试信息</span>
            </label>
          </section>

          {devMode ? (
          <details className="oa-debug-details" data-testid="advanced-panel">
            <summary>高级 / 调试</summary>
          <section className="oa-panel-section" data-testid="generation-panel" data-state={generation.phase} aria-label="生成">
            <div style={{ fontWeight: 600, marginBottom: 6 }}>
              生成 · {generation.model || "—"} ·{" "}
              <span data-testid="generation-status" data-state={generation.phase}>
                {generation.status}
              </span>
            </div>
            <pre data-testid="generation-stream" style={{ margin: "6px 0", padding: 8, minHeight: 44, maxHeight: 180, overflow: "auto", background: "var(--oa-surface-2,#ececec)", border: "1px solid var(--oa-border,#d9d9d9)", borderRadius: 6, whiteSpace: "pre-wrap" }}>
              {generation.text || "（尚无生成内容）"}
            </pre>
            <div data-testid="generation-usage" style={{ fontSize: 11, color: "var(--oa-text-muted,#5c5c5c)", marginTop: 4 }}>
              usage in={generation.usage.input} out={generation.usage.output} cost=${generation.usage.cost.toFixed(6)} (
              {generation.usage.costSource}) · session in={usageSnapshot.total.input} out={usageSnapshot.total.output}
              cost=${usageSnapshot.total.cost.toFixed(6)} (catalog {services.catalogAsOf})
            </div>
            <div
              data-testid="usage-store"
              data-model={usageSnapshot.activeModel}
              data-input={usageSnapshot.activeModelUsage.input}
              data-output={usageSnapshot.activeModelUsage.output}
              data-cost={usageSnapshot.activeModelUsage.cost}
              style={{ fontSize: 11, color: "var(--oa-text-muted,#5c5c5c)", marginTop: 4 }}
            >
              usage store · {usageSnapshot.activeModel || "—"} · in={usageSnapshot.activeModelUsage.input} out={" "}
              {usageSnapshot.activeModelUsage.output} cost=${usageSnapshot.activeModelUsage.cost.toFixed(6)}
            </div>
            <div
              data-testid="generation-metrics"
              data-generation-observed={observed ? "true" : "false"}
              data-first-token-ms={generation.firstTokenMs ?? ""}
              data-total-ms={generation.totalMs ?? ""}
              style={{ fontSize: 11, color: "var(--oa-text-muted,#5c5c5c)", marginTop: 4 }}
            >
              首 token {generation.firstTokenMs ?? "—"} ms · 总耗时 {generation.totalMs ?? "—"} ms
            </div>
          </section>
          <section className="oa-panel-section" aria-label="预算与审批门禁">
            <BudgetGate
              budget={budgetSnapshot}
              approval={{
                pending: approvalSnapshot.pending.length,
                approved: approvalSnapshot.approved,
                rejected: approvalSnapshot.rejected,
              }}
            />
          </section>
          <section className="oa-panel-section" aria-label="任务账本">
            <TaskPanel store={taskStore} />
          </section>
          <section className="oa-panel-section" aria-label="审批">
            <div className="oa-toolbar">
              <button
                type="button"
                data-testid="approval-demo"
                className="oa-small-btn"
                onClick={() => {
                  void approvals.request({ kind: "shell", target: "npm test", reason: "示例审批请求（不会执行命令）" });
                }}
              >
                请求示例审批
              </button>
              <button
                type="button"
                data-testid="budget-demo"
                className="oa-small-btn"
                onClick={() => {
                  budget.recordToolCall();
                  setBudgetSnapshot(budget.snapshot());
                }}
              >
                记一次工具调用
              </button>
            </div>
            <Approval controller={approvals} />
          </section>
          <section className="oa-panel-section" aria-label="改动预览">
            <DiffPreview
              changes={services.proposedChanges}
              onApply={async (accepted) => {
                const appliedVfs = services.vfs;
                if (!appliedVfs) {
                  terminal.pushLine("system", `已选择 ${accepted.length} 个文件（预览模式，未写盘）`);
                  return;
                }
                try {
                  const applied = await applyProposedFileChanges(appliedVfs, accepted);
                  for (let i = services.proposedChanges.length - 1; i >= 0; i--) {
                    const pending = services.proposedChanges[i];
                    if (accepted.some((change) => change.path === pending.path && change.newText === pending.newText)) {
                      services.proposedChanges.splice(i, 1);
                    }
                  }
                  terminal.pushLine("system", `已落盘 ${applied.length} 个文件到工作区 VFS：${applied.join(", ") || "（无）"}`);
                  setSessionRev((value) => value + 1);
                } catch (error) {
                  terminal.pushLine("stderr", `改动落盘失败：${safeError(error, "")}`);
                }
              }}
            />
          </section>
          <section className="oa-panel-section" aria-label="定时任务">
            <CronPanel
              store={cronStore}
              ticker={ticker}
              onCreate={onCreateSchedule}
              onDelete={(id) => cronStore.remove(id)}
            />
          </section>
          <section className="oa-panel-section" aria-label="MCP 工具">
            {/* OBS-1: inject the registry the app already subscribes to, so the
                settings UI, the tool catalogue and the failure ("retry") banner
                share one configStore instead of the panel defaulting to a
                separate shared registry. */}
            <McpToolsPanel tools={tools} failures={mcp.failures} registry={mcp} />
          </section>
          {/* S3-B 只读面：快照/存储元数据面板。纯插入，无写路径；vault 未解锁时显锁定态，
              解锁入口沿用 14C2 vault 解锁 UI，本面板不自建解锁流程。 */}
          <section className="oa-panel-section" data-testid="snapshot-vault-section" aria-label="快照与存储">
            <SnapshotVaultPanel key={vaultStatus} {...snapshotSource} />
          </section>
          <section className="oa-panel-section" aria-label="终端">
            <Terminal buffer={terminal} approval={approvals} onSubmit={onTerminal} />
          </section>
          </details>
          ) : null}
        </div>
      </aside>

      {/* Real global search: Cmd/Ctrl+K or the header entry opens it. It only ever
          lists sessions that exist in SessionStore / the live transcript. */}
      {toast ? (
        <div className="oa-toast" data-testid="toast" role="status" aria-live="polite">
          <span className="oa-toast-text">{toast.text}</span>
          {toast.action ? (
            <button
              type="button"
              className="oa-toast-action"
              data-testid="toast-undo"
              onClick={() => {
                const action = toast.action;
                if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
                setToast(null);
                action?.run();
              }}
            >
              {toast.action.label}
            </button>
          ) : null}
        </div>
      ) : null}

      <GlobalSearch
        open={searchOpen}
        documents={searchDocs}
        onOpenSession={(id) => {
          if (id !== activeSessionId) openRecentSession(id);
        }}
        onClose={() => setSearchOpen(false)}
      />

    </div>
  );
}

/** Viewport used for placement: `clientWidth` excludes the scrollbar, `innerWidth` does not. */
function menuViewport(): { width: number; height: number } {
  if (typeof window === "undefined") return { width: 0, height: 0 };
  const doc = window.document?.documentElement;
  return {
    width: Math.max(0, doc?.clientWidth || window.innerWidth || 0),
    height: Math.max(0, doc?.clientHeight || window.innerHeight || 0),
  };
}

/** One selectable model row. Price is deliberately only in the hover title. */
function ModelPickerRow({
  entry,
  active,
  favorite,
  onSelect,
  onToggleFavorite,
}: {
  entry: PickerEntry;
  active: boolean;
  favorite: boolean;
  onSelect: (entry: PickerEntry) => void;
  onToggleFavorite: (key: string) => void;
}): ReactElement {
  const key = pickerEntryKey(entry);
  return (
    <div className="oa-model-item">
      <button
        type="button"
        className="oa-model-row"
        data-active={active}
        data-model-id={key}
        title={`${key} · ${entry.price ?? "价格未知"}`}
        onClick={() => onSelect(entry)}
      >
        <span className="oa-model-name">{entry.name || entry.id}</span>
      </button>
      <button
        type="button"
        className="oa-model-fav"
        data-favorited={favorite}
        aria-label={favorite ? `取消收藏 ${entry.name}` : `收藏 ${entry.name}`}
        onClick={() => onToggleFavorite(key)}
      >★</button>
    </div>
  );
}

export interface MountedWave3App {
  services: Wave3Services;
  unmount: () => void;
}
/** Browser entry: build services, render into `root`, return a disposer. */
export async function mountWave3App(root: HTMLElement, options: Wave3AppOptions = {}): Promise<MountedWave3App> {
  const services = await createWave3Services(options);
  const reactRoot = createRoot(root);
  reactRoot.render(<Wave3App services={services} />);
  return {
    services,
    unmount: () => {
      services.ticker.stop();
      void services.releaseVfsLease?.();
      reactRoot.unmount();
    },
  };
}

/**
 * one-agent presentation layer. Scoped to .oa-app so the inherited
 * Wave 1/2 components keep their own inline styles; `!important` is used only
 * where an inline style on a child must give way to the new visual language.
 */
const OA_SHELL_CSS = `
.oa-app {
  position: relative;
  display: flex;
  width: 100%;
  min-height: 100vh;
  min-height: 100dvh;
  background: var(--oa-surface,#ffffff);
  color: var(--oa-text,#1a1a1a);
  font: 15px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif;
}
.oa-app * { box-sizing: border-box; }
.oa-app button { font: inherit; color: inherit; cursor: pointer; }
.oa-app h1, .oa-app h3 { margin: 0; }

.oa-sidebar {
  position: relative;
  z-index: 20;
  flex: 0 0 280px;
  width: 280px;
  min-height: 100vh;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px 14px 12px;
  background: var(--oa-bg,#f4f4f4);
  border-right: 1px solid var(--oa-border,#d9d9d9);
  transition: width 160ms ease, flex-basis 160ms ease, transform 180ms ease;
}
.oa-app[data-sidebar-collapsed="true"] .oa-sidebar { flex-basis: 64px; width: 64px; padding-left: 10px; padding-right: 10px; }
.oa-app[data-sidebar-collapsed="true"] .oa-sidebar .oa-brand-name,
.oa-app[data-sidebar-collapsed="true"] .oa-sidebar .oa-tab,
.oa-app[data-sidebar-collapsed="true"] .oa-sidebar .oa-tab-panel,
.oa-app[data-sidebar-collapsed="true"] .oa-sidebar .oa-sidebar-bottom { display: none; }
.oa-brand-row { display: flex; align-items: center; gap: 8px; min-height: 32px; }
.oa-logo {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; border-radius: 9px;
  background: var(--oa-accent,#4f6f6a); color: var(--oa-on-accent,#ffffff); font-weight: 800; font-size: 15px;
  box-shadow: 0 2px 8px rgba(0,0,0,.24);
}
.oa-brand-name { font-size: 15px; letter-spacing: .2px; flex: 1; }
.oa-icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 30px; height: 30px; border-radius: 9px;
  border: 1px solid transparent; background: transparent;
  font-size: 16px; line-height: 1;
}
.oa-icon-btn:hover { background: var(--oa-surface-2,#ececec); }
.oa-hamburger, .oa-mobile-menu { display: none; }
.oa-tab-panel { display: flex; flex-direction: column; gap: 8px; min-height: 0; overflow: auto; flex: 1; }
.oa-new-task {
  display: flex; align-items: center; justify-content: center; gap: 6px;
  width: 100%; padding: 9px 12px; border-radius: 12px;
  border: 1px solid var(--oa-border,#d9d9d9); background: var(--oa-surface,#ffffff); color: var(--oa-accent,#4f6f6a);
  font-weight: 600; box-shadow: 0 1px 3px rgba(0,0,0,.04);
}
.oa-plus { font-size: 17px; line-height: 1; }
.oa-group-label { margin-top: 8px; color: var(--oa-text-muted,#5c5c5c); font-size: 12px; letter-spacing: .4px; }
.oa-recent { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.oa-recent-row { display: flex; align-items: center; gap: 2px; border-radius: 10px; }
.oa-recent-row[data-active="true"] { background: var(--oa-surface-3,#dedede); }
.oa-recent-item {
  display: flex; align-items: center; gap: 8px;
  width: 100%; padding: 8px 10px; border: 0; border-radius: 10px;
  background: transparent; text-align: left;
}
.oa-recent-item:hover { background: var(--oa-surface-2,#ececec); }
.oa-recent-item[data-active="true"] { background: var(--oa-surface-3,#dedede); }
.oa-recent-title {
  flex: 1; min-width: 0; font-size: 13px; overflow-wrap: anywhere;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.oa-recent-date { flex: none; color: var(--oa-text-muted,#5c5c5c); font-size: 11px; }
/* Row actions collapsed into one overflow trigger; it only shows on hover/focus so the title
   keeps the full row width, and the menu itself is the only place they appear. */
.oa-recent-more {
  flex: none; width: 22px; height: 22px; line-height: 1; padding: 0; margin-right: 2px;
  border: 0; border-radius: 6px; background: transparent; color: var(--oa-text-muted,#5c5c5c);
  font-size: 14px; opacity: 0; transition: opacity .12s ease;
}
.oa-recent-row:hover .oa-recent-more,
.oa-recent-more:focus-visible,
.oa-recent-row[data-menu-open="true"] .oa-recent-more { opacity: 1; }
/* Touch/pen has no hover: keep the row trigger visible instead of unreachable. */
@media (hover: none) { .oa-recent-more { opacity: 1; } }
.oa-recent-more:hover, .oa-recent-more[aria-expanded="true"] { background: var(--oa-surface-2,#ececec); color: var(--oa-text,#1a1a1a); }
.oa-session-import-error { margin: 6px 0 0; font-size: 12px; color: var(--oa-error,#7c4a4a); }
.oa-empty-recent { margin: 4px 2px; color: var(--oa-text-muted,#5c5c5c); font-size: 12px; line-height: 1.6; }
/* Overflow menus (three-dot trigger): one shared menu surface for sidebar import/export and
   per-row session actions. A closed menu is display:none, so it costs no
   layout space and stays out of the tab order. */
.oa-overflow-wrap { position: relative; flex: none; display: flex; }
.oa-overflow-btn { flex: none; }
.oa-menu {
  position: absolute; top: calc(100% + 6px); right: 0; z-index: 45;
  display: flex; flex-direction: column; min-width: 188px; padding: 5px;
  border: 1px solid var(--oa-border,#d9d9d9); border-radius: 12px;
  background: var(--oa-surface,#ffffff); box-shadow: 0 10px 30px rgba(0,0,0,.12);
}
.oa-menu[data-open="false"] { display: none; }
.oa-menu-item {
  display: flex; align-items: center; gap: 8px; width: 100%;
  border: 0; border-radius: 8px; background: transparent; color: var(--oa-text,#1a1a1a);
  padding: 7px 9px; font: inherit; font-size: 12px; text-align: left; white-space: nowrap;
}
.oa-menu-item:hover:not(:disabled) { background: var(--oa-surface-2,#ececec); }
.oa-menu-item:disabled { opacity: .45; cursor: not-allowed; }
.oa-menu-danger { color: var(--oa-error,#7c4a4a); }
.oa-menu-danger:hover:not(:disabled) { background: var(--oa-error-bg,#f2ebeb); }
.oa-sidebar-menu { top: calc(100% + 8px); right: 0; }
.oa-recent-menu { top: calc(100% + 4px); right: 0; }
/* No room under the last rows: the same menu hangs upward instead of being clipped
   by the sidebar's scrolling list. */
.oa-recent-menu[data-dir="up"] { top: auto; bottom: calc(100% + 4px); }
.oa-tree-section { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--oa-border,#d9d9d9); max-height: 34vh; overflow-x: hidden; overflow-y: auto; }
.oa-tree-section [data-testid="session-tree-scroll"] { overflow-x: auto; overflow-y: hidden; }
.oa-library-table { width: 100%; border-collapse: collapse; font-size: 11px; color: var(--oa-text-secondary,#3d3d3d); }
.oa-library-table th { text-align: left; color: var(--oa-text-muted,#5c5c5c); font-weight: 500; padding: 6px 2px; }
.oa-library-table td { border-top: 1px solid var(--oa-border,#d9d9d9); padding: 7px 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 64px; }
.oa-storage { margin-top: 12px; color: var(--oa-text-muted,#5c5c5c); font-size: 11px; }
.oa-storage-bar { display: block; height: 4px; margin-top: 6px; border-radius: 2px; background: var(--oa-border,#d9d9d9); }
.oa-storage-bar span { display: block; width: 4%; height: 100%; border-radius: 2px; background: var(--oa-accent,#4f6f6a); }
.oa-expert-grid { display: grid; grid-template-columns: 1fr; gap: 8px; }
.oa-expert-card { display: grid; grid-template-columns: 34px 1fr; gap: 2px 8px; padding: 10px; border: 1px solid var(--oa-border,#d9d9d9); border-radius: 12px; background: var(--oa-surface,#ffffff); font-size: 12px; }
.oa-expert-avatar { grid-row: span 3; display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border-radius: 9px; background: var(--oa-accent-bg,#e7eded); color: var(--oa-accent,#4f6f6a); font-weight: 700; }
.oa-expert-desc, .oa-expert-tags { color: var(--oa-text-muted,#5c5c5c); }
.oa-sidebar-bottom { margin-top: auto; display: flex; flex-direction: column; gap: 10px; }
.oa-invite { display: flex; flex-direction: column; gap: 4px; padding: 12px; border: 1px solid var(--oa-border,#d9d9d9); border-radius: 14px; background: var(--oa-surface,#ffffff); box-shadow: 0 2px 8px rgba(0,0,0,.04); font-size: 12px; }
.oa-invite em { color: var(--oa-accent,#4f6f6a); font-style: normal; font-weight: 700; }
.oa-user-row { display: flex; align-items: center; gap: 8px; padding: 4px 2px; }
.oa-avatar { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 50%; background: var(--oa-accent-bg,#e7eded); color: var(--oa-accent,#4f6f6a); font-size: 10px; font-weight: 700; }
.oa-user-name { flex: 1; font-size: 13px; }
.oa-user-local { color: var(--oa-text-muted,#5c5c5c); font-size: 11px; border: 1px solid var(--oa-border,#d9d9d9); border-radius: 999px; padding: 1px 7px; }

.oa-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; min-height: 100vh; min-height: 100dvh; }
.oa-center { flex: 1; width: 100%; max-width: 935px; margin: 0 auto; padding: 28px 32px 232px; }
.oa-chat-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 28px; }
.oa-chat-heading { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.oa-chat-title { font-size: 20px; font-weight: 700; letter-spacing: -.2px; }
.oa-chat-subtitle { color: var(--oa-text-muted,#5c5c5c); font-size: 11px; font-family: ui-monospace, monospace; }
.oa-chat-actions { display: flex; gap: 4px; flex: none; }
.oa-messages { display: flex; flex-direction: column; }
.oa-turn { max-width: 100%; }
.oa-turn-user { align-items: flex-end; margin-bottom: 24px; }
.oa-user-bubble { max-width: 82%; padding: 9px 14px; border-radius: 12px; background: var(--oa-surface-2,#ececec); color: var(--oa-text,#1a1a1a); overflow-wrap: anywhere; }
.oa-turn-meta { display: flex; align-items: center; gap: 12px; margin-top: 6px; color: var(--oa-text-muted,#5c5c5c); font-size: 11px; }
.oa-turn-assistant { margin-bottom: 30px; }
.oa-assistant-name { font-size: 13px; font-weight: 700; margin-bottom: 6px; }
.oa-assistant-body { color: var(--oa-text-secondary,#3d3d3d); }
.oa-assistant-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.oa-empty-state p { margin: 0; color: var(--oa-text-secondary,#3d3d3d); line-height: 1.6; }
.oa-inline-approval { display: flex; flex-direction: column; gap: 6px; margin-bottom: 18px; padding: 12px 14px; border: 1px solid var(--oa-warning-border,#c9bda0); border-radius: 12px; background: var(--oa-warning-bg,#f1efe8); }
.oa-inline-approval code { overflow-wrap: anywhere; font-size: 12px; color: var(--oa-warning,#73613a); }
.oa-inline-approval small { color: var(--oa-warning,#73613a); }
.oa-inline-approval-actions { display: flex; gap: 8px; }
.oa-inline-approval-actions button { border: 1px solid var(--oa-warning-border,#c9bda0); border-radius: 8px; background: var(--oa-surface,#ffffff); padding: 4px 10px; font-size: 12px; }
.oa-text-btn { border: 0; background: transparent; color: var(--oa-text-muted,#5c5c5c); font-size: 12px; padding: 2px 4px; border-radius: 6px; }
.oa-text-btn:hover { color: var(--oa-accent,#4f6f6a); background: var(--oa-accent-bg,#e7eded); }
.oa-code-card { border: 1px solid var(--oa-border,#d9d9d9); border-radius: 12px; background: var(--oa-code-bg,#ececec); overflow: hidden; margin-top: 8px; }
.oa-code-head { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; border-bottom: 1px solid var(--oa-border,#d9d9d9); }
.oa-code-lang { color: var(--oa-text-muted,#5c5c5c); font-size: 11px; font-family: ui-monospace, monospace; }
.oa-code-copy { border: 0; border-radius: 6px; background: transparent; color: var(--oa-accent,#4f6f6a); font-size: 11px; padding: 3px 8px; }
.oa-code-copy:hover { background: var(--oa-accent-bg,#e7eded); }
.oa-code-pre { margin: 0; padding: 12px 14px; overflow: auto; font: 13px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--oa-code-text,#262626); tab-size: 4; white-space: pre; overflow-wrap: normal; }

.oa-composer-dock {
  position: sticky; bottom: 0; z-index: 15;
  display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 20px 16px 18px;
  background: linear-gradient(to bottom, transparent, var(--oa-surface,#ffffff) 24%);
}
.oa-composer-shell { position: relative; width: min(935px, calc(100% - 24px)); }
.oa-composer-shell [data-testid="composer"] {
  border: 1px solid var(--oa-border,#d9d9d9) !important; border-radius: 24px !important;
  padding: 12px 16px 8px !important; background: var(--oa-surface,#ffffff) !important;
  box-shadow: 0 8px 28px rgba(0,0,0,.07); font-size: 15px !important;
}
.oa-composer-shell [data-testid="composer"] textarea {
  border: 0 !important; border-radius: 0 !important; background: transparent !important;
  padding: 6px 2px !important; min-height: 72px; font-size: 15px !important;
}
.oa-composer-shell [data-testid="composer"] button {
  border-radius: 999px !important; border: 1px solid var(--oa-border,#d9d9d9) !important;
  background: var(--oa-bg,#f4f4f4) !important; font-size: 13px !important; padding: 6px 14px !important;
}
.oa-composer-shell [data-testid="composer"] button:disabled { opacity: .45; cursor: not-allowed; }
.oa-generation-actions { display: flex; align-items: center; gap: 8px; padding: 6px 4px 0; font-size: 12px; }
/* OA-ERROR-TOAST-V2: machine/test text stays in the DOM but is not shown; the
   visible prompt is the compact toast. */
.oa-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.oa-error-toast {
  position: fixed; top: 64px; right: 16px; z-index: 80;
  display: flex; align-items: center; gap: 8px;
  width: max-content; max-width: min(360px, calc(100vw - 24px));
  padding: 8px 10px;
  border: 1px solid var(--oa-error-border,#caa9a5);
  border-radius: 10px;
  background: var(--oa-error-bg,#f3e8e6);
  color: var(--oa-error,#774545);
  font-size: 12px; line-height: 1.45;
  box-shadow: var(--oa-shadow-md,0 10px 28px rgba(0,0,0,.14));
}
.oa-error-toast-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.oa-error-toast-action {
  flex: none; padding: 3px 8px; font-size: 11px; cursor: pointer;
  border: 1px solid var(--oa-error-border,#caa9a5); border-radius: 7px;
  background: var(--oa-surface,#fffdf7); color: inherit;
}
.oa-error-toast-action:hover { background: var(--oa-surface-2,#f0eadc); }
.oa-error-toast-close {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 20px; height: 20px; padding: 0; border: 0; border-radius: 50%;
  background: transparent; color: inherit; font-size: 12px; line-height: 1; cursor: pointer;
}
.oa-error-toast-close:hover { background: var(--oa-error-border,#caa9a5); }
/* OA-ERROR-PLAIN: historical transcript failure — one Chinese line, collapsed
   raw detail behind 详情, one-click dismiss. Wraps on ~540px, no fixed width. */
.oa-transcript-error {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  max-width: 640px; padding: 7px 10px;
  border: 1px solid var(--oa-error-border,#caa9a5);
  border-radius: 10px;
  background: var(--oa-error-bg,#f3e8e6);
  color: var(--oa-error,#774545);
  font-size: 13px; line-height: 1.45;
}
.oa-transcript-error-text { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
.oa-transcript-error-toggle,
.oa-transcript-error-close {
  flex: none; padding: 2px 8px; border: 1px solid transparent; border-radius: 7px;
  background: transparent; color: inherit; font: inherit; font-size: 12px; cursor: pointer;
}
.oa-transcript-error-close {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; min-height: 22px; padding: 0; border-radius: 50%;
}
.oa-transcript-error-toggle:hover,
.oa-transcript-error-close:hover { background: var(--oa-error-border,#caa9a5); }
.oa-transcript-error-detail {
  flex: 1 1 100%; padding: 6px 8px; border-radius: 7px;
  background: var(--oa-surface-2,#f0eadc); font-size: 12px;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.oa-generation-actions-status { flex: 1; min-width: 0; color: var(--oa-text-muted,#5c5c5c); overflow-wrap: anywhere; }
.oa-generation-stop, .oa-generation-retry { flex: none; border-radius: 999px; padding: 5px 12px; font-size: 12px; }
.oa-generation-stop { border: 1px solid var(--oa-warning-border,#c9bda0); background: var(--oa-warning-bg,#f1efe8); color: var(--oa-warning,#73613a); }
.oa-generation-retry { border: 1px solid var(--oa-accent-border,#b5c1be); background: var(--oa-accent-bg,#e7eded); color: var(--oa-accent,#4f6f6a); }
.oa-composer-tools { position: relative; display: flex; align-items: center; gap: 8px; padding: 6px 4px 2px; }
.oa-round-tool { width: 32px; height: 32px; border-radius: 50%; border: 1px solid var(--oa-border,#d9d9d9); background: var(--oa-surface,#ffffff); font-size: 18px; line-height: 1; }
.oa-composer-hint { flex: 1; color: var(--oa-text-muted,#5c5c5c); font-size: 12px; }
.oa-model-btn { border: 1px solid var(--oa-border,#d9d9d9); border-radius: 999px; background: var(--oa-surface,#ffffff); padding: 4px 10px; font-size: 12px; color: var(--oa-text-secondary,#3d3d3d); }
.oa-theme-toggle { flex: none; border: 1px solid var(--oa-border,#d9d9d9); border-radius: 999px; background: var(--oa-surface,#ffffff); color: var(--oa-text-secondary,#3d3d3d); font-size: 12px; padding: 4px 10px; white-space: nowrap; }
.oa-plus-wrap, .oa-model-wrap { position: relative; }
.oa-popover { position: absolute; bottom: calc(100% + 8px); z-index: 25; border: 1px solid var(--oa-border,#d9d9d9); border-radius: 12px; background: var(--oa-surface,#ffffff); box-shadow: 0 10px 30px rgba(0,0,0,.1); }
.oa-plus-menu { left: 0; display: flex; flex-direction: column; min-width: 228px; padding: 6px; font-size: 13px; }
.oa-plus-menu button { display: flex; flex-direction: column; gap: 2px; border: 0; border-radius: 8px; background: transparent; padding: 7px 8px; text-align: left; }
.oa-plus-menu button:hover { background: var(--oa-surface-2,#ececec); }
.oa-plus-menu small { color: var(--oa-text-muted,#5c5c5c); font-size: 11px; }


.oa-right {
  position: relative; z-index: 30; display: flex; flex-direction: column;
  flex: 0 0 auto; width: clamp(320px, 30vw, 380px); max-width: 380px;
  min-height: 100vh; min-height: 100dvh;
  background: var(--oa-surface,#ffffff); border-left: 1px solid var(--oa-border,#d9d9d9);
  box-shadow: -8px 0 28px rgba(0,0,0,.04);
}
.oa-app[data-right-open="false"] .oa-right { display: none; }
.oa-app[data-right-full="true"] .oa-right { width: min(900px, 86vw); max-width: 900px; }
.oa-right-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 18px; border-bottom: 1px solid var(--oa-border,#d9d9d9); font-size: 15px; }
.oa-right-actions { display: flex; gap: 8px; }
.oa-right-scroll { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px 36px; overflow: auto; }
.oa-panel-section { padding: 12px; border: 1px solid var(--oa-border,#d9d9d9); border-radius: 14px; background: var(--oa-surface,#ffffff); }
.oa-panel-note { display: block; margin-top: 4px; color: var(--oa-text-muted,#5c5c5c); font-size: 11px; font-weight: 400; line-height: 1.5; }
.oa-panel-section section { border: 0 !important; box-shadow: none !important; padding: 0 !important; }
.oa-toolbar { display: flex; gap: 8px; margin-bottom: 10px; }
.oa-small-btn { border: 1px solid var(--oa-border,#d9d9d9); border-radius: 999px; background: var(--oa-accent-bg,#e7eded); color: var(--oa-accent,#4f6f6a); padding: 5px 12px; font-size: 12px; }

.oa-backdrop { display: none; }

@media (min-width: 1280px) {
  .oa-sidebar { padding-left: 18px; padding-right: 18px; }
  .oa-center { padding-left: 36px; padding-right: 36px; }
  .oa-right { width: 380px; }
}
@media (max-width: 767px) {
  .oa-sidebar {
    position: fixed; top: 0; bottom: 0; left: 0; z-index: 60;
    width: min(84vw, 320px); max-width: 320px; flex-basis: auto;
    transform: translateX(-100%); box-shadow: 12px 0 32px rgba(0,0,0,.14);
  }
  .oa-app[data-drawer-open="true"] .oa-sidebar { transform: translateX(0); }
  .oa-app[data-sidebar-collapsed="true"] .oa-sidebar { width: min(84vw, 320px); padding-left: 14px; padding-right: 14px; }
  .oa-app[data-sidebar-collapsed="true"] .oa-sidebar .oa-brand-name,
  .oa-app[data-sidebar-collapsed="true"] .oa-sidebar .oa-tab,
  .oa-app[data-sidebar-collapsed="true"] .oa-sidebar .oa-tab-panel,
  .oa-app[data-sidebar-collapsed="true"] .oa-sidebar .oa-sidebar-bottom { display: revert; }
  .oa-hamburger, .oa-mobile-menu { display: inline-flex; }
  .oa-collapse-btn { display: none; }
  .oa-chat-header { min-height: 44px; align-items: center; }
  .oa-app[data-drawer-open="true"] .oa-backdrop { display: block; position: fixed; inset: 0; z-index: 55; border: 0; background: var(--oa-scrim,rgba(0,0,0,.38)); }
  .oa-main { width: 100%; }
  .oa-center { padding: 18px 16px 224px; }
  .oa-chat-title { font-size: 18px; }
  .oa-chat-header { margin-bottom: 20px; }
  .oa-composer-dock { padding: 10px 12px 14px; }
  .oa-composer-shell { width: 100%; }
  .oa-error-toast { top: 56px; left: 12px; right: 12px; width: auto; max-width: none; }
  /* Narrow screens: a bottom sheet, never a full-height page takeover. */
  .oa-right {
    position: fixed; top: auto; right: 0; bottom: 0; left: 0; z-index: 70;
    width: 100%; max-width: 100%; height: 62vh; height: 62dvh;
    min-height: 0; max-height: 62dvh; border-left: 0; border-top: 1px solid var(--oa-border,#d9d9d9);
    border-radius: 18px 18px 0 0; box-shadow: 0 -12px 32px rgba(0,0,0,.16);
  }
  .oa-app[data-right-full="true"] .oa-right { width: 100%; max-width: 100%; height: 62dvh; }
  .oa-right-header { position: relative; padding-top: 20px; }
  .oa-right-header::before {
    content: ""; position: absolute; top: 8px; left: 50%; transform: translateX(-50%);
    width: 36px; height: 4px; border-radius: 2px; background: var(--oa-border-strong,#b8b8b8);
  }
  .oa-right-actions [data-testid="right-fullscreen"] { display: none; }
  .oa-right-scroll { padding-bottom: calc(24px + env(safe-area-inset-bottom)); }
}

/* ---- global search (real local retrieval) ---- */
.oa-gsearch-layer {
  position: fixed; inset: 0; z-index: 100;
  display: flex; align-items: flex-start; justify-content: center;
  padding: 12vh 16px 16px;
}
.oa-gsearch-scrim {
  position: absolute; inset: 0; border: 0;
  background: var(--oa-scrim,rgba(0,0,0,.38));
}
.oa-gsearch-panel {
  position: relative; z-index: 1; width: 100%; max-width: 620px;
  display: flex; flex-direction: column; gap: 8px;
  padding: 12px; border-radius: 14px; background: var(--oa-surface,#ffffff);
  border: 1px solid var(--oa-border,#d9d9d9); box-shadow: 0 18px 48px rgba(0,0,0, .22);
}
.oa-gsearch-input {
  width: 100%; font: inherit; padding: 10px 12px;
  border: 1px solid var(--oa-border-strong,#b8b8b8); border-radius: 10px; outline: none; color: inherit;
}
.oa-gsearch-input:focus { border-color: var(--oa-text-muted,#5c5c5c); box-shadow: 0 0 0 3px var(--oa-accent-border,#b5c1be); }
.oa-gsearch-hint { margin: 2px 4px; font-size: 13px; color: var(--oa-text-muted,#5c5c5c); }
.oa-gsearch-results { list-style: none; margin: 0; padding: 0; max-height: 46vh; overflow-y: auto; }
.oa-gsearch-item {
  display: flex; flex-direction: column; gap: 2px; width: 100%; text-align: left;
  padding: 8px 10px; border: 0; border-radius: 9px; background: transparent;
}
.oa-gsearch-item[data-active="true"] { background: var(--oa-surface-2,#ececec); }
.oa-gsearch-title { font-weight: 600; font-size: 14px; }
.oa-gsearch-snippet { font-size: 12.5px; color: var(--oa-text-secondary,#3d3d3d); overflow-wrap: anywhere; }
.oa-gsearch-snippet mark { background: var(--oa-highlight,#dedac9); color: inherit; border-radius: 3px; padding: 0 1px; }
.oa-gsearch-foot {
  display: flex; justify-content: space-between; gap: 8px;
  font-size: 11.5px; color: var(--oa-text-muted,#5c5c5c); border-top: 1px solid var(--oa-border,#d9d9d9); padding-top: 6px;
}
.oa-gsearch-foot kbd {
  font: inherit; font-size: 11px; padding: 0 4px; margin-right: 2px;
  border: 1px solid var(--oa-border,#d9d9d9); border-bottom-width: 2px; border-radius: 4px; background: var(--oa-surface-2,#ececec);
}
@media (max-width: 640px) {
  .oa-gsearch-layer { padding: 8vh 10px 10px; }
  .oa-gsearch-results { max-height: 56vh; }
}
/* ---- one-agent v2: compact, tokenised shell -------------------------------- */
.oa-app { font-size: 14px; line-height: 1.55; }
.oa-app button, .oa-app input, .oa-app select, .oa-app textarea {
  border-radius: var(--oa-radius-sm, 8px);
  min-height: 32px;
  font-size: 13px;
  transition: background-color .14s ease, border-color .14s ease, transform .14s ease, opacity .14s ease;
}
.oa-app button:active { transform: translateY(1px); }
.oa-app svg.oa-icon { flex: none; vertical-align: middle; }
.oa-chat-title { font-size: 18px !important; font-weight: 700; white-space: nowrap; overflow-wrap: normal; }
.oa-chat-subtitle { white-space: nowrap; }
.oa-chat-actions [data-testid="theme-toggle"] {
  padding: 5px 10px !important; font-size: 12px !important; white-space: nowrap !important;
  line-height: 1.4 !important; display: inline-flex; align-items: center;
}
.oa-readonly-banner { white-space: nowrap; overflow-wrap: normal; font-size: 12px; padding: 5px 12px; }
.oa-inline-error { margin: 6px 0 0; font-size: 12px; color: var(--oa-error, #7c4a4a); }
.oa-drawer-close { display: none; }
.oa-user-name { flex: 0 0 auto; min-width: 0; white-space: nowrap; overflow-wrap: normal; font-size: 12px; }
.oa-user-local { margin-left: auto; }
.oa-empty-state {
  margin: 24px auto; max-width: 520px; padding: 18px 20px;
  border: 1px solid var(--oa-border, #d9d9d9); border-radius: var(--oa-radius-lg, 14px);
  background: var(--oa-surface-2, #ececec);
}
.oa-empty-hint { margin: 0 0 12px; font-size: 13px; color: var(--oa-text-secondary, #3d3d3d); }
.oa-empty-example {
  display: block; width: 100%; text-align: left; font: inherit; font-size: 12px;
  border: 1px solid var(--oa-accent-border, #b5c1be); background: var(--oa-surface, #fff);
  color: var(--oa-accent, #4f6f6a); border-radius: 10px; padding: 8px 12px;
}
.oa-empty-example::before { content: "示例 · "; color: var(--oa-text-muted, #5c5c5c); }
.oa-empty-example:hover { background: var(--oa-accent-bg, #e7eded); }
.oa-send-reason { margin: 0 4px 2px; font-size: 12px; color: var(--oa-text-muted, #5c5c5c); }
/* OA-VAULT-FLOW: one calm block, one action — not a red wall of error text. */
.oa-credential-guide {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
  margin: 0 4px 2px; padding: 6px 10px; font-size: 12px; line-height: 1.5;
  border: 1px solid var(--oa-error-border, #cdb0b0); border-radius: var(--oa-radius, 10px);
  background: var(--oa-error-bg, #f2ebeb); color: var(--oa-error, #7c4a4a);
}
.oa-credential-guide[data-action="none"] { border-color: var(--oa-border, #d9d9d9); background: var(--oa-surface-2, #ececec); color: var(--oa-text, #2b2b2b); }
.oa-credential-guide .oa-text-btn { color: inherit; font-weight: 600; text-decoration: underline; }
.oa-skeleton { display: flex; flex: 1; flex-direction: column; gap: 5px; max-width: 240px; }
.oa-skeleton i { display: block; height: 8px; border-radius: 4px; background: var(--oa-surface-3, #dedede); animation: oa-pulse 1.1s ease-in-out infinite; }
.oa-skeleton i:nth-child(2) { width: 76%; }
.oa-skeleton i:nth-child(3) { width: 48%; }
@keyframes oa-pulse { 50% { opacity: .38; } }
.oa-composer-tools { flex-wrap: nowrap; }
.oa-plus-menu { bottom: auto; top: calc(100% + 8px); left: 0; min-width: 180px; }
.oa-app[data-plus-open="true"] .oa-composer-dock { padding-bottom: 112px; }
.oa-plus-menu button small { display: none; }
.oa-model-btn { display: inline-flex; align-items: center; gap: 6px; max-width: 210px; overflow: hidden; white-space: nowrap; }
.oa-model-btn .oa-model-btn-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oa-model-btn svg { flex: none; }

/* ---- Composer model picker --------------------------------------------
 * Portalled to <body> and placed with viewport coordinates (see
 * measureModelMenu) so no ancestor's overflow/stacking context can clip it:
 * the composer dock, the left sidebar and the right panel all paint below.
 */
.oa-model-menu-layer { position: fixed; inset: 0; z-index: 200; pointer-events: none; }
.oa-model-menu {
  position: fixed; z-index: 201; pointer-events: auto;
  display: flex; flex-direction: column; min-width: min(240px, calc(100vw - 20px));
  border: 1px solid var(--oa-border, #d9d9d9); border-radius: 14px;
  background: var(--oa-surface, #fff); box-shadow: 0 18px 44px rgba(0, 0, 0, .18);
  overflow: hidden;
}
.oa-model-search { display: flex; align-items: center; gap: 6px; flex: none; padding: 8px 10px; border-bottom: 1px solid var(--oa-border, #d9d9d9); background: var(--oa-surface, #fff); color: var(--oa-text-muted, #5c5c5c); }
.oa-model-search input { flex: 1; min-width: 0; border: 0; background: transparent; padding: 2px 0; font: inherit; font-size: 13px; color: var(--oa-text, #1a1a1a); outline: none; }
.oa-model-clear { flex: none; border: 0; background: transparent; padding: 0 4px; font-size: 14px; line-height: 1; color: var(--oa-text-muted, #5c5c5c); }
.oa-model-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 4px 6px 8px; }
.oa-model-section + .oa-model-section { margin-top: 2px; }
.oa-model-section-head {
  display: flex; align-items: center; gap: 6px; width: 100%;
  border: 0; background: transparent; padding: 7px 6px 3px;
  font-size: 11px; letter-spacing: .4px; text-transform: uppercase;
  color: var(--oa-text-muted, #5c5c5c); text-align: left;
}
.oa-model-section-head svg { margin-left: auto; transition: transform .12s ease; }
.oa-model-section-head[data-expanded="false"] svg { transform: rotate(-90deg); }
.oa-model-section-static { padding: 7px 6px 3px; font-size: 11px; letter-spacing: .4px; text-transform: uppercase; color: var(--oa-text-muted, #5c5c5c); }
.oa-model-section-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oa-model-section-count { flex: none; font-size: 10px; opacity: .7; }
.oa-model-item { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; column-gap: 2px; border-radius: 8px; }
.oa-model-item:hover { background: var(--oa-surface-2, #ececec); }
.oa-model-row { display: flex; align-items: center; gap: 8px; min-width: 0; border: 0; border-radius: 8px; background: transparent; padding: 6px 8px; font-size: 13px; text-align: left; }
.oa-model-row[data-active="true"] { color: var(--oa-accent, #4f6f6a); font-weight: 700; }
.oa-model-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oa-model-provider { flex: none; min-width: 62px; font-size: 10px; color: var(--oa-text-muted, #5c5c5c); }
.oa-model-count { flex: none; font-size: 10px; color: var(--oa-text-muted, #5c5c5c); border: 1px solid var(--oa-border, #d9d9d9); border-radius: 999px; padding: 0 5px; }
.oa-model-expand, .oa-model-fav { border: 0; background: transparent; padding: 4px 6px; line-height: 1; color: var(--oa-text-muted, #5c5c5c); }
.oa-model-expand { opacity: .55; }
.oa-model-expand[aria-expanded="true"] svg { transform: rotate(180deg); }
.oa-model-fav { font-size: 13px; opacity: .3; }
.oa-model-fav[data-favorited="true"] { opacity: 1; color: var(--oa-warning, #73613a); }
.oa-model-variants { grid-column: 1 / -1; margin: 0 0 4px 14px; padding-left: 6px; border-left: 1px dashed var(--oa-border, #d9d9d9); }
.oa-model-variants .oa-model-row { padding: 3px 6px; font-size: 12px; }
.oa-model-variants .oa-model-item:hover { background: transparent; }
.oa-model-variants .oa-model-row:hover { background: var(--oa-surface-2, #ececec); }
.oa-model-empty { margin: 12px 8px; font-size: 12px; color: var(--oa-text-muted, #5c5c5c); }
.oa-right-scrim { display: none; }
.oa-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
.oa-panel-section { border-radius: var(--oa-radius-lg, 14px); box-shadow: var(--oa-shadow-sm, 0 1px 3px rgba(0,0,0,.06)); }
.oa-panel-note { margin: 2px 0 8px; font-size: 11px; line-height: 1.45; }
.oa-field { display: flex; flex-direction: column; gap: 3px; margin: 7px 0; font-size: 12px; color: var(--oa-text-secondary, #3d3d3d); }
.oa-field input { width: 100%; padding: 6px 9px; border: 1px solid var(--oa-border, #d9d9d9); }
/* 「去配置」落点：一次性高亮，不常驻。 */
.oa-field input.oa-field-attention { border-color: var(--oa-accent, #4f6f6a); box-shadow: 0 0 0 3px var(--oa-accent-bg, #e7eded); }
.oa-config-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 6px; font-size: 12px; }
.oa-config-row select { padding: 4px 8px; border: 1px solid var(--oa-border, #d9d9d9); }
.oa-detail-line { margin-top: 4px; font-size: 11px; color: var(--oa-text-muted, #5c5c5c); overflow-wrap: anywhere; }
.oa-dev-state { font-size: 11px; color: var(--oa-text-muted, #5c5c5c); }
.oa-dev-state[data-on="true"] { color: var(--oa-success, #476b4f); }
.oa-switch-row { display: flex; align-items: center; gap: 8px; font-size: 12px; cursor: pointer; }
.oa-switch-row input { width: 15px; height: 15px; margin: 0; cursor: pointer; accent-color: var(--oa-accent, #38695f); }
.oa-saved { font-size: 11px; color: var(--oa-success, #476b4f); animation: oa-fade 1.4s ease forwards; }
@keyframes oa-fade { 70% { opacity: 1; } 100% { opacity: 0; } }
.oa-advanced-inline { margin-top: 8px; border-top: 1px solid var(--oa-border, #d9d9d9); padding-top: 6px; }
.oa-advanced-inline > summary, .oa-debug-details > summary {
  cursor: pointer; font-size: 12px; color: var(--oa-text-muted, #5c5c5c); padding: 4px 2px;
  list-style: none; user-select: none;
}
.oa-advanced-inline > summary::before, .oa-debug-details > summary::before { content: "▸ "; }
.oa-advanced-inline[open] > summary::before, .oa-debug-details[open] > summary::before { content: "▾ "; }
.oa-debug-details { display: flex; flex-direction: column; gap: 12px; }
.oa-tree-section { max-height: 30vh; }
.oa-toast {
  position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); z-index: 120;
  display: flex; align-items: center; gap: 10px; max-width: min(560px, calc(100% - 24px));
  padding: 8px 16px; border-radius: 999px; background: var(--oa-text, #1a1a1a); color: var(--oa-surface, #fff);
  font-size: 12px; box-shadow: var(--oa-shadow-md, 0 8px 24px rgba(0,0,0,.18)); animation: oa-toast-in .18s ease;
}
.oa-toast-text { min-width: 0; overflow-wrap: anywhere; }
.oa-toast-action {
  flex: none; border: 1px solid currentColor; border-radius: 999px; background: transparent;
  color: inherit; font: inherit; padding: 2px 10px; cursor: pointer;
}
.oa-toast-action:hover { background: rgba(255,255,255,.16); }
@keyframes oa-toast-in { from { opacity: 0; transform: translate(-50%, 8px); } }
@media (max-width: 767px) {
  .oa-app[data-drawer-open="true"] .oa-drawer-close { display: inline-flex; }
  .oa-app[data-drawer-open="true"] .oa-collapse-btn { display: none; }
  .oa-backdrop { z-index: 65; }
  .oa-sidebar { z-index: 70; }
  .oa-right-scrim { display: block; position: fixed; inset: 0; z-index: 69; border: 0; background: var(--oa-scrim, rgba(0,0,0,.38)); }
  .oa-right { z-index: 72; height: 54dvh; max-height: 54dvh; }
  .oa-app[data-right-full="true"] .oa-right { height: 72dvh; max-height: 72dvh; }
  .oa-chat-title { font-size: 17px !important; }
  .oa-center { padding-bottom: 168px; }
  .oa-composer-hint { display: none; }
  .oa-model-btn { max-width: 168px; }
  .oa-panel-section form { grid-template-columns: minmax(0, 1fr) !important; }
  .oa-panel-section form input, .oa-panel-section form button { min-width: 0; width: 100%; }
}
@media (prefers-reduced-motion: reduce) {
  .oa-app *, .oa-app *::before, .oa-app *::after { animation: none !important; transition: none !important; }
}

.oa-gsearch-panel { position: relative; }
.oa-gsearch-close {
  position: absolute; top: 8px; right: 8px; width: 28px; height: 28px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--oa-border, #d9d9d9); border-radius: 8px;
  background: var(--oa-surface-2, #ececec); color: var(--oa-text-muted, #5c5c5c);
}
.oa-gsearch-input { padding-right: 40px !important; }

`;

export default Wave3App;