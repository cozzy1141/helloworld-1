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
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";

export interface GenerationTurnInput {
  model: Model<any>;
  systemPrompt: string;
  /** Messages before the new user prompt (from the session manager). */
  messages: AgentMessage[];
  prompt: AgentMessage;
  apiKey: string;
  streamFn: StreamFn;
  onEvent: (event: AgentEvent) => void;
  signal?: AbortSignal;
}

export async function runGenerationTurn(input: GenerationTurnInput): Promise<AgentMessage[]> {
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
  };

  const stream = agentLoop([input.prompt], { messages }, config, input.signal, input.streamFn);
  for await (const event of stream) input.onEvent(event);
  const produced = await stream.result();
  agent.state.messages = [...messages, ...produced];
  return produced;
}
