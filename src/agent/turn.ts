/**
 * Wave 6 generation turn.
 *
 * Uses pi-agent-core's `Agent` as the turn owner and its low-level
 * `agentLoop()` as the executor. Events are forwarded to the UI so streamed
 * text deltas can be rendered incrementally; the final assistant message is
 * returned for transcript/usage accounting.
 *
 * Ownership: agent loop wiring (Wave 6).
 */

import {
  Agent,
  agentLoop,
  type AgentEvent,
  type AgentLoopConfig,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";

import { adaptTool } from "./agent.ts";
import type { Tool } from "../contracts/tool.ts";

export interface GenerationTurnInput {
  model: Model<any>;
  systemPrompt: string;
  /** Messages before the new user prompt (from the session manager). */
  messages: AgentMessage[];
  prompt: AgentMessage;
  apiKey: string;
  streamFn: StreamFn;
  onEvent: (event: AgentEvent) => void;
  /** Ask-mode gate. The UI must pass approvalBeforeToolCall(controller) here;
   *  a tool call without a human decision is blocked, not executed. */
  beforeToolCall?: NonNullable<AgentLoopConfig["beforeToolCall"]>;
  signal?: AbortSignal;
  /** Contract tools (e.g. ToolLoop.asTool()) or native Pi tools for this turn. */
  tools?: readonly (AgentTool<any> | Tool)[];
  /**
   * Live tool source, re-read before the first request and at every
   * `prepareNextTurn` boundary (OA-GAP-Q1 dynamic assembly). When the
   * assembled set changed — an MCP server connected/refreshed/removed
   * mid-run, a tool was registered — the replacement context reaches the
   * next model request in this same run, mirroring Pi's dynamic tool
   * loading. Takes precedence over `tools` when both are supplied.
   */
  getTools?: () => readonly (AgentTool<any> | Tool)[];
}

export async function runGenerationTurn(input: GenerationTurnInput): Promise<AgentMessage[]> {
  // The App passes frozen contract tools (ToolLoop.asTool()); pi-agent-core
  // needs its own AgentTool shape for execution and tool declarations.
  const adaptAll = (list: readonly (AgentTool<any> | Tool)[]): AgentTool<any>[] =>
    list.map((tool) => ("paramsSchema" in tool ? adaptTool(tool) : tool));
  let tools = adaptAll(input.getTools?.() ?? input.tools ?? []);
  const signatureOf = (list: readonly AgentTool<any>[]): string =>
    list
      .map((tool) => `${tool.name}\n${tool.description}\n${JSON.stringify(tool.parameters ?? {})}`)
      .join("\n---\n");
  let toolSignature = signatureOf(tools);
  // AgentLoop context carries system messages inside the transcript; pi-ai's
  // default convertToLlm promotes them to LLM system messages.
  const messages =
    input.messages[0]?.role === "system"
      ? input.messages
      : [
          {
            role: "system",
            content: [{ type: "text", text: input.systemPrompt }],
            timestamp: Date.now(),
          } as AgentMessage,
          ...input.messages,
        ];

  const agent = new Agent({
    initialState: {
      systemPrompt: input.systemPrompt,
      model: input.model,
      thinkingLevel: "off",
      messages,
      tools,
    },
    streamFn: input.streamFn,
    getApiKey: () => input.apiKey,
  });

  const config: AgentLoopConfig = {
    model: input.model,
    convertToLlm: agent.convertToLlm,
    transformContext: agent.transformContext,
    getApiKey: agent.getApiKey,
    onPayload: agent.onPayload,
    onResponse: agent.onResponse,
    onProviderStreamEvent: agent.onProviderStreamEvent,
    transport: agent.transport,
    ...(input.beforeToolCall ? { beforeToolCall: input.beforeToolCall } : {}),
  };
  // Mid-run dynamic refresh (Pi `prepareNextTurn`): re-assemble from the live
  // source after tool results land; only a changed signature replaces the
  // context tools for the next provider request.
  if (input.getTools) {
    const getTools = input.getTools;
    const prepareNextTurn: NonNullable<AgentLoopConfig["prepareNextTurn"]> = (turn) => {
      const refreshed = adaptAll(getTools());
      const signature = signatureOf(refreshed);
      if (signature === toolSignature) return undefined;
      toolSignature = signature;
      tools = refreshed;
      agent.state.tools = refreshed;
      return { context: { ...turn.context, tools: refreshed } };
    };
    config.prepareNextTurn = prepareNextTurn;
  }

  const stream = agentLoop(
    [input.prompt],
    { messages, tools },
    config,
    input.signal,
    input.streamFn,
  );
  for await (const event of stream) input.onEvent(event);
  const produced = await stream.result();
  agent.state.messages = [...messages, ...produced];
  return produced;
}
