/**
 * Thin stateful wrapper over pi-agent-core's `agentLoop()` /
 * `agentLoopContinue()` (Pi v1.6.1). It deliberately does NOT use
 * `AgentHarness` (that type does not exist in pi-agent-core 1.6.1).
 *
 * Owns:
 *   - the transcript (system + user/assistant/toolResult messages)
 *   - tool execution mode (`parallel` by default, per Pi)
 *   - steering/follow-up queues and abort/idle semantics
 *   - compaction hooks. `prepareNextTurn` runs the compaction check first; the
 *     loop then polls steering immediately afterwards, which is Pi's order
 *     (prepareNextTurn -> getSteeringMessages -> turn_start).
 */

import { agentLoop, agentLoopContinue } from "@earendil-works/pi-agent-core";
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AgentMessage,
  AgentTool,
  StreamFn,
} from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai/compat";

import type { Usage } from "../contracts/usage.ts";
import type { Tool as ContractTool, ToolUpdate } from "../contracts/tool.ts";
import {
  COMPACTION_SUMMARY_PREFIX,
  type CompactionDetails,
  type TranscriptMessage,
} from "../compaction/entries.ts";
import {
  DEFAULT_COMPACTION_SETTINGS,
  compactionModelKey,
  resolveCompactionSettings,
  type CompactionSettings,
  type ResolvedCompactionSettings,
} from "../compaction/settings.ts";
import {
  estimateContextTokens,
  isContextOverflowError,
  type CompactionCheckpoint,
} from "../compaction/shouldCompact.ts";
import { maskMessages } from "../compaction/mask.ts";
import { compactMessages, type SummaryGenerator } from "../compaction/summarize.ts";
import { AgentQueues, type QueueMode } from "./queues.ts";

export type ToolExecutionMode = "parallel" | "sequential";

export interface CompactionEvent {
  type: "compaction";
  mode: "mask" | "summary" | "mask+summary";
  checkpoint: CompactionCheckpoint;
  tokensBefore: number;
  tokensAfter: number;
  /** Usage from the summary call; mask-only compactions have zero cost. */
  usage?: Usage;
  details?: CompactionDetails;
  firstKeptMessageIndex?: number;
}

export interface SteeringEvent {
  type: "steering";
  message: AgentMessage;
  queue: "steering";
}

export interface FollowUpEvent {
  type: "follow-up";
  message: AgentMessage;
  queue: "follow-up";
}

export interface ContextWarningEvent {
  type: "context-warning";
  message: string;
  tokens: number;
  contextWindow: number;
  threshold: number;
}

export type WaveAgentEvent =
  | AgentEvent
  | CompactionEvent
  | SteeringEvent
  | FollowUpEvent
  | ContextWarningEvent;

export type WaveAgentListener = (event: WaveAgentEvent, signal: AbortSignal) => Promise<void> | void;

export interface AgentCompactionOptions {
  settings?: CompactionSettings;
  /** Required to run threshold checks; usually `model.contextWindow`. */
  contextWindow?: number;
  /** Pi uses the model output limit for summary calls. */
  maxOutputTokens?: number;
  /** When omitted, summary compaction is unavailable and masking is the only step. */
  generate?: SummaryGenerator;
  /** Optional provider/model id for model overrides. Defaults to `${provider}/${model.id}`. */
  modelKey?: string;
}

export interface WaveAgentOptions {
  model: Model<any>;
  streamFn: StreamFn;
  systemPrompt?: string;
  tools?: Array<AgentTool<any> | ContractTool>;
  messages?: AgentMessage[];
  convertToLlm?: (messages: AgentMessage[]) => unknown[];
  steeringMode?: QueueMode;
  followUpMode?: QueueMode;
  toolExecution?: ToolExecutionMode;
  sessionId?: string;
  compaction?: AgentCompactionOptions;
  /** Optional pre-built queues (e.g. restored from IndexedDB). */
  queues?: AgentQueues<AgentMessage>;
}

type AgentStream = AsyncIterable<AgentEvent> & { result(): Promise<AgentMessage[]> };

const INERT_SIGNAL = new AbortController().signal;

function defaultConvertToLlm(messages: AgentMessage[]): unknown[] {
  return messages.filter(
    (message) =>
      message.role === "system" ||
      message.role === "user" ||
      message.role === "assistant" ||
      message.role === "toolResult",
  );
}

function isContractTool(tool: AgentTool<any> | ContractTool): tool is ContractTool {
  return "paramsSchema" in tool && "execute" in tool;
}

