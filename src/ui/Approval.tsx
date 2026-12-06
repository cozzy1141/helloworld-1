/**
 * Tool approval gate + panel.
 *
 * The agent loop awaits every tool result, so gating at the tool boundary pauses
 * the loop naturally while a human decides: a wrapped tool's `execute` awaits
 * `ApprovalController.request()` and does not run the real command/file write
 * until that promise resolves "approve". Rejecting returns an error tool result
 * instead, so the model sees the rejection and the loop continues.
 *
 * Two wiring styles are exported:
 *   - `wrapToolsWithApproval(tools, controller)` — drop-in for `WaveAgent`, which
 *     adapts frozen contract Tools and calls `execute` (see src/agent/agent.ts).
 *   - `approvalBeforeToolCall(controller)` — a pi `beforeToolCall` hook for a raw
 *     `agentLoop(...)` config.
 *
 * Modes:
 *   - "ask":      every write/shell request goes to the human.
 *   - "auto":     a target matching an `autoApprove` glob (path or command) runs
 *                 without asking; everything else still asks.
 *
 * Ownership: UI group.
 */

import { useCallback, useSyncExternalStore } from "react";
import type { ReactElement } from "react";

import type { Tool as ContractTool, ToolResult } from "../contracts/tool.ts";

export type ApprovalMode = "ask" | "auto";
export type ApprovalKind = "write" | "shell" | "command";
export type ApprovalDecision = "approve" | "reject";

export interface ApprovalRequest {
  id: string;
  kind: ApprovalKind;
  /** Path being written or command being run (the thing shown to the human). */
  target: string;
  toolName?: string;
  reason?: string;
  /** Optional diff/preview text shown alongside the decision buttons. */
  preview?: string;
  createdAt: number;
}

export interface ApprovalRecord {
  request: ApprovalRequest;
  decision: ApprovalDecision;
  at: number;
}

export interface ApprovalSnapshot {
  mode: ApprovalMode;
  autoApprove: string[];
  pending: ApprovalRequest[];
  approved: number;
  rejected: number;
}

export type ApprovalListener = () => void;

/**
 * Glob match with `/` awareness: `**` spans path separators, `*` stays within a
 * segment, `?` matches one non-`/` char. Commands have no `/` so `*` matches all.
 */
export function matchPathPattern(pattern: string, path: string): boolean {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i++;
        if (pattern[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re).test(path);
}

export class ApprovalController {
  private mode: ApprovalMode;
  private autoApprove: string[];
  private seq = 0;
  private readonly pending = new Map<string, { request: ApprovalRequest; resolve: (value: boolean) => void }>();
  private order: string[] = [];
  private readonly records: ApprovalRecord[] = [];
  private readonly listeners = new Set<ApprovalListener>();
  private cache: ApprovalSnapshot;

  constructor(options: { mode?: ApprovalMode; autoApprove?: string[] } = {}) {
    this.mode = options.mode ?? "ask";
    this.autoApprove = (options.autoApprove ?? []).slice();
    this.cache = this.buildSnapshot();
  }

  get policy(): { mode: ApprovalMode; autoApprove: string[] } {
    return { mode: this.mode, autoApprove: this.autoApprove.slice() };
  }

  setMode(mode: ApprovalMode): void {
    this.mode = mode;
    this.refresh();
  }

  setAutoApprove(patterns: string[]): void {
    this.autoApprove = patterns.slice();
    this.refresh();
  }

  /** Whether a request can run without asking: auto mode + a matching glob. */
  evaluate(kind: ApprovalKind, target: string): "allow" | "ask" {
    if (this.mode === "auto" && this.autoApprove.some((pattern) => matchPathPattern(pattern, target))) {
      return "allow";
    }
    return "ask";
  }

  request(input: Omit<ApprovalRequest, "id" | "createdAt">): Promise<boolean> {
    if (this.evaluate(input.kind, input.target) === "allow") {
      const request: ApprovalRequest = { ...input, id: `apr-${++this.seq}`, createdAt: Date.now() };
      this.records.push({ request, decision: "approve", at: Date.now() });
      this.refresh();
      return Promise.resolve(true);
    }
    const id = `apr-${++this.seq}`;
    const request: ApprovalRequest = { ...input, id, createdAt: Date.now() };
    return new Promise<boolean>((resolve) => {
      this.pending.set(id, { request, resolve });
      this.order.push(id);
      this.refresh();
    });
  }

  resolve(id: string, decision: ApprovalDecision): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    this.order = this.order.filter((value) => value !== id);
    this.records.push({ request: entry.request, decision, at: Date.now() });
    entry.resolve(decision === "approve");
    this.refresh();
    return true;
  }

  approveAll(): void {
    for (const id of this.order.slice()) this.resolve(id, "approve");
  }

  rejectAll(): void {
    for (const id of this.order.slice()) this.resolve(id, "reject");
  }

  pendingRequests(): ApprovalRequest[] {
    return this.order.map((id) => this.pending.get(id)!.request);
  }

  get history(): readonly ApprovalRecord[] {
    return this.records.slice();
  }

  subscribe(listener: ApprovalListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): ApprovalSnapshot {
    return this.cache;
  }

  private refresh(): void {
    this.cache = this.buildSnapshot();
    for (const listener of this.listeners) listener();
  }

  private buildSnapshot(): ApprovalSnapshot {
    const approved = this.records.filter((record) => record.decision === "approve").length;
    const rejected = this.records.filter((record) => record.decision === "reject").length;
    return {
      mode: this.mode,
      autoApprove: this.autoApprove.slice(),
      pending: this.pendingRequests(),
      approved,
      rejected,
    };
  }
}

