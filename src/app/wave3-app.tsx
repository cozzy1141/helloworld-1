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
    content: [{ type: "text", text: "Wave 3 App 外壳已挂载。" }],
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
      const note = "生成未发起：点右上角 ▤ 打开右侧面板，在「模型与网关」填入自己的 API key（仅保存在浏览器 localStorage）。";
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

  // Layout-only state. All service wiring above is untouched: the same
  // callbacks, stores and component props are simply projected into a
  // WorkBuddy-style three-zone shell (sidebar / conversation / right panel).
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const [rightFull, setRightFull] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [activeTab, setActiveTab] = useState<"new" | "library" | "experts">("new");
  const [activeTask, setActiveTask] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [plusOpen, setPlusOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [model, setModel] = useState("Auto");

  const recentTasks = [
    { title: "Wave 3 App shell 布局改版（聊天优先）", date: "刚刚" },
    { title: "整理 11 种 Session entry 的渲染与回归", date: "1分钟前" },
    { title: "MCP 服务器配置与只读工具门禁", date: "11月19日" },
    { title: "预算 / 审批 / Terminal 工作流联调", date: "11月18日" },
    { title: "一次很长的任务标题用来验证侧边栏截断与跑马灯滚动效果不会溢出", date: "11月17日" },
  ];
  const visibleTasks = recentTasks.filter((task) => task.title.toLowerCase().includes(query.trim().toLowerCase()));

  const messageText = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((block) => Boolean(block) && typeof block === "object" && (block as { type?: string }).type === "text")
      .map((block) => String((block as { text?: unknown }).text ?? ""))
      .join("");
  };
  const messages = manager.entries.filter((entry) => entry.type === "message");

  const focusComposer = () => {
    setDrawerOpen(false);
    setActiveTab("new");
    const field = document.querySelector<HTMLTextAreaElement>('[data-testid="composer"] textarea');
    field?.focus();
  };

  return (
    <div
      data-testid="wave3-app"
      className="wb-app"
      data-drawer-open={drawerOpen}
      data-right-open={rightOpen}
      data-right-full={rightFull}
      data-sidebar-collapsed={sidebarCollapsed}
    >
      <style>{WORKBUDDY_CSS}</style>

      {drawerOpen ? (
        <button
          type="button"
          className="wb-backdrop"
          data-testid="drawer-backdrop"
          aria-label="关闭侧边栏"
          onClick={() => setDrawerOpen(false)}
        />
      ) : null}

      <aside className="wb-sidebar" aria-label="主侧边栏">
        <div className="wb-brand-row">
          <button
            type="button"
            className="wb-icon-btn wb-hamburger"
            data-testid="sidebar-hamburger"
            aria-label="打开侧边栏"
            onClick={() => setDrawerOpen(true)}
          >
            ☰
          </button>
          <span className="wb-logo" aria-hidden="true">W</span>
          <strong className="wb-brand-name">one-agent</strong>
          <button
            type="button"
            className="wb-icon-btn"
            data-testid="sidebar-search"
            aria-label="全局搜索"
            onClick={() => setSearchOpen(true)}
          >
            ⌕
          </button>
          <button
            type="button"
            className="wb-icon-btn wb-collapse-btn"
            data-testid="sidebar-collapse"
            aria-label="收起侧边栏"
            onClick={() => setSidebarCollapsed((value) => !value)}
          >
            ⇤
          </button>
        </div>

        <div className="wb-tabs" role="tablist" aria-label="侧边栏视图">
          <button type="button" role="tab" className="wb-tab" data-testid="tab-new" data-active={activeTab === "new"} onClick={() => setActiveTab("new")}>新建任务</button>
          <button type="button" role="tab" className="wb-tab" data-testid="tab-library" data-active={activeTab === "library"} onClick={() => setActiveTab("library")}>资料库</button>
          <button type="button" role="tab" className="wb-tab" data-testid="tab-experts" data-active={activeTab === "experts"} onClick={() => setActiveTab("experts")}>专家·技能·连接器</button>
        </div>

        <div className="wb-tab-panel" data-active={activeTab === "new"}>
          <button type="button" className="wb-new-task" data-testid="new-task" onClick={focusComposer}>
            <span className="wb-plus">＋</span> 新建任务
          </button>
          <div className="wb-group-label">最近</div>
          <ul className="wb-recent">
            {recentTasks.map((task, index) => (
              <li key={task.title}>
                <button
                  type="button"
                  className="wb-recent-item"
                  data-active={activeTask === index}
                  data-testid={`recent-task-${index}`}
                  onClick={() => setActiveTask(index)}
                >
                  <span className="wb-recent-title">{task.title}</span>
                  <span className="wb-recent-date">{task.date}</span>
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="wb-more" data-testid="recent-more">查看更多 (10)</button>
          <section className="wb-tree-section" aria-label="会话树">
            <SessionTree manager={manager} showIds />
          </section>
        </div>

        <div className="wb-tab-panel" data-active={activeTab === "library"}>
          <div className="wb-group-label">我的资料</div>
          <table className="wb-library-table">
            <thead><tr><th>名称</th><th>所有者</th><th>位置</th><th>访问时间</th></tr></thead>
            <tbody>
              <tr><td>one-agent 设计说明.md</td><td>我</td><td>我的资料</td><td>刚刚</td></tr>
              <tr><td>wave3-app.tsx</td><td>我</td><td>src/app</td><td>11月19日</td></tr>
            </tbody>
          </table>
          <div className="wb-storage"><span>已使用 0 B / 5 GB</span><span className="wb-storage-bar"><span /></span></div>
        </div>

        <div className="wb-tab-panel" data-active={activeTab === "experts"}>
          <div className="wb-group-label">专家 · 技能 · 连接器</div>
          <div className="wb-expert-grid">
            <div className="wb-expert-card"><span className="wb-expert-avatar">UI</span><strong>UI设计师</strong><span className="wb-expert-desc">界面与交互设计</span><span className="wb-expert-tags">界面 设计</span></div>
            <div className="wb-expert-card"><span className="wb-expert-avatar">DEV</span><strong>代码开发</strong><span className="wb-expert-desc">前端与后端实现</span><span className="wb-expert-tags">代码 调试</span></div>
            <div className="wb-expert-card"><span className="wb-expert-avatar">DOC</span><strong>文档助手</strong><span className="wb-expert-desc">写作与整理资料</span><span className="wb-expert-tags">写作 分析</span></div>
          </div>
        </div>

        <div className="wb-sidebar-bottom">
          <div className="wb-invite">
            <strong>好友加入，积分上涨</strong>
            <span>邀请一位好友可获得 <em>100</em> 积分</span>
          </div>
          <div className="wb-user-row" data-testid="user-row">
            <span className="wb-avatar" aria-hidden="true">stick</span>
            <span className="wb-user-name">stickland1101</span>
            <button type="button" className="wb-icon-btn" aria-label="消息中心">🔔<span className="wb-bell-badge">1</span></button>
          </div>
        </div>
      </aside>

      <main className="wb-main">
        <div className="wb-center">
          <header className="wb-chat-header">
            <div className="wb-chat-heading">
              <h1 className="wb-chat-title">one-agent · Wave 3 App shell</h1>
              <span data-testid="wave3-banner" className="wb-banner">首页已切换至新 bundle</span>
            </div>
            <div className="wb-chat-actions">
              <button type="button" className="wb-icon-btn wb-mobile-menu" data-testid="mobile-hamburger" aria-label="打开侧边栏" onClick={() => setDrawerOpen(true)}>☰</button>
              <button type="button" className="wb-icon-btn" data-testid="chat-search" aria-label="对话内搜索" onClick={() => setSearchOpen(true)}>⌕</button>
              <button type="button" className="wb-icon-btn" data-testid="right-toggle" aria-label="打开右侧面板" onClick={() => setRightOpen(true)}>▤</button>
            </div>
          </header>

          <div className="wb-messages" data-testid="message-list">
            {messages.map((entry) => {
              const isUser = entry.message.role === "user";
              const text = messageText(entry.message.content);
              return isUser ? (
                <div key={entry.id} className="wb-turn wb-turn-user" data-role="user">
                  <div className="wb-user-bubble">{text}</div>
                  <div className="wb-turn-meta">
                    <button type="button" className="wb-text-btn" onClick={() => { void navigator.clipboard?.writeText(text); }}>复制</button>
                    <span>{new Date(entry.timestamp).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</span>
                  </div>
                </div>
              ) : (
                <div key={entry.id} className="wb-turn wb-turn-assistant" data-role="assistant">
                  <div className="wb-assistant-name">one-agent AI</div>
                  <div className="wb-assistant-body">{text}</div>
                </div>
              );
            })}

            <section className="wb-code-card" data-testid="code-block">
              <header className="wb-code-head">
                <span className="wb-code-lang">python</span>
                <button type="button" className="wb-text-btn">复制</button>
              </header>
              <pre className="wb-code"><code>{PYTHON_DEMO}</code></pre>
            </section>
          </div>
        </div>

        <div className="wb-composer-dock">
          <div className="wb-composer-shell">
            <Composer
              queues={queues}
              isRunning={false}
              onSend={onSend}
              storageKey={false}
              placeholder="今天帮你做些什么？@ 添加上下文，/调用技能与指令"
            />
            <div className="wb-composer-tools">
              <div className="wb-plus-wrap">
                <button type="button" className="wb-round-tool" data-testid="composer-plus" aria-label="更多操作" onClick={() => setPlusOpen((value) => !value)}>＋</button>
                {plusOpen ? (
                  <div className="wb-popover wb-plus-menu" data-testid="composer-plus-menu">
                    <span>添加文件</span><span>模式</span><span>专家</span><span>技能</span><span>连接器</span>
                  </div>
                ) : null}
              </div>
              <span className="wb-composer-hint">@ 添加上下文 · / 调用技能与指令</span>
              <div className="wb-model-wrap">
                <button type="button" className="wb-model-btn" data-testid="model-selector" aria-label="模型选择器" onClick={() => setModelOpen((value) => !value)}>{model} ⌄</button>
                {modelOpen ? (
                  <div className="wb-popover wb-model-menu" data-testid="model-menu">
                    {["Auto", "Max", "Hy4", "Hy4 flash"].map((name) => (
                      <button type="button" key={name} data-active={model === name} onClick={() => { setModel(name); setModelOpen(false); }}>
                        <span>{name}</span><span className="wb-model-meta">{(name === "Auto" && "0.15x") || (name === "Max" && "1.33x") || (name === "Hy4" && "0.29x") || "0.00x"}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
          <div className="wb-ai-note">内容由 AI 生成，请核实重要信息</div>
        </div>
      </main>

      <aside className="wb-right" aria-label="右侧面板">
        <header className="wb-right-header">
          <strong>工作区</strong>
          <div className="wb-right-actions">
            <button type="button" className="wb-text-btn" data-testid="right-fullscreen" onClick={() => setRightFull((value) => !value)}>{rightFull ? "退出全屏" : "进入全屏"}</button>
            <button type="button" className="wb-text-btn" data-testid="right-close" onClick={() => setRightOpen(false)}>收起右侧面板</button>
          </div>
        </header>
        <div className="wb-right-scroll">

          <section className="wb-panel-section" data-testid="generation-settings" aria-label="模型与网关">
            <div style={{ fontWeight: 600, marginBottom: 6 }}>模型与网关 · 真实生成（models.dev 快照 {services.catalogAsOf}）</div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <label>
                模型{" "}
                <select
                  data-testid="model-select"
                  aria-label="Model"
                  value={selectedKey}
                  onChange={(event) => {
                    const [provider, ...rest] = event.target.value.split("/");
                    updateSettings({ provider, modelId: rest.join("/") });
                  }}
                  style={{ font: "inherit", padding: "3px 6px", border: "1px solid #d1d5db", borderRadius: 6 }}
                >
                  {pickerOptions.map((option) => (
                    <option key={`${option.provider}/${option.id}`} value={`${option.provider}/${option.id}`}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                网关 Base URL{" "}
                <input
                  data-testid="gateway-base"
                  aria-label="Gateway base URL"
                  value={settings.baseUrl}
                  onChange={(event) => updateSettings({ baseUrl: event.target.value })}
                  style={{ ...{ font: "inherit", padding: "3px 6px", border: "1px solid #d1d5db", borderRadius: 6 }, width: 260 }}
                />
              </label>
              <label>
                API key（只存 localStorage）{" "}
                <input
                  data-testid="api-key"
                  type="password"
                  autoComplete="off"
                  aria-label="API key"
                  value={settings.apiKey}
                  onChange={(event) => updateSettings({ apiKey: event.target.value })}
                  style={{ ...{ font: "inherit", padding: "3px 6px", border: "1px solid #d1d5db", borderRadius: 6 }, width: 220 }}
                />
              </label>
            </div>
            <div data-testid="provider-status" style={{ fontSize: 11, color: "#6b7280", marginTop: 4 }}>
              注册表：{services.registry.status().map((status) => `${status.id}${status.enabled ? "✓" : "×"}`).join(" · ")}；
              目录快照模型 {Object.values(services.catalog.providers).reduce((sum, provider) => sum + Object.keys(provider.models).length, 0)} 个
            </div>
            <div
              data-testid="budget-store"
              data-model={selectedKey}
              data-max-tokens={budgetSnapshot.limits.maxTokens}
              style={{ fontSize: 11, color: "#6b7280", marginTop: 4 }}
            >
              budget store · {selectedKey} · tokens 上限{" "}
              {Number.isFinite(budgetSnapshot.limits.maxTokens) ? budgetSnapshot.limits.maxTokens : "∞"}
            </div>
          </section>

          <section className="wb-panel-section" data-testid="generation-panel" data-state={generation.phase} aria-label="生成">
            <div style={{ fontWeight: 600, marginBottom: 6 }}>
              生成 · {generation.model || "—"} ·{" "}
              <span data-testid="generation-status" data-state={generation.phase}>
                {generation.status}
              </span>
            </div>
            <pre data-testid="generation-stream" style={{ margin: "6px 0", padding: 8, minHeight: 44, maxHeight: 180, overflow: "auto", background: "#f9fafb", border: "1px solid #e5e7eb", borderRadius: 6, whiteSpace: "pre-wrap" }}>
              {generation.text || "（尚无生成内容）"}
            </pre>
            <div data-testid="generation-usage" style={{ fontSize: 11, color: "#6b7280", marginTop: 4 }}>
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
              style={{ fontSize: 11, color: "#6b7280", marginTop: 4 }}
            >
              usage store · {usageSnapshot.activeModel || "—"} · in={usageSnapshot.activeModelUsage.input} out={" "}
              {usageSnapshot.activeModelUsage.output} cost=${usageSnapshot.activeModelUsage.cost.toFixed(6)}
            </div>
            <div
              data-testid="generation-metrics"
              data-generation-observed={observed ? "true" : "false"}
              data-first-token-ms={generation.firstTokenMs ?? ""}
              data-total-ms={generation.totalMs ?? ""}
              style={{ fontSize: 11, color: "#6b7280", marginTop: 4 }}
            >
              首 token {generation.firstTokenMs ?? "—"} ms · 总耗时 {generation.totalMs ?? "—"} ms
            </div>
          </section>
          <section className="wb-panel-section" aria-label="预算与审批门禁">
            <BudgetGate
              budget={budgetSnapshot}
              approval={{
                pending: approvalSnapshot.pending.length,
                approved: approvalSnapshot.approved,
                rejected: approvalSnapshot.rejected,
              }}
            />
          </section>
          <section className="wb-panel-section" aria-label="任务账本">
            <TaskPanel store={taskStore} />
          </section>
          <section className="wb-panel-section" aria-label="审批">
            <div className="wb-toolbar">
              <button
                type="button"
                data-testid="approval-demo"
                className="wb-small-btn"
                onClick={() => {
                  void approvals.request({ kind: "shell", target: "npm test", reason: "示例审批请求（不会执行命令）" });
                }}
              >
                请求示例审批
              </button>
              <button
                type="button"
                data-testid="budget-demo"
                className="wb-small-btn"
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
          <section className="wb-panel-section" aria-label="改动预览">
            <DiffPreview
              changes={services.proposedChanges}
              onApply={(accepted) => {
                terminal.pushLine("system", `已选择 ${accepted.length} 个文件（预览模式，未写盘）`);
              }}
            />
          </section>
          <section className="wb-panel-section" aria-label="定时任务">
            <CronPanel
              store={cronStore}
              ticker={ticker}
              onCreate={onCreateSchedule}
              onDelete={(id) => cronStore.remove(id)}
            />
          </section>
          <section className="wb-panel-section" aria-label="MCP 工具">
            <McpToolsPanel tools={tools} failures={mcp.failures} />
          </section>
          <section className="wb-panel-section" aria-label="终端">
            <Terminal buffer={terminal} approval={approvals} onSubmit={onTerminal} />
          </section>
        </div>
      </aside>

      {searchOpen ? (
        <div className="wb-search-overlay" data-testid="search-overlay">
          <div className="wb-search-dialog" role="dialog" aria-label="全局搜索" onKeyDown={(event) => { if (event.key === "Escape") setSearchOpen(false); }}>
            <div className="wb-search-input-row">
              <span aria-hidden="true">⌕</span>
              <input autoFocus aria-label="搜索任务、分组、产物、项目、资料库" placeholder="搜索任务、分组、产物、项目、资料库" value={query} onChange={(event) => setQuery(event.target.value)} />
              <button type="button" className="wb-text-btn" onClick={() => setSearchOpen(false)}>ESC</button>
            </div>
            <div className="wb-search-tabs"><span data-active="true">全部</span><span>任务</span><span>产物</span></div>
            {visibleTasks.length > 0 ? (
              <ul className="wb-search-results">
                {visibleTasks.map((task) => <li key={task.title}>{task.title}<span>{task.date}</span></li>)}
              </ul>
            ) : (
              <p className="wb-search-empty">输入关键字进行检索</p>
            )}
            <footer className="wb-search-footer">↑↓ 上下切换 · ↵ 打开 · ^⇥ 切换类别 · ESC 关闭窗口</footer>
          </div>
        </div>
      ) : null}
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

/**
 * Demo source rendered as literal text. It is passed to <code> as a React text
 * child — never through innerHTML — so characters such as `__main__` survive
 * byte-for-byte (no zero-width/entity escaping like the WorkBuddy artifact).
 */
const PYTHON_DEMO = `from typing import List

def fib(n: int) -> List[int]:
    out = [1, 1]
    for _ in range(2, n):
        out.append(out[-1] + out[-2])
    return out[:n]

if __name__ == "__main__":
    values = fib(10)
    print("前 10 个斐波那契数：", values)
    print("求和：", sum(values))`;

/**
 * WorkBuddy-style presentation layer. Scoped to .wb-app so the inherited
 * Wave 1/2 components keep their own inline styles; `!important` is used only
 * where an inline style on a child must give way to the new visual language.
 */
const WORKBUDDY_CSS = `
.wb-app {
  position: relative;
  display: flex;
  width: 100%;
  min-height: 100vh;
  min-height: 100dvh;
  background: #ffffff;
  color: #1f2328;
  font: 15px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif;
}
.wb-app * { box-sizing: border-box; }
.wb-app button { font: inherit; color: inherit; cursor: pointer; }
.wb-app h1, .wb-app h3 { margin: 0; }

.wb-sidebar {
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
  background: #F7F7F5;
  border-right: 1px solid #ECECEA;
  transition: width 160ms ease, flex-basis 160ms ease, transform 180ms ease;
}
.wb-app[data-sidebar-collapsed="true"] .wb-sidebar { flex-basis: 64px; width: 64px; padding-left: 10px; padding-right: 10px; }
.wb-app[data-sidebar-collapsed="true"] .wb-sidebar .wb-brand-name,
.wb-app[data-sidebar-collapsed="true"] .wb-sidebar .wb-tab,
.wb-app[data-sidebar-collapsed="true"] .wb-sidebar .wb-tab-panel,
.wb-app[data-sidebar-collapsed="true"] .wb-sidebar .wb-sidebar-bottom { display: none; }
.wb-brand-row { display: flex; align-items: center; gap: 8px; min-height: 32px; }
.wb-logo {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; border-radius: 9px;
  background: #0E9F8E; color: #fff; font-weight: 800; font-size: 15px;
  box-shadow: 0 2px 8px rgba(14,159,142,.24);
}
.wb-brand-name { font-size: 15px; letter-spacing: .2px; flex: 1; }
.wb-icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 30px; height: 30px; border-radius: 9px;
  border: 1px solid transparent; background: transparent;
  font-size: 16px; line-height: 1;
}
.wb-icon-btn:hover { background: #ECECE8; }
.wb-hamburger, .wb-mobile-menu { display: none; }
.wb-bell-badge {
  position: absolute; top: 2px; right: 2px;
  min-width: 14px; height: 14px; border-radius: 7px;
  background: #E5484D; color: #fff; font-size: 10px; line-height: 14px; text-align: center;
}
.wb-user-row .wb-icon-btn { position: relative; }

.wb-tabs { display: flex; gap: 2px; border-bottom: 1px solid #E6E6E2; }
.wb-tab {
  flex: 1; padding: 8px 2px 10px; border: 0; background: transparent;
  color: #6B7280; font-size: 12px; white-space: nowrap;
  border-bottom: 2px solid transparent; border-radius: 0;
}
.wb-tab[data-active="true"] { color: #0E9F8E; font-weight: 700; border-bottom-color: #0E9F8E; }
.wb-tab-panel { display: flex; flex-direction: column; gap: 8px; min-height: 0; overflow: auto; flex: 1; }
.wb-tab-panel[data-active="false"] { display: none; }
.wb-new-task {
  display: flex; align-items: center; justify-content: center; gap: 6px;
  width: 100%; padding: 9px 12px; border-radius: 12px;
  border: 1px solid #DDE5E2; background: #fff; color: #0E9F8E;
  font-weight: 600; box-shadow: 0 1px 3px rgba(15,23,42,.04);
}
.wb-plus { font-size: 17px; line-height: 1; }
.wb-group-label { margin-top: 8px; color: #8A8F98; font-size: 12px; letter-spacing: .4px; }
.wb-recent { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.wb-recent-item {
  display: flex; align-items: center; gap: 8px;
  width: 100%; padding: 8px 10px; border: 0; border-radius: 10px;
  background: transparent; text-align: left;
}
.wb-recent-item:hover { background: #EFEFEC; }
.wb-recent-item[data-active="true"] { background: #EAEAE6; }
.wb-recent-title { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 13px; }
.wb-recent-item[data-active="true"] .wb-recent-title { animation: wb-marquee 14s linear infinite; }
@keyframes wb-marquee { 0%, 28% { transform: translateX(0); } 78%, 100% { transform: translateX(-38%); } }
.wb-recent-date { flex: none; color: #9A9EA6; font-size: 11px; }
.wb-more { align-self: flex-start; border: 0; background: transparent; color: #0E9F8E; font-size: 12px; padding: 4px 2px; }
.wb-tree-section { margin-top: 14px; padding-top: 12px; border-top: 1px solid #E6E6E2; max-height: 34vh; overflow: auto; }
.wb-library-table { width: 100%; border-collapse: collapse; font-size: 11px; color: #4B5563; }
.wb-library-table th { text-align: left; color: #9A9EA6; font-weight: 500; padding: 6px 2px; }
.wb-library-table td { border-top: 1px solid #E6E6E2; padding: 7px 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 64px; }
.wb-storage { margin-top: 12px; color: #8A8F98; font-size: 11px; }
.wb-storage-bar { display: block; height: 4px; margin-top: 6px; border-radius: 2px; background: #E6E6E2; }
.wb-storage-bar span { display: block; width: 4%; height: 100%; border-radius: 2px; background: #0E9F8E; }
.wb-expert-grid { display: grid; grid-template-columns: 1fr; gap: 8px; }
.wb-expert-card { display: grid; grid-template-columns: 34px 1fr; gap: 2px 8px; padding: 10px; border: 1px solid #E6E6E2; border-radius: 12px; background: #fff; font-size: 12px; }
.wb-expert-avatar { grid-row: span 3; display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border-radius: 9px; background: #E6F6F3; color: #0E9F8E; font-weight: 700; }
.wb-expert-desc, .wb-expert-tags { color: #8A8F98; }
.wb-sidebar-bottom { margin-top: auto; display: flex; flex-direction: column; gap: 10px; }
.wb-invite { display: flex; flex-direction: column; gap: 4px; padding: 12px; border: 1px solid #E6E6E2; border-radius: 14px; background: #fff; box-shadow: 0 2px 8px rgba(15,23,42,.04); font-size: 12px; }
.wb-invite em { color: #0E9F8E; font-style: normal; font-weight: 700; }
.wb-user-row { display: flex; align-items: center; gap: 8px; padding: 4px 2px; }
.wb-avatar { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 50%; background: #DDEAE7; color: #0E6E62; font-size: 10px; font-weight: 700; }
.wb-user-name { flex: 1; font-size: 13px; }

.wb-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; min-height: 100vh; min-height: 100dvh; }
.wb-center { flex: 1; width: 100%; max-width: 935px; margin: 0 auto; padding: 28px 32px 232px; }
.wb-chat-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 28px; }
.wb-chat-heading { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.wb-chat-title { font-size: 20px; font-weight: 700; letter-spacing: -.2px; }
.wb-banner { color: #0E9F8E; background: #E9F7F4; border: 1px solid #CBEAE3; border-radius: 999px; padding: 2px 10px; font-size: 11px; align-self: flex-start; }
.wb-chat-actions { display: flex; gap: 4px; flex: none; }
.wb-messages { display: flex; flex-direction: column; }
.wb-turn { max-width: 100%; }
.wb-turn-user { align-items: flex-end; margin-bottom: 24px; }
.wb-user-bubble { max-width: 82%; padding: 9px 14px; border-radius: 12px; background: #F3F3F1; color: #1F2328; overflow-wrap: anywhere; }
.wb-turn-meta { display: flex; align-items: center; gap: 12px; margin-top: 6px; color: #9A9EA6; font-size: 11px; }
.wb-turn-assistant { margin-bottom: 30px; }
.wb-assistant-name { font-size: 13px; font-weight: 700; margin-bottom: 6px; }
.wb-assistant-body { white-space: pre-wrap; overflow-wrap: anywhere; color: #2B3038; }
.wb-text-btn { border: 0; background: transparent; color: #6B7280; font-size: 12px; padding: 2px 4px; border-radius: 6px; }
.wb-text-btn:hover { color: #0E9F8E; background: #F0F7F5; }
.wb-code-card { border: 1px solid #ECECEF; border-radius: 12px; background: #F7F7F8; overflow: hidden; margin-top: 8px; }
.wb-code-head { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; border-bottom: 1px solid #ECECEF; }
.wb-code-lang { color: #6B7280; font-size: 11px; }
.wb-code { margin: 0; padding: 12px 14px; overflow: auto; font: 13px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #27303C; tab-size: 4; }

.wb-composer-dock {
  position: sticky; bottom: 0; z-index: 15;
  display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 20px 16px 18px;
  background: linear-gradient(to bottom, rgba(255,255,255,0), #ffffff 24%);
}
.wb-composer-shell { position: relative; width: min(935px, calc(100% - 24px)); }
.wb-composer-shell [data-testid="composer"] {
  border: 1px solid #E5E7EB !important; border-radius: 24px !important;
  padding: 12px 16px 8px !important; background: #ffffff !important;
  box-shadow: 0 8px 28px rgba(15,23,42,.07); font-size: 15px !important;
}
.wb-composer-shell [data-testid="composer"] textarea {
  border: 0 !important; border-radius: 0 !important; background: transparent !important;
  padding: 6px 2px !important; min-height: 72px; font-size: 15px !important;
}
.wb-composer-shell [data-testid="composer"] button {
  border-radius: 999px !important; border: 1px solid #E5E7EB !important;
  background: #F7F7F5 !important; font-size: 13px !important; padding: 6px 14px !important;
}
.wb-composer-shell [data-testid="composer"] button:disabled { opacity: .45; cursor: not-allowed; }
.wb-composer-tools { position: relative; display: flex; align-items: center; gap: 8px; padding: 6px 4px 2px; }
.wb-round-tool { width: 32px; height: 32px; border-radius: 50%; border: 1px solid #E5E7EB; background: #fff; font-size: 18px; line-height: 1; }
.wb-composer-hint { flex: 1; color: #9A9EA6; font-size: 12px; }
.wb-model-btn { border: 1px solid #E5E7EB; border-radius: 999px; background: #fff; padding: 4px 10px; font-size: 12px; color: #374151; }
.wb-ai-note { color: #A1A5AC; font-size: 11px; text-align: center; }
.wb-plus-wrap, .wb-model-wrap { position: relative; }
.wb-popover { position: absolute; bottom: calc(100% + 8px); z-index: 25; border: 1px solid #E5E7EB; border-radius: 12px; background: #fff; box-shadow: 0 10px 30px rgba(15,23,42,.1); }
.wb-plus-menu { left: 0; display: flex; flex-direction: column; min-width: 132px; padding: 6px; font-size: 13px; }
.wb-plus-menu span { padding: 6px 8px; border-radius: 8px; }
.wb-plus-menu span:hover { background: #F3F7F5; }
.wb-model-menu { right: 0; display: flex; flex-direction: column; width: 220px; max-height: 260px; overflow: auto; padding: 6px; }
.wb-model-menu button { display: flex; justify-content: space-between; gap: 8px; border: 0; border-radius: 8px; background: transparent; padding: 7px 8px; font-size: 13px; text-align: left; }
.wb-model-menu button:hover { background: #F3F7F5; }
.wb-model-menu button[data-active="true"] { color: #0E9F8E; font-weight: 700; }
.wb-model-meta { color: #9A9EA6; font-size: 11px; }

.wb-right {
  position: relative; z-index: 30; display: flex; flex-direction: column;
  flex: 0 0 auto; width: clamp(360px, 43vw, 820px); max-width: 43vw;
  min-height: 100vh; min-height: 100dvh;
  background: #fff; border-left: 1px solid #ECECEA;
  box-shadow: -8px 0 28px rgba(15,23,42,.04);
}
.wb-app[data-right-open="false"] .wb-right { display: none; }
.wb-app[data-right-full="true"] .wb-right { width: 100%; max-width: none; }
.wb-right-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 18px; border-bottom: 1px solid #ECECEA; font-size: 15px; }
.wb-right-actions { display: flex; gap: 8px; }
.wb-right-scroll { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px 36px; overflow: auto; }
.wb-panel-section { padding: 12px; border: 1px solid #EDEDEB; border-radius: 14px; background: #fff; }
.wb-panel-section section { border: 0 !important; box-shadow: none !important; padding: 0 !important; }
.wb-toolbar { display: flex; gap: 8px; margin-bottom: 10px; }
.wb-small-btn { border: 1px solid #DDE5E2; border-radius: 999px; background: #F3F8F6; color: #0E7C70; padding: 5px 12px; font-size: 12px; }

.wb-backdrop { display: none; }
.wb-search-overlay { position: fixed; inset: 0; z-index: 100; display: flex; align-items: flex-start; justify-content: center; padding: 12vh 16px 16px; background: rgba(17,24,39,.34); backdrop-filter: blur(3px); }
.wb-search-dialog { width: min(830px, 100%); border: 1px solid #E5E7EB; border-radius: 16px; background: #fff; box-shadow: 0 24px 64px rgba(15,23,42,.2); overflow: hidden; }
.wb-search-input-row { display: flex; align-items: center; gap: 10px; padding: 16px 18px; border-bottom: 1px solid #EDEDEB; }
.wb-search-input-row input { flex: 1; min-width: 0; border: 0; outline: 0; font: inherit; font-size: 16px; }
.wb-search-tabs { display: flex; gap: 18px; padding: 10px 18px; color: #6B7280; font-size: 13px; }
.wb-search-tabs span[data-active="true"] { color: #0E9F8E; font-weight: 700; }
.wb-search-results { list-style: none; margin: 0; padding: 0 18px 12px; max-height: 42vh; overflow: auto; }
.wb-search-results li { display: flex; justify-content: space-between; gap: 12px; padding: 9px 0; border-bottom: 1px solid #F1F1EF; font-size: 14px; }
.wb-search-results li span { color: #9A9EA6; font-size: 12px; }
.wb-search-empty { padding: 32px 18px; text-align: center; color: #9A9EA6; }
.wb-search-footer { padding: 10px 18px; border-top: 1px solid #EDEDEB; color: #9A9EA6; font-size: 11px; }

@media (min-width: 1280px) {
  .wb-sidebar { padding-left: 18px; padding-right: 18px; }
  .wb-center { padding-left: 36px; padding-right: 36px; }
  .wb-right { width: clamp(480px, 43vw, 820px); }
}
@media (max-width: 767px) {
  .wb-sidebar {
    position: fixed; top: 0; bottom: 0; left: 0; z-index: 60;
    width: min(84vw, 320px); max-width: 320px; flex-basis: auto;
    transform: translateX(-100%); box-shadow: 12px 0 32px rgba(15,23,42,.14);
  }
  .wb-app[data-drawer-open="true"] .wb-sidebar { transform: translateX(0); }
  .wb-app[data-sidebar-collapsed="true"] .wb-sidebar { width: min(84vw, 320px); padding-left: 14px; padding-right: 14px; }
  .wb-app[data-sidebar-collapsed="true"] .wb-sidebar .wb-brand-name,
  .wb-app[data-sidebar-collapsed="true"] .wb-sidebar .wb-tab,
  .wb-app[data-sidebar-collapsed="true"] .wb-sidebar .wb-tab-panel,
  .wb-app[data-sidebar-collapsed="true"] .wb-sidebar .wb-sidebar-bottom { display: revert; }
  .wb-hamburger, .wb-mobile-menu { display: inline-flex; }
  .wb-collapse-btn { display: none; }
  .wb-app[data-drawer-open="true"] .wb-backdrop { display: block; position: fixed; inset: 0; z-index: 55; border: 0; background: rgba(17,24,39,.34); }
  .wb-main { width: 100%; }
  .wb-center { padding: 18px 16px 224px; }
  .wb-chat-title { font-size: 18px; }
  .wb-chat-header { margin-bottom: 20px; }
  .wb-composer-dock { padding: 10px 12px 14px; }
  .wb-composer-shell { width: 100%; }
  .wb-right { position: fixed; top: 0; right: 0; bottom: 0; z-index: 70; width: 100%; max-width: 100%; }
  .wb-app[data-right-full="true"] .wb-right { width: 100%; }
}
`;

export default Wave3App;