/** Adapt a frozen Wave 0 contract Tool to pi-agent-core's AgentTool. */
export function adaptTool(tool: ContractTool): AgentTool<any> {
  return {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.paramsSchema as unknown as object,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const result = await tool.execute(
        toolCallId,
        params as Record<string, never>,
        signal,
        (update: ToolUpdate) => {
          onUpdate?.({
            content: (update.content ?? []) as never,
            details: (update.details ?? {}) as never,
          });
        },
      );
      return {
        content: result.content as never,
        details: (result.details ?? {}) as never,
        isError: result.isError,
        terminate: result.terminate,
      };
    },
  };
}

function systemMessage(prompt: string): AgentMessage {
  return { role: "system", content: prompt, timestamp: Date.now() } as AgentMessage;
}

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as AgentMessage;
}

export class WaveAgent {
  private readonly model: Model<any>;
  private readonly streamFn: StreamFn;
  private readonly listeners = new Set<WaveAgentListener>();
  private readonly convertToLlm: (messages: AgentMessage[]) => unknown[];
  private readonly toolExecution: ToolExecutionMode;
  private readonly sessionId?: string;
  private readonly compactionOptions: AgentCompactionOptions;
  private readonly resolvedCompaction: ResolvedCompactionSettings;
  private _tools: AgentTool<any>[];
  private _messages: AgentMessage[];
  public readonly queues: AgentQueues<AgentMessage>;
  private running = false;
  private warnedTokens = 0;

  constructor(options: WaveAgentOptions) {
    this.model = options.model;
    this.streamFn = options.streamFn;
    this.convertToLlm = options.convertToLlm ?? defaultConvertToLlm;
    this.toolExecution = options.toolExecution ?? "parallel";
    this.sessionId = options.sessionId;
    this.compactionOptions = options.compaction ?? {};
    this.resolvedCompaction = resolveCompactionSettings(
      this.compactionOptions.settings ?? (DEFAULT_COMPACTION_SETTINGS as CompactionSettings),
      this.compactionOptions.modelKey ??
        compactionModelKey(
          (this.model as { provider?: string }).provider ?? "unknown",
          (this.model as { id?: string }).id ?? "unknown",
        ),
    );

    this._tools = (options.tools ?? []).map((tool) => (isContractTool(tool) ? adaptTool(tool) : tool));
    const initial = (options.messages ?? []).slice();
    if (options.systemPrompt && initial[0]?.role !== "system") {
      initial.unshift(systemMessage(options.systemPrompt));
    }
    this._messages = initial;
    this.queues =
      options.queues ??
      new AgentQueues<AgentMessage>({
        steeringMode: options.steeringMode,
        followUpMode: options.followUpMode,
      });
  }

  get messages(): AgentMessage[] {
    return this._messages.slice();
  }

  get tools(): AgentTool<any>[] {
    return this._tools.slice();
  }

  set tools(tools: Array<AgentTool<any> | ContractTool>) {
    this._tools = tools.map((tool) => (isContractTool(tool) ? adaptTool(tool) : tool));
  }

  get isStreaming(): boolean {
    return this.running;
  }

  get contextWindow(): number {
    return (
      this.compactionOptions.contextWindow ??
      (this.model as { contextWindow?: number }).contextWindow ??
      128000
    );
  }

  get maxOutputTokens(): number {
    return (
      this.compactionOptions.maxOutputTokens ??
      (this.model as { maxTokens?: number }).maxTokens ??
      8192
    );
  }

  get settings(): ResolvedCompactionSettings {
    return this.resolvedCompaction;
  }