export interface ApprovalTarget {
  kind: ApprovalKind;
  target: string;
  reason?: string;
  preview?: string;
}

const SHELL_TOOL = /shell|bash|exec|run|command|terminal|sh\b/i;

/** Best-effort extraction of what a tool call touches, for the approval prompt. */
export function inferApprovalTarget(toolName: string, params: unknown): ApprovalTarget {
  const record = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  const shell =
    SHELL_TOOL.test(toolName) || typeof record.command === "string" || typeof record.cmd === "string";
  const target =
    (typeof record.command === "string" && record.command) ||
    (typeof record.cmd === "string" && record.cmd) ||
    (typeof record.path === "string" && record.path) ||
    (typeof record.file === "string" && record.file) ||
    (typeof record.target === "string" && record.target) ||
    toolName;
  const reason = typeof record.reason === "string" ? record.reason : undefined;
  return { kind: shell ? "shell" : "write", target, ...(reason ? { reason } : {}) };
}

export type ApprovalRequestMapper = (toolName: string, params: unknown) => ApprovalTarget;

/**
 * Wrap contract tools so each `execute` first asks the controller. Rejections
 * become error tool results and the underlying tool never runs.
 */
export function wrapToolsWithApproval(
  tools: ContractTool[],
  controller: ApprovalController,
  mapper: ApprovalRequestMapper = inferApprovalTarget,
): ContractTool[] {
  return tools.map((tool) => ({
    ...tool,
    async execute(toolCallId, params, signal, onUpdate): Promise<ToolResult> {
      const info = mapper(tool.name, params);
      const approved = await controller.request({
        kind: info.kind,
        target: info.target,
        toolName: tool.name,
        ...(info.reason ? { reason: info.reason } : {}),
        ...(info.preview ? { preview: info.preview } : {}),
      });
      if (!approved) {
        return {
          content: [{ type: "text", text: `✗ 已拒绝执行：${tool.name} → ${info.target}` }],
          isError: true,
          details: { rejected: true, tool: tool.name, target: info.target },
        };
      }
      return tool.execute(toolCallId, params, signal, onUpdate);
    },
  }));
}

export interface BeforeToolCallLikeContext {
  toolCall: { name: string };
  args: unknown;
}

export interface BeforeToolCallLikeResult {
  block?: boolean;
  reason?: string;
  terminate?: boolean;
}

/**
 * pi `beforeToolCall` hook for a raw agentLoop config. Returning `{block:true}`
 * makes the loop emit an error tool result instead of executing.
 */
export function approvalBeforeToolCall(
  controller: ApprovalController,
  mapper: ApprovalRequestMapper = inferApprovalTarget,
  options: { skipTool?: (toolName: string) => boolean } = {},
): (context: BeforeToolCallLikeContext, signal?: AbortSignal) => Promise<BeforeToolCallLikeResult | undefined> {
  return async (context) => {
    // Caller-managed tools (e.g. Q3 file tools: reads exempt, writes gated
    // inside their own execute) opt out here so the human is asked exactly
    // once, at the layer that actually performs the write.
    if (options.skipTool?.(context.toolCall.name)) return undefined;
    const info = mapper(context.toolCall.name, context.args);
    const approved = await controller.request({
      kind: info.kind,
      target: info.target,
      toolName: context.toolCall.name,
      ...(info.reason ? { reason: info.reason } : {}),
      ...(info.preview ? { preview: info.preview } : {}),
    });
    if (approved) return undefined;
    return { block: true, reason: `Rejected by user: ${context.toolCall.name} → ${info.target}`, terminate: false };
  };
}

export interface ApprovalProps {
  controller: ApprovalController;
  title?: string;
  /** Show the ask/auto mode switch. */
  showModeToggle?: boolean;
}

