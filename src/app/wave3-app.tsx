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

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { AgentQueues } from "../agent/queues.ts";
import { TaskStore, createMemoryTaskPersistence } from "../agent/taskStore.ts";
import type { SessionEntry } from "../compaction/entries.ts";
import { CronStore, createMemoryCronPersistence, type CreateScheduleInput } from "../cron/schedules.ts";
import { createCronTicker, type CronTicker } from "../cron/wake.ts";
import { Budget, type BudgetSnapshot } from "../execution/budget.ts";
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
import type { ExecutionBackend } from "../contracts/execution-backend.ts";
import type { McpToolSource } from "../tools/mcpTools.ts";
import { McpToolRegistry } from "./mcp-registry.ts";

export interface Wave3AppOptions {
  systemPrompt?: string;
  /** Pure-frontend backend (WebContainer / Pyodide / QuickJS). None → command echo. */
  executionBackend?: ExecutionBackend;
  /** Files whose diffs the agent proposed; rendered for accept/reject review. */
  proposedChanges?: FileChange[];
  /** Connected MCP clients (Streamable HTTP through the Worker proxy). */
  mcpSources?: McpToolSource[];
  /** Fail-closed default: write tools stay hidden unless explicitly allowlisted. */
  mcpReadOnlyMode?: boolean;
  mcpAllowWriteTools?: string[];
  budgetLimits?: ConstructorParameters<typeof Budget>[0];
}

export interface Wave3Services {
  manager: SessionManager;
  queues: AgentQueues<AgentMessage>;
  taskStore: TaskStore;
  cronStore: CronStore;
  ticker: CronTicker;
  budget: Budget;
  approvals: ApprovalController;
  terminal: TerminalBuffer;
  mcp: McpToolRegistry;
  proposedChanges: FileChange[];
  runCommand?: (command: string, buffer: TerminalBuffer) => Promise<void>;
}

const SYSTEM_PROMPT =
  "You are the one-agent assistant. Sessions are a JSONL tree; tools run either in a browser sandbox " +
  "(WebContainer/Pyodide/QuickJS) or through the Worker MCP proxy.";

const userMessage = (text: string): AgentMessage =>
  ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }) as AgentMessage;

export async function createWave3Services(options: Wave3AppOptions = {}): Promise<Wave3Services> {
  const manager = SessionManager.inMemory({ systemPrompt: options.systemPrompt ?? SYSTEM_PROMPT });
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

  if (options.executionBackend) budget.start();
  return {
    manager,
    queues,
    taskStore,
    cronStore,
    ticker,
    budget,
    approvals,
    terminal,
    mcp,
    proposedChanges: options.proposedChanges ?? [],
    ...(runCommand ? { runCommand } : {}),
  };
}

export interface Wave3AppProps {
  services: Wave3Services;
}

export function Wave3App({ services }: Wave3AppProps): ReactElement {
  const { manager, queues, taskStore, cronStore, ticker, budget, approvals, terminal, mcp } = services;
  const [budgetSnapshot, setBudgetSnapshot] = useState<BudgetSnapshot>(() => budget.snapshot());
  const [, setSessionRev] = useState(0);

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

  const onSend = async (text: string) => {
    manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: new Date().toISOString() });
    terminal.pushLine("system", `user ▸ ${text}`);
    budget.recordTokens(Math.ceil(text.length / 4));
    setBudgetSnapshot(budget.snapshot());
    setSessionRev((value) => value + 1);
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

  return (
    <div data-testid="wave3-app" style={styles.app}>
      <header style={styles.appHeader}>
        <h1 style={styles.appTitle}>one-agent · Wave 3 App shell</h1>
        <span data-testid="wave3-banner" style={styles.banner}>
          预览构建 · public/index.html 未切换
        </span>
      </header>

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
  toolbar: { display: "flex", gap: 8 } as const,
  button: { padding: "3px 8px", borderRadius: 6, border: "1px solid #d1d5db", background: "#fff", cursor: "pointer", font: "inherit" } as const,
};

export default Wave3App;