  subscribe(listener: WaveAgentListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Queue a steering message (injected at the next turn boundary). */
  steer(message: AgentMessage | string): string {
    return this.queues.steer(typeof message === "string" ? userMessage(message) : message);
  }

  /** Queue a follow-up message (injected after the agent would otherwise stop). */
  followUp(message: AgentMessage | string): string {
    return this.queues.followUp(typeof message === "string" ? userMessage(message) : message);
  }

  abort(): void {
    this.queues.abort();
  }

  waitForIdle(): Promise<void> {
    return this.queues.waitForIdle();
  }

  async prompt(input: string | AgentMessage | AgentMessage[]): Promise<void> {
    if (this.running) {
      throw new Error("Agent is already processing. Use steer() or followUp() to queue messages.");
    }
    const messages =
      typeof input === "string" ? [userMessage(input)] : Array.isArray(input) ? input : [input];

    // Checkpoint: before a new user prompt.
    await this.compactBefore("before-user-prompt");

    await this.runWithOverflowRecovery((signal) =>
      agentLoop(messages, this.snapshotContext(), this.createConfig(signal), signal, this.streamFn),
    );
  }

  async continue(): Promise<void> {
    if (this.running) {
      throw new Error("Agent is already processing. Wait for completion before continuing.");
    }
    const last = this._messages[this._messages.length - 1];
    if (!last || this._messages.every((message) => message.role === "system")) {
      throw new Error("No messages to continue from");
    }
    if (last.role === "assistant") {
      const steering = this.queues.drainSteering();
      if (steering.length > 0) {
        for (const message of steering) {
          await this.emit({ type: "steering", message, queue: "steering" }, undefined);
        }
        await this.prompt(steering);
        return;
      }
      const followUps = this.queues.drainFollowUps();
      if (followUps.length > 0) {
        for (const message of followUps) {
          await this.emit({ type: "follow-up", message, queue: "follow-up" }, undefined);
        }
        await this.prompt(followUps);
        return;
      }
      throw new Error("Cannot continue from message role: assistant");
    }
    await this.compactBefore("before-assistant");
    await this.runWithOverflowRecovery((signal) =>
      agentLoopContinue(this.snapshotContext(), this.createConfig(signal), signal, this.streamFn),
    );
  }

  private snapshotContext(): AgentContext {
    return { messages: this._messages.slice(), tools: this._tools.slice() };
  }

  private createConfig(signal: AbortSignal | undefined): AgentLoopConfig {
    return {
      model: this.model,
      sessionId: this.sessionId,
      toolExecution: this.toolExecution,
      convertToLlm: ((messages: AgentMessage[]) => this.convertToLlm(messages)) as never,
      getSteeringMessages: async () => {
        const messages = this.queues.drainSteering();
        for (const message of messages) {
          await this.emit({ type: "steering", message, queue: "steering" }, signal);
        }
        return messages;
      },
      getFollowUpMessages: async () => {
        const messages = this.queues.drainFollowUps();
        for (const message of messages) {
          await this.emit({ type: "follow-up", message, queue: "follow-up" }, signal);
        }
        return messages;
      },
      prepareNextTurn: async (turn) => {
        // 1) compaction check, then 2) the loop polls steering (Pi order).
        const update = await this.prepareNextTurn(turn.context.messages, signal);
        if (!update) return undefined;
        return { context: { ...turn.context, messages: update } };
      },
    } as AgentLoopConfig;
  }

  private async runWithOverflowRecovery(start: (signal: AbortSignal) => AgentStream): Promise<void> {
    await this.run(start);
    if (!this.detectOverflow() || !this.resolvedCompaction.enabled) return;

    const result = await this.compactNow(this._messages, "overflow-recovery", this.queues.signal);
    if (!result || !this.compactionOptions.generate) return;
    const failed = this._messages[this._messages.length - 1];
    this._messages = result.messages.filter((message) => message !== failed);

    // Single compact-and-retry attempt (Pi); a second overflow ends the run.
    await this.run((signal) =>
      agentLoopContinue(
        { messages: this._messages.slice(), tools: this._tools.slice() },
        this.createConfig(signal),
        signal,
        this.streamFn,
      ),
    );
  }

  private async run(start: (signal: AbortSignal) => AgentStream): Promise<void> {
    if (this.running) throw new Error("Agent is already processing.");
    const controller = this.queues.beginRun();
    this.running = true;
    try {
      const stream = start(controller.signal);
      for await (const event of stream) {
        await this.handleEvent(event, controller.signal);
      }
      await stream.result();
    } finally {
      this.running = false;
      this.queues.endRun();
    }
  }

  private async handleEvent(event: AgentEvent, signal: AbortSignal): Promise<void> {
    if (event.type === "message_end" && event.message.role !== "system") {
      this._messages.push(event.message);
    }
    await this.emit(event, signal);
  }

  private async emit(event: WaveAgentEvent, signal: AbortSignal | undefined): Promise<void> {
    const activeSignal = signal ?? this.queues.signal ?? INERT_SIGNAL;
    for (const listener of this.listeners) {
      try {
        await listener(event, activeSignal);
      } catch {
        // Listener failures must not corrupt the run.
      }
    }
  }

  private async prepareNextTurn(
    messages: AgentMessage[],
    signal: AbortSignal | undefined,
  ): Promise<AgentMessage[] | undefined> {
    const checkpoint: CompactionCheckpoint =
      messages[messages.length - 1]?.role === "toolResult" ? "after-tool" : "before-assistant";
    const result = await this.compactNow(messages, checkpoint, signal);
    if (!result) return undefined;
    this._messages = result.messages;
    return result.messages;
  }

  private async compactBefore(checkpoint: CompactionCheckpoint): Promise<void> {
    const tokens = this.contextTokens(this._messages);
    const threshold = this.contextWindow - this.resolvedCompaction.reserveTokens;
    if (tokens <= threshold) {
      this.warnedTokens = 0;
      return;
    }
    const result = await this.compactNow(this._messages, checkpoint, undefined);
    if (result) {
      this._messages = result.messages;
    }
  }

  private contextTokens(messages: AgentMessage[]): number {
    return estimateContextTokens(messages as unknown as TranscriptMessage[]).tokens;
  }

  /**
   * Apply masking first (zero LLM calls). If still over budget and summary is
   * enabled, run the Pi-format LLM summary. Both switches are independent.
   */
  private async compactNow(
    messages: AgentMessage[],
    checkpoint: CompactionCheckpoint,
    signal: AbortSignal | undefined,
  ): Promise<{ messages: AgentMessage[]; tokensAfter: number } | undefined> {
    const settings = this.resolvedCompaction;
    if (!settings.enabled) {
      await this.emitWarning(messages, checkpoint, "上下文可能溢出（compaction.enabled=false）", signal);
      return undefined;
    }

    const tokensBefore = this.contextTokens(messages);
    const threshold = this.contextWindow - settings.reserveTokens;
    if (checkpoint !== "overflow-recovery" && tokensBefore <= threshold) {
      this.warnedTokens = 0;
      return undefined;
    }
    const system = messages.find((message) => message.role === "system");
    const body = messages.filter((message) => message.role !== "system");

    let working = body as unknown as TranscriptMessage[];
    let mode: "mask" | "summary" | "mask+summary" | undefined;
    if (settings.mask.enabled) {
      const masked = maskMessages(working, settings.mask);
      if (masked.stats.maskedCount > 0) {
        working = masked.messages;
        mode = "mask";
      }
    }

    const maskedTokens = this.contextTokens(working as unknown as AgentMessage[]);
    let summaryUsage: Usage | undefined;
    let details: CompactionDetails | undefined;
    let firstKeptMessageIndex: number | undefined;

    if (maskedTokens > threshold && settings.summarize.enabled && this.compactionOptions.generate) {
      try {
        const result = await compactMessages(working, {
          settings,
          generate: this.compactionOptions.generate,
          maxOutputTokens: this.maxOutputTokens,
          signal,
        });
        const summaryMessage = {
          role: "user",
          content: `${COMPACTION_SUMMARY_PREFIX}${result.summary}`,
          timestamp: Date.now(),
        } as AgentMessage;
        working = [
          summaryMessage,
          ...working.slice(result.firstKeptMessageIndex),
        ] as TranscriptMessage[];
        summaryUsage = result.usage;
        details = result.details;
        firstKeptMessageIndex = result.firstKeptMessageIndex;
        mode = mode === "mask" ? "mask+summary" : "summary";
      } catch {
        // Keep the deterministic mask (if any) and warn instead of breaking the run.
        await this.emitWarning(messages, checkpoint, "压缩摘要失败，已回落到掩码/原文", signal);
      }
    }

    if (!mode) {
      await this.emitWarning(messages, checkpoint, "上下文可能溢出（掩码与摘要均不可用）", signal);
      return undefined;
    }

    const next = (system ? [system, ...working] : working) as AgentMessage[];
    const tokensAfter = this.contextTokens(next);
    await this.emit(
      {
        type: "compaction",
        mode,
        checkpoint,
        tokensBefore,
        tokensAfter,
        ...(summaryUsage ? { usage: summaryUsage } : {}),
        ...(details ? { details } : {}),
        ...(firstKeptMessageIndex !== undefined ? { firstKeptMessageIndex } : {}),
      },
      signal,
    );

    if (tokensAfter > threshold) {
      await this.emitWarning(next, checkpoint, "压缩后仍接近上下文上限，可能溢出", signal);
    }
    return { messages: next, tokensAfter };
  }

  private async emitWarning(
    messages: AgentMessage[],
    checkpoint: CompactionCheckpoint,
    text: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (this.warnedTokens > 0) return;
    const tokens = this.contextTokens(messages);
    this.warnedTokens = tokens;
    await this.emit(
      {
        type: "context-warning",
        message: text,
        tokens,
        contextWindow: this.contextWindow,
        threshold: this.contextWindow - this.resolvedCompaction.reserveTokens,
      },
      signal,
    );
  }

  private detectOverflow(): boolean {
    const last = this._messages[this._messages.length - 1];
    if (!last || last.role !== "assistant") return false;
    const stopReason = (last as { stopReason?: string }).stopReason;
    const error = (last as { errorMessage?: string }).errorMessage;
    return stopReason === "error" && isContextOverflowError(error);
  }
}