export function Approval(props: ApprovalProps): ReactElement {
  const { controller, title = "Approvals", showModeToggle = true } = props;
  const subscribe = useCallback((listener: () => void) => controller.subscribe(listener), [controller]);
  const getSnapshot = useCallback(() => controller.snapshot(), [controller]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  return (
    <section data-testid="approval" style={styles.root}>
      <header style={styles.header}>
        <h3 style={styles.title}>{title}</h3>
        <span data-testid="approval-counts" style={styles.muted}>
          {snapshot.pending.length} pending · {snapshot.approved} approved · {snapshot.rejected} rejected
        </span>
      </header>

      {showModeToggle ? (
        <div style={styles.modeRow} data-testid="approval-mode">
          <label style={styles.small}>
            <input
              type="radio"
              name="approval-mode"
              checked={snapshot.mode === "ask"}
              onChange={() => controller.setMode("ask")}
            />{" "}
            ask（每次审批）
          </label>
          <label style={styles.small}>
            <input
              type="radio"
              name="approval-mode"
              checked={snapshot.mode === "auto"}
              onChange={() => controller.setMode("auto")}
            />{" "}
            auto（按路径模式自动放行）
          </label>
          <input
            aria-label="auto-approve patterns"
            data-testid="approval-patterns"
            placeholder="**/docs/**, npm test"
            defaultValue={snapshot.autoApprove.join(", ")}
            style={styles.input}
            onBlur={(event) =>
              controller.setAutoApprove(
                event.target.value
                  .split(",")
                  .map((value) => value.trim())
                  .filter(Boolean),
              )
            }
          />
        </div>
      ) : null}

      {snapshot.pending.length === 0 ? (
        <p style={styles.muted} data-testid="approval-empty">
          没有待审批的请求。
        </p>
      ) : (
        <ul style={styles.list}>
          {snapshot.pending.map((request) => (
            <li key={request.id} data-testid="approval-item" data-kind={request.kind} style={styles.item}>
              <div style={styles.itemHead}>
                <span style={styles.kindBadge}>{request.kind}</span>
                <code style={styles.target}>{request.target}</code>
                {request.toolName ? <span style={styles.muted}>· {request.toolName}</span> : null}
              </div>
              {request.reason ? <div style={styles.reason}>{request.reason}</div> : null}
              {request.preview ? <pre style={styles.preview}>{request.preview}</pre> : null}
              <div style={styles.actions}>
                <button
                  type="button"
                  data-testid="approval-approve"
                  style={styles.primary}
                  onClick={() => controller.resolve(request.id, "approve")}
                >
                  Approve
                </button>
                <button
                  type="button"
                  data-testid="approval-reject"
                  style={styles.danger}
                  onClick={() => controller.resolve(request.id, "reject")}
                >
                  Reject
                </button>
              </div>
            </li>
          ))}
          <div style={styles.actions}>
            <button type="button" style={styles.button} onClick={() => controller.approveAll()}>
              Approve all
            </button>
            <button type="button" style={styles.button} onClick={() => controller.rejectAll()}>
              Reject all
            </button>
          </div>
        </ul>
      )}
    </section>
  );
}

const styles = {
  root: { font: "13px/1.45 ui-sans-serif, system-ui, sans-serif", color: "var(--oa-text,#1a1a1a)" } as const,
  header: { display: "flex", alignItems: "baseline", gap: 12, marginBottom: 6 } as const,
  title: { margin: 0, fontSize: 15 } as const,
  muted: { color: "var(--oa-text-muted,#5c5c5c)", fontSize: 12 } as const,
  small: { fontSize: 12 } as const,
  modeRow: { display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" as const, marginBottom: 8 } as const,
  input: { padding: "4px 8px", borderRadius: 6, border: "1px solid var(--oa-border-strong,#b8b8b8)", font: "inherit", minWidth: 220 } as const,
  list: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" as const, gap: 8 } as const,
  item: { border: "1px solid var(--oa-warning-border,#c9bda0)", background: "var(--oa-warning-bg,#f1efe8)", borderRadius: 8, padding: 8, display: "flex", flexDirection: "column" as const, gap: 6 } as const,
  itemHead: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" as const } as const,
  kindBadge: { fontSize: 11, textTransform: "uppercase" as const, border: "1px solid var(--oa-warning-border,#c9bda0)", color: "var(--oa-warning,#73613a)", borderRadius: 4, padding: "0 4px" } as const,
  target: { fontFamily: "ui-monospace, monospace", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } as const,
  reason: { color: "var(--oa-text-secondary,#3d3d3d)" } as const,
  preview: { margin: 0, maxHeight: 160, overflow: "auto", background: "var(--oa-surface,#ffffff)", border: "1px solid var(--oa-border,#d9d9d9)", borderRadius: 6, padding: 6, fontFamily: "ui-monospace, monospace", fontSize: 12 } as const,
  actions: { display: "flex", gap: 8 } as const,
  button: { padding: "3px 8px", borderRadius: 6, border: "1px solid var(--oa-border-strong,#b8b8b8)", background: "var(--oa-surface,#ffffff)", cursor: "pointer", font: "inherit" } as const,
  primary: { padding: "3px 8px", borderRadius: 6, border: "1px solid var(--oa-success-border,#b7c2ba)", background: "var(--oa-success-bg,#e9edea)", cursor: "pointer", font: "inherit" } as const,
  danger: { padding: "3px 8px", borderRadius: 6, border: "1px solid var(--oa-error-border,#cdb0b0)", background: "var(--oa-surface,#ffffff)", cursor: "pointer", font: "inherit" } as const,
};

export default Approval;