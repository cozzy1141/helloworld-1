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

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";

import { createExecutionBackends } from "../execution/backends.ts";
import { createToolLoop, type ToolLoop } from "../agent/toolLoop.ts";
import { runGenerationTurn } from "../agent/turn.ts";
import { AgentQueues } from "../agent/queues.ts";
import { TaskStore, createMemoryTaskPersistence } from "../agent/taskStore.ts";
import type { SessionEntry } from "../compaction/entries.ts";
import { CronStore, createMemoryCronPersistence, type CreateScheduleInput } from "../cron/schedules.ts";
import { createCronTicker, type CronTicker } from "../cron/wake.ts";
import { Budget, type BudgetSnapshot } from "../execution/budget.ts";
import { lookupModel, makePriceCost, type CatalogSnapshot } from "../providers/catalog.ts";
import { createGatewayStreamFn } from "../providers/gateway-stream.ts";
import { attemptUsageId, UsageLedger } from "../providers/metering.ts";
import { createProviderRegistry, type ProviderRegistry } from "../providers/registry.ts";
import {
  catalogMeta,
  catalogSnapshot,
  loadSettings,
  modelOptions,
  saveSettings,
  type AppSettings,
} from "../providers/settings.ts";
import { SessionManager } from "../session/manager.ts";
import { Approval, ApprovalController } from "../ui/Approval.tsx";
import { BudgetGate } from "../ui/BudgetGate.tsx";
import { Composer } from "../ui/Composer.tsx";
import { CronPanel } from "../ui/CronPanel.tsx";
import { DiffPreview, type FileChange } from "../ui/DiffPreview.tsx";
import { McpToolsPanel } from "../ui/McpToolsPanel.tsx";
import { SessionTree } from "../ui/SessionTree.tsx";
import { TaskPanel } from "../ui/TaskPanel.tsx";
import { Terminal, TerminalBuffer, runCommandToBuffer } from "../ui/Terminal.tsx";
import type { ExecutionBackend, ExecutionBackendKind } from "../contracts/execution-backend.ts";
import type { Tool } from "../contracts/tool.ts";
import type { VFS } from "../contracts/vfs.ts";
import type { McpToolSource } from "../tools/mcpTools.ts";
import { McpToolRegistry } from "./mcp-registry.ts";

export interface Wave3AppOptions {
  systemPrompt?: string;
  /** Pure-frontend backend (WebContainer / Pyodide / QuickJS). None → command echo. */
  executionBackend?: ExecutionBackend;
  /** Browser-only backends exposed to model tool calls, keyed by contract kind. */
  executionBackends?: Partial<Record<ExecutionBackendKind, ExecutionBackend>>;
  /** Host-owned VFS used by ToolLoop for OPFS overflow (optional). */
  vfs?: VFS;
  /** Post-write lint/test gate options for ToolLoop (optional). */
  lintTest?: ConstructorParameters<typeof ToolLoop>[0]["lintTest"];
  /** Files whose diffs the agent proposed; rendered for accept/reject review. */
  proposedChanges?: FileChange[];
  /** Connected MCP clients (Streamable HTTP through the Worker proxy). */
  mcpSources?: McpToolSource[];
  /** Fail-closed default: write tools stay hidden unless explicitly allowlisted. */
  mcpReadOnlyMode?: boolean;
  mcpAllowWriteTools?: string[];
  budgetLimits?: ConstructorParameters<typeof Budget>[0];
  /**
   * Stored per-session id to reuse on restore (from the session JSONL header).
   * Omitted for a brand-new session, which generates a fresh UUID.
   */
  opencodeSessionId?: string;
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
  /** models.dev snapshot (vendored, never fetched at runtime). */
  catalog: CatalogSnapshot;
  catalogAsOf: string;
  /** Frozen usage/cost ledger fed by every Pi assistant message. */
  usage: UsageLedger;
  systemPrompt: string;
  runCommand?: (command: string, buffer: TerminalBuffer) => Promise<void>;
  /** Tool-call loop bound to the injected browser backends and this session's budget. */
  toolLoop?: ToolLoop;
  /** Contract tools declared to the generation turn (empty when no backend). */
  generationTools: Tool[];
}

