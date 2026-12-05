/**
 * Tool-call loop for pi-agent-core (OA-Wave7 · tool execution layer).
 *
 * Pi emits `{type:"toolCall",id,name,arguments}` blocks. This module takes one
 * such block, routes it (`toolRouter`), runs it on a browser-only backend,
 * applies the Pi context projection (2000 lines / 50 KiB), persists the full
 * output into the host-owned OPFS VFS when it overflows, enforces the shared
 * `Budget` before execution, and — after file-mutating calls — invokes the
 * budgeted lint/test gate from `tools/lintTest.ts`.
 *
 * All VFS flushing goes through the host-owned adapter (`vfs/sync.ts`,
 * `vfs/adapters.ts`): `sync()` is called at both tool-call boundaries and OPFS
 * remains authoritative. Nothing here is imported by the Wave 3 App shell.
 */

import type { ExecutionBackend, TruncationInfo } from "../contracts/execution-backend.ts";
import type { JsonValue, Tool, ToolCallBlock, ToolResult } from "../contracts/tool.ts";
import type { VFS } from "../contracts/vfs.ts";
import type { Budget, BudgetDimension } from "../execution/budget.ts";
import { BudgetExhaustedError } from "../execution/budget.ts";
import type { LintTestScope } from "../tools/lintTest.ts";
import type { SyncController } from "../vfs/sync.ts";
import {
  routeToolCall,
  routeErrorResult,
  type RouteDecision,
  type RouteFailure,
  type RouteSuccess,
} from "./toolRouter.ts";

export const DEFAULT_MAX_OUTPUT_LINES = 2000;
export const DEFAULT_MAX_OUTPUT_BYTES = 50 * 1024;
export const DEFAULT_OVERFLOW_DIR = "/workspace/.oa/tool-overflow";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

function headUtf8(text: string, capBytes: number): string {
  if (capBytes <= 0) return "";
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= capBytes) return text;
  let end = capBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return decoder.decode(bytes.subarray(0, end));
}

export interface SyncBoundary {
  /** Host-owned flush; OPFS is the authority (see vfs/sync.ts). */
  sync(): Promise<void>;
}

export interface LintTestGate {
  readonly hasGate: boolean;
  runGate(scope?: LintTestScope): Promise<{ ok: boolean }>;
}

export type ToolLoopEvent =
  | { type: "route"; toolCallId: string; kind: string; language: string }
  | { type: "route-error"; toolCallId: string; code: string }
  | { type: "sync"; phase: "before" | "after"; toolCallId: string }
  | { type: "budget-denied"; toolCallId: string; dimension?: BudgetDimension; stage: string }
  | { type: "overflow"; toolCallId: string; path?: string; bytes: number; lines: number }
  | { type: "lint-gate"; toolCallId: string; ok: boolean };

export interface OutputProjectionOptions {
  vfs?: VFS;
  overflowDir?: string;
  toolCallId: string;
  toolName: string;
  sequence: number;
  maxLines?: number;
  maxBytes?: number;
}

export interface OutputProjection {
  text: string;
  truncated: boolean;
  lines: number;
  bytes: number;
  keptLines: number;
  keptBytes: number;
  droppedLines: number;
  droppedBytes: number;
  overflowPath?: string;
  overflowError?: string;
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "call";
}

/**
 * Pi context projection: keep the *head* (Pi convention for tool results) and
 * persist the complete text under OPFS. Backends keep the *tail* per their
 * frozen contract; the two limits are deliberately complementary.
 */
export async function projectToolOutput(
  raw: string,
  options: OutputProjectionOptions,
): Promise<OutputProjection> {
  const maxLines = Math.max(1, Math.floor(options.maxLines ?? DEFAULT_MAX_OUTPUT_LINES));
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES));
  const lines = raw.length === 0 ? 0 : raw.split("\n").length;
  const bytes = utf8Bytes(raw);
  let kept = raw;
  if (lines > maxLines) kept = kept.split("\n").slice(0, maxLines).join("\n");
  kept = headUtf8(kept, maxBytes);
  const keptLines = kept.length === 0 ? 0 : kept.split("\n").length;
  const keptBytes = utf8Bytes(kept);
  const truncated = lines > maxLines || bytes > maxBytes;
  const projection: OutputProjection = {
    text: kept,
    truncated,
    lines,
    bytes,
    keptLines,
    keptBytes,
    droppedLines: Math.max(0, lines - keptLines),
    droppedBytes: Math.max(0, bytes - keptBytes),
  };
  if (!truncated) return projection;

  const path = `${options.overflowDir ?? DEFAULT_OVERFLOW_DIR}/${safeId(options.toolName)}-${safeId(options.toolCallId)}-${options.sequence}.txt`;
  if (!options.vfs) {
    projection.text = `${kept}\n…[tool output truncated: ${projection.droppedLines} lines / ${projection.droppedBytes} bytes omitted; no VFS configured for overflow]…`;
    return projection;
  }
  try {
    await options.vfs.write(
      path,
      `[tool=${options.toolName} id=${options.toolCallId}]\n${raw}`,
      { createParents: true },
    );
    projection.overflowPath = path;
    projection.text = `${kept}\n…[tool output truncated: ${projection.droppedLines} lines / ${projection.droppedBytes} bytes omitted; full output: ${path}]…`;
  } catch (error) {
    projection.overflowError = error instanceof Error ? error.message : String(error);
    projection.text = `${kept}\n…[tool output truncated: ${projection.droppedLines} lines / ${projection.droppedBytes} bytes omitted; OPFS overflow write failed: ${projection.overflowError}]…`;
  }
  return projection;
}

export interface ToolLoopOptions {
  backends: Partial<Record<ExecutionBackend["kind"], ExecutionBackend>>;
  router?: { route(call: ToolCallBlock): RouteDecision };
  budget?: Budget;
  /** Host-owned VFS (normally OPFS through `createVfsFromConfig`). */
  vfs?: VFS;
  syncController?: SyncBoundary | Pick<SyncController, "sync">;
  overflowDir?: string;
  maxLines?: number;
  maxBytes?: number;
  lintTest?: {
    runner?: LintTestGate;
    scope?: LintTestScope;
    /** Set true to skip the automatic post-write gate. */
    disabled?: boolean;
  };
  onEvent?: (event: ToolLoopEvent) => void;
}

type CallLike = ToolCallBlock | { name: string; arguments?: Record<string, JsonValue>; id?: string };

function normalizeCall(call: CallLike, toolCallId?: string): ToolCallBlock {
  const id = ("id" in call && typeof call.id === "string" ? call.id : undefined) ?? toolCallId ?? "unknown";
  const args = call.arguments ?? {};
  return { type: "toolCall", id, name: call.name, arguments: args };
}

function detailText(value: JsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function errorResult(code: string, message: string, details: Record<string, JsonValue>): ToolResult {
  return {
    content: [{ type: "text", text: `${code}: ${message}` }],
    details: { code, stage: "error", ...details },
    isError: true,
  };
}

/** Execute one Pi tool call through the router, budget, backend and gate. */
export class ToolLoop {
  private readonly options: ToolLoopOptions;
  private sequence = 0;

  constructor(options: ToolLoopOptions) {
    this.options = options;
    this.options.budget?.start();
  }

  private emit(event: ToolLoopEvent): void {
    this.options.onEvent?.(event);
  }

  private async syncBoundary(phase: "before" | "after", toolCallId: string): Promise<void> {
    const boundary = this.options.syncController ?? (this.options.vfs as VFS & { sync?: () => Promise<void> });
    if (boundary && typeof boundary.sync === "function") await boundary.sync();
    this.emit({ type: "sync", phase, toolCallId });
  }

  async execute(call: CallLike, signal?: AbortSignal): Promise<ToolResult> {
    const normalized = normalizeCall(call);
    const id = normalized.id;
    const budget = this.options.budget;

    const decision: RouteDecision = this.options.router
      ? this.options.router.route(normalized)
      : routeToolCall(normalized);
    if (!decision.ok) {
      const failure: RouteFailure = decision;
      const result = routeErrorResult(failure, id);
      this.emit({ type: "route-error", toolCallId: id, code: failure.code });
      return result;
    }

    budget?.start();
    const check = budget?.check();
    if (check && !check.ok) {
      this.emit({
        type: "budget-denied",
        toolCallId: id,
        dimension: check.exhaustedOn,
        stage: "pre-execution",
      });
      return errorResult("EBUDGET", `execution refused: ${check.exhaustedOn ?? "budget"} exhausted`, {
        stage: "budget",
        toolCallId: id,
        dimension: check.exhaustedOn ?? "budget",
        ...(budget ? { budget: budget.snapshot() as unknown as JsonValue } : {}),
      });
    }
    budget?.recordToolCall(1);
    this.emit({ type: "route", toolCallId: id, kind: decision.kind, language: decision.language });

    const backend = this.options.backends[decision.kind];
    if (!backend) {
      return errorResult("EBACKEND", `no ${decision.kind} backend registered`, {
        stage: "execution",
        toolCallId: id,
      });
    }
    try {
      if (!backend.ready && backend.boot) await backend.boot();
      if (!backend.ready) throw new Error(`${decision.kind} backend is not ready`);
    } catch (error) {
      return errorResult("EBACKEND", error instanceof Error ? error.message : String(error), {
        stage: "boot",
        toolCallId: id,
      });
    }

    const seq = ++this.sequence;
    try {
      await this.syncBoundary("before", id);
      const runResult = await backend.run(decision.command, {
        ...(decision.cwd ? { cwd: decision.cwd } : {}),
        ...(decision.env ? { env: decision.env } : {}),
        ...(decision.timeoutMs !== undefined ? { timeoutMs: decision.timeoutMs } : {}),
        ...(decision.stdin !== undefined ? { stdin: decision.stdin } : {}),
        ...(decision.maxOutputBytes !== undefined ? { maxOutputBytes: decision.maxOutputBytes } : {}),
        ...(signal ? { signal } : {}),
      });
      const text = `${runResult.stdout}${runResult.stderr ? `${runResult.stdout ? "\n" : ""}--- stderr ---\n${runResult.stderr}` : ""}`;
      const projection = await projectToolOutput(text, {
        ...(this.options.vfs ? { vfs: this.options.vfs } : {}),
        ...(this.options.overflowDir ? { overflowDir: this.options.overflowDir } : {}),
        toolCallId: id,
        toolName: normalized.name,
        sequence: seq,
        ...(this.options.maxLines !== undefined ? { maxLines: this.options.maxLines } : {}),
        ...(this.options.maxBytes !== undefined ? { maxBytes: this.options.maxBytes } : {}),
      });
      this.emit({
        type: "overflow",
        toolCallId: id,
        path: projection.overflowPath,
        bytes: projection.droppedBytes,
        lines: projection.droppedLines,
      });

      const details: Record<string, JsonValue> = {
        stage: "result",
        toolCallId: id,
        backend: decision.kind,
        language: decision.language,
        exitCode: runResult.exitCode,
        timedOut: runResult.timedOut,
        cancelled: runResult.cancelled,
        ...(runResult.terminationReason ? { terminationReason: runResult.terminationReason } : {}),
        durationMs: runResult.durationMs,
        lines: projection.lines,
        bytes: projection.bytes,
        droppedLines: projection.droppedLines,
        droppedBytes: projection.droppedBytes,
        truncated: projection.truncated,
        backendTruncated: truncateInfo(decision, runResult),
        ...(projection.overflowPath ? { overflowPath: projection.overflowPath } : {}),
        ...(projection.overflowError ? { overflowError: projection.overflowError } : {}),
        ...(budget ? { budget: budget.snapshot() as unknown as JsonValue } : {}),
      };

      let gateOk: boolean | undefined;
      const gate = this.options.lintTest?.runner;
      if (decision.mutatesFiles && gate?.hasGate && this.options.lintTest?.disabled !== true) {
        const gateCheck = budget?.check();
        if (gateCheck && !gateCheck.ok) {
          this.emit({ type: "lint-gate", toolCallId: id, ok: false });
          return errorResult("EBUDGET", `lint/test gate refused: ${gateCheck.exhaustedOn ?? "budget"} exhausted`, {
            ...details,
            stage: "lint-gate",
            dimension: gateCheck.exhaustedOn ?? "budget",
          });
        }
        try {
          const outcome = await gate.runGate(this.options.lintTest?.scope ?? {});
          gateOk = outcome.ok;
        } catch (error) {
          if (error instanceof BudgetExhaustedError) {
            this.emit({ type: "lint-gate", toolCallId: id, ok: false });
            return errorResult("EBUDGET", error.message, {
              ...details,
              stage: "lint-gate",
              dimension: error.dimension,
            });
          }
          gateOk = false;
          details.gateError = error instanceof Error ? error.message : String(error);
        }
        this.emit({ type: "lint-gate", toolCallId: id, ok: gateOk });
        details.gateOk = gateOk;
      }

      await this.syncBoundary("after", id);
      const failed =
        gateOk === false ||
        runResult.exitCode !== 0 ||
        runResult.timedOut ||
        runResult.cancelled ||
        Boolean(projection.overflowError);
      return {
        content: [{ type: "text", text: projection.text }],
        details,
        ...(failed ? { isError: true } : {}),
      };
    } catch (error) {
      return errorResult("EIO", error instanceof Error ? error.message : String(error), {
        stage: "execution",
        toolCallId: id,
      });
    }
  }

  /** Contract `Tool` adapter: drop-in for `adaptTool()` / pi-agent-core. */
  asTool(
    name = "execute",
    label = "执行工具",
    description = "Route a tool call to a browser-only execution backend.",
  ): Tool {
    const loop = this;
    return {
      name,
      label,
      description,
      paramsSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell/Node command or Python/JS source." },
          code: { type: "string", description: "Alias for command." },
          language: { type: "string", description: "shell | bash | node | python | codemode." },
          cwd: { type: "string" },
          stdin: { type: "string" },
          timeoutMs: { type: "number" },
          restricted: { type: "boolean" },
        },
        additionalProperties: true,
      },
      async execute(toolCallId, params, signal): Promise<ToolResult> {
        return loop.execute(normalizeCall({ name, arguments: params }, toolCallId), signal);
      },
    };
  }
}

function truncateInfo(decision: RouteSuccess, result: { truncated: TruncationInfo }): JsonValue {
  return {
    stdout: result.truncated.stdout,
    stderr: result.truncated.stderr,
    stdoutDroppedBytes: result.truncated.stdoutDroppedBytes,
    stderrDroppedBytes: result.truncated.stderrDroppedBytes,
    ...(result.truncated.reason ? { reason: result.truncated.reason } : {}),
    backend: decision.kind,
  };
}

export function createToolLoop(options: ToolLoopOptions): ToolLoop {
  return new ToolLoop(options);
}

export async function executeToolCall(
  call: CallLike,
  options: ToolLoopOptions,
  signal?: AbortSignal,
): Promise<ToolResult> {
  return createToolLoop(options).execute(call, signal);
}

/** Backwards-friendly helper for hosts that need the raw routed text. */
export function resultText(result: ToolResult): string {
  return result.content.map((block) => detailText(block.type === "text" ? block.text : "")).join("\n");
}