const SYSTEM_PROMPT =
  "You are the one-agent assistant. Sessions are a JSONL tree; tools run either in a browser sandbox " +
  "(WebContainer/Pyodide/QuickJS) or through the Worker MCP proxy.";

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
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Wave 3 App 外壳已挂载（预览构建，首页未切换）。" }],
    timestamp: new Date().toISOString(),
  });
  // Demo metadata entries so the preview shell exercises the four Pi entry
  // kinds that previously fell back to the generic "?" node.
  const metaDemo: SessionEntry[] = [
    {
      type: "thinking_level_change",
      id: "demo-thinking-level",
      parentId: null,
      timestamp: new Date().toISOString(),
      thinkingLevel: "high",
    },
    {
      type: "label",
      id: "demo-label",
      parentId: null,
      timestamp: new Date().toISOString(),
      label: "wave4-entry-rendering",
    },
    {
      type: "custom",
      id: "demo-custom",
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "wave4.demo",
      data: { source: "preview shell" },
    },
    {
      type: "system_checkpoint",
      id: "demo-system-checkpoint",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "system", content: "Wave 4 演示系统提示快照" },
      meta: { checkpoint: true },
    },
  ];
  for (const entry of metaDemo) manager.append(entry);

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
  const initialSettings = loadSettings();
  usage.setActiveModel(initialSettings.provider, initialSettings.modelId);
  const approvals = new ApprovalController({ mode: "ask" });
  const terminal = new TerminalBuffer();
  terminal.pushLine("system", "Wave 3 shell ready · MCP via Worker (Streamable HTTP) · sandbox = WebContainer/Pyodide");

  const mcp = new McpToolRegistry({
    readOnlyMode: options.mcpReadOnlyMode ?? true,
    allowWriteTools: options.mcpAllowWriteTools ?? [],
  });
  if (options.mcpSources?.length) await mcp.addSources(options.mcpSources);

  const runCommand = options.executionBackend
    ? (command: string, buffer: TerminalBuffer) => runCommandToBuffer(options.executionBackend!, command, buffer)
    : undefined;

  // One backend is enough for manual terminal commands; model tool calls need
  // all three browser runtimes, created lazily from host-injected factories.
  // An injected map replaces the defaults (used by tests / host overrides).
  const backends: Partial<Record<ExecutionBackendKind, ExecutionBackend>> =
    options.executionBackends && Object.keys(options.executionBackends).length > 0
      ? { ...options.executionBackends }
      : createExecutionBackends();
  if (options.executionBackend) backends[options.executionBackend.kind] = options.executionBackend;
  if (Object.keys(backends).length > 0) budget.start();
  const toolLoop = Object.keys(backends).length > 0
    ? createToolLoop({
        backends,
        budget,
        ...(options.vfs ? { vfs: options.vfs } : {}),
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
  const generationTools: Tool[] = toolLoop ? [toolLoop.asTool()] : [];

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
    proposedChanges: options.proposedChanges ?? [],
    registry,
    catalog,
    catalogAsOf,
    usage,
    systemPrompt: options.systemPrompt ?? SYSTEM_PROMPT,
    ...(runCommand ? { runCommand } : {}),
    ...(toolLoop ? { toolLoop } : {}),
    generationTools,
  };
}

export interface Wave3AppProps {
  services: Wave3Services;
}

interface GenerationState {
  phase: "idle" | "streaming" | "done" | "error";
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

export function Wave3App({ services }: Wave3AppProps): ReactElement {
  const { manager, opencodeSessionId, queues, taskStore, cronStore, ticker, budget, approvals, terminal, mcp } = services;
  const [budgetSnapshot, setBudgetSnapshot] = useState<BudgetSnapshot>(() => budget.snapshot());
  const [, setSessionRev] = useState(0);
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [generation, setGeneration] = useState<GenerationState>(idleGeneration);
  const [usageSnapshot, setUsageSnapshot] = useState(() => services.usage.snapshot());
  const busyRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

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

  const applySettings = (next: AppSettings) => {
    saveSettings(next);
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
  };

  const updateSettings = (patch: Partial<AppSettings>) => {
    applySettings({ ...settings, ...patch });
  };

  const onSend = async (text: string) => {
    const user = userMessage(text);
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text }],
      timestamp: new Date().toISOString(),
    });
    terminal.pushLine("system", `user ▸ ${text}`);
    budget.recordTokens(Math.ceil(text.length / 4));
    setBudgetSnapshot(budget.snapshot());
    setSessionRev((value) => value + 1);

    if (busyRef.current) {
      const note = "上一条生成仍在进行；当前输入已记入会话，但未排队发送给模型。";
      manager.appendMessage({ role: "assistant", content: [{ type: "text", text: note }], timestamp: new Date().toISOString() });
      setGeneration((current) => ({ ...current, phase: "error", status: note }));
      setSessionRev((value) => value + 1);
      return;
    }

    const active = { ...settings, baseUrl: settings.baseUrl.replace(/\/$/, "") };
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

    if (!active.apiKey.trim()) {
      const note = "生成未发起：请在「模型与网关」填入自己的 API key（仅保存在浏览器 localStorage）。";
      manager.appendMessage({ role: "assistant", content: [{ type: "text", text: note }], timestamp: new Date().toISOString() });
      setGeneration((current) => ({ ...current, phase: "error", status: note, totalMs: Date.now() - startedAt }));
      setSessionRev((value) => value + 1);
      return;
    }

    busyRef.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    const prior = manager.transcript().slice(0, -1) as AgentMessage[];
    let streamText = "";
    let firstTokenMs: number | null = null;
    let providerError = "";

    const handleEvent = (event: AgentEvent) => {
      if (event.type === "tool_execution_start") {
        terminal.pushLine("command", `$ tool ${event.toolName} ${JSON.stringify(event.args)}`);
      }
      if (event.type === "tool_execution_end") {
        const output = safeError(toolResultText(event.result), active.apiKey).slice(0, 500);
        terminal.pushLine(event.isError ? "stderr" : "stdout", `[tool:${event.toolName}] ${output || (event.isError ? "failed" : "ok")}`);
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
          providerError = safeError(assistant.errorMessage || `provider stopped: ${assistant.stopReason}`, active.apiKey);
          const detail = `模型请求失败（${assistant.stopReason}）：${providerError}`;
          manager.appendMessage({
            role: "assistant",
            content: [{ type: "text", text: detail }],
            timestamp: new Date().toISOString(),
          });
          setSessionRev((value) => value + 1);
          return;
        }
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
      const streamFn = createGatewayStreamFn(provider, active, undefined, undefined, opencodeSessionId);
      const produced = await runGenerationTurn({
        model,
        systemPrompt: services.systemPrompt,
        messages: prior,
        prompt: user,
        apiKey: active.apiKey,
        streamFn,
        signal: controller.signal,
        onEvent: handleEvent,
        tools: services.generationTools,
      });
      if (providerError) throw new Error(providerError);
      const finalText = produced.map((message) => assistantText(message)).join("").trim();
      const textToShow = finalText || streamText.trim();
      if (!textToShow) throw new Error("模型返回空内容（没有可展示的生成文本）");
      manager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: textToShow }],
        timestamp: new Date().toISOString(),
      });
      setGeneration((current) => ({
        ...current,
        phase: "done",
        text: textToShow,
        status: "生成完成",
        firstTokenMs,
        totalMs: Date.now() - startedAt,
      }));
      setSessionRev((value) => value + 1);
    } catch (error) {
      const message = safeError(error, active.apiKey);
      manager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: `生成失败：${message}` }],
        timestamp: new Date().toISOString(),
      });
      setGeneration((current) => ({
        ...current,
        phase: "error",
        text: current.text,
        status: message,
        totalMs: Date.now() - startedAt,
      }));
      setSessionRev((value) => value + 1);
    } finally {
      busyRef.current = false;
      abortRef.current = null;
    }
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
  const pickerOptions = modelOptions(services.catalog);
  const selectedKey = `${settings.provider}/${settings.modelId}`;
  if (!pickerOptions.some((option) => `${option.provider}/${option.id}` === selectedKey)) {
    pickerOptions.unshift({
      provider: settings.provider,
      id: settings.modelId,
      name: settings.modelId,
      label: selectedKey,
    });
  }
  const observed = generation.phase === "done" && generation.text.trim().length > 0;

  return (
    <div data-testid="wave3-app" style={styles.app}>
      <header style={styles.appHeader}>
        <h1 style={styles.appTitle}>one-agent · Wave 3 App shell</h1>
        <span data-testid="wave3-banner" style={styles.banner}>
          预览构建 · public/index.html 未切换
        </span>
      </header>

      <section data-testid="generation-settings" style={styles.panel}>
        <div style={styles.panelTitle}>模型与网关 · 真实生成（models.dev 快照 {services.catalogAsOf}）</div>
        <div style={styles.toolbar}>
          <label>
            模型{' '}
            <select
              data-testid="model-select"
              aria-label="Model"
              value={selectedKey}
              onChange={(event) => {
                const [provider, ...rest] = event.target.value.split("/");
                updateSettings({ provider, modelId: rest.join("/") });
              }}
              style={styles.input}
            >
              {pickerOptions.map((option) => (
                <option key={`${option.provider}/${option.id}`} value={`${option.provider}/${option.id}`}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            网关 Base URL{' '}
            <input
              data-testid="gateway-base"
              aria-label="Gateway base URL"
              value={settings.baseUrl}
              onChange={(event) => updateSettings({ baseUrl: event.target.value })}
              style={{ ...styles.input, width: 260 }}
            />
          </label>
          <label>
            API key（只存 localStorage）{' '}
            <input
              data-testid="api-key"
              type="password"
              autoComplete="off"
              aria-label="API key"
              value={settings.apiKey}
              onChange={(event) => updateSettings({ apiKey: event.target.value })}
              style={{ ...styles.input, width: 220 }}
            />
          </label>
        </div>
        <div data-testid="provider-status" style={styles.hint}>
          注册表：{services.registry.status().map((status) => `${status.id}${status.enabled ? "✓" : "×"}`).join(' · ')}；
          目录快照模型 {Object.values(services.catalog.providers).reduce((sum, provider) => sum + Object.keys(provider.models).length, 0)} 个
        </div>
        <div
          data-testid="budget-store"
          data-model={selectedKey}
          data-max-tokens={budgetSnapshot.limits.maxTokens}
          style={styles.hint}
        >
          budget store · {selectedKey} · tokens 上限{' '}
          {Number.isFinite(budgetSnapshot.limits.maxTokens) ? budgetSnapshot.limits.maxTokens : '∞'}
        </div>
      </section>

      <section data-testid="generation-panel" data-state={generation.phase} style={styles.panel}>
        <div style={styles.panelTitle}>
          生成 · {generation.model || "—"} ·{' '}
          <span data-testid="generation-status" data-state={generation.phase}>
            {generation.status}
          </span>
        </div>
        <pre data-testid="generation-stream" style={styles.stream}>
          {generation.text || "（尚无生成内容）"}
        </pre>
        <div data-testid="generation-usage" style={styles.hint}>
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
          style={styles.hint}
        >
          usage store · {usageSnapshot.activeModel || '—'} · in={usageSnapshot.activeModelUsage.input} out={' '}
          {usageSnapshot.activeModelUsage.output} cost=${usageSnapshot.activeModelUsage.cost.toFixed(6)}
        </div>
        <div
          data-testid="generation-metrics"
          data-generation-observed={observed ? "true" : "false"}
          data-first-token-ms={generation.firstTokenMs ?? ""}
          data-total-ms={generation.totalMs ?? ""}
          style={styles.hint}
        >
          首 token {generation.firstTokenMs ?? "—"} ms · 总耗时 {generation.totalMs ?? "—"} ms
        </div>
      </section>

      <BudgetGate
        budget={budgetSnapshot}
        approval={{
          pending: approvalSnapshot.pending.length,
          approved: approvalSnapshot.approved,
          rejected: approvalSnapshot.rejected,
        }}
      />

      <div style={styles.grid}>
        <div style={styles.column}>
          <Composer
            queues={queues}
            isRunning={false}
            onSend={onSend}
            storageKey={false}
            placeholder="描述任务；Enter 发送"
          />
          <SessionTree manager={manager} showIds />
          <TaskPanel store={taskStore} />
        </div>
        <div style={styles.column}>
          <div style={styles.toolbar}>
            <button
              type="button"
              data-testid="approval-demo"
              style={styles.button}
              onClick={() => {
                void approvals.request({ kind: "shell", target: "npm test", reason: "示例审批请求（不会执行命令）" });
              }}
            >
              请求示例审批
            </button>
            <button
              type="button"
              data-testid="budget-demo"
              style={styles.button}
              onClick={() => {
                budget.recordToolCall();
                setBudgetSnapshot(budget.snapshot());
              }}
            >
              记一次工具调用
            </button>
          </div>
          <Approval controller={approvals} />
          <DiffPreview
            changes={services.proposedChanges}
            onApply={(accepted) => {
              terminal.pushLine("system", `已选择 ${accepted.length} 个文件（预览模式，未写盘）`);
            }}
          />
          <CronPanel
            store={cronStore}
            ticker={ticker}
            onCreate={onCreateSchedule}
            onDelete={(id) => cronStore.remove(id)}
          />
          <McpToolsPanel tools={tools} failures={mcp.failures} />
          <Terminal buffer={terminal} approval={approvals} onSubmit={onTerminal} />
        </div>
      </div>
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
      reactRoot.unmount();
    },
  };
}

const styles = {
  app: { font: "13px/1.45 ui-sans-serif, system-ui, sans-serif", color: "#111827", padding: 16, maxWidth: 1280, margin: "0 auto", display: "flex", flexDirection: "column" as const, gap: 12 } as const,
  appHeader: { display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" as const } as const,
  appTitle: { margin: 0, fontSize: 18 } as const,
  banner: { fontSize: 12, color: "#92400e", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 6, padding: "2px 8px" } as const,
  grid: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1.1fr)", gap: 16, alignItems: "start" } as const,
  column: { display: "flex", flexDirection: "column" as const, gap: 14 } as const,
  toolbar: { display: "flex", gap: 8, flexWrap: "wrap" as const, alignItems: "center" as const } as const,
  button: { padding: "3px 8px", borderRadius: 6, border: "1px solid #d1d5db", background: "#fff", cursor: "pointer", font: "inherit" } as const,
  panel: { border: "1px solid #e5e7eb", borderRadius: 8, padding: 10, background: "#fff" } as const,
  panelTitle: { fontWeight: 600, marginBottom: 6 } as const,
  hint: { fontSize: 11, color: "#6b7280", marginTop: 4 } as const,
  input: { font: "inherit", padding: "3px 6px", border: "1px solid #d1d5db", borderRadius: 6 } as const,
  stream: { margin: "6px 0", padding: 8, minHeight: 44, maxHeight: 180, overflow: "auto", background: "#f9fafb", border: "1px solid #e5e7eb", borderRadius: 6, whiteSpace: "pre-wrap" as const } as const,
};

export default Wave3App;