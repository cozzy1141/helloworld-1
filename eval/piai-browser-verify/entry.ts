/**
 * pi-ai browser verification entry (lane investigate/one-agent-piai-browser-20261214).
 *
 * Runs entirely in the browser bundle (no Node builtins at runtime):
 *  1. import/init of the three pi-ai entrypoints the app uses (`/`, `/models`,
 *     `/compat`), including a capability helper call;
 *  2. UUIDv7 (WebCrypto `getRandomValues` path, no `node:crypto`);
 *  3. faux-provider end-to-end stream through `createModels()` (in-memory, no
 *     network, no key);
 *  4. OpenAI-completions stream through `compat.streamSimple()` against a
 *     local fake endpoint (placeholder key only, no real provider).
 *
 * Results are published on `window.__PIAI_EVIDENCE__` and rendered into #out.
 */
import {
  PI_AI_VERSION,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  uuidv7,
} from "@earendil-works/pi-ai";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { completeSimple, streamSimple } from "@earendil-works/pi-ai/compat";

type Step = {
  name: string;
  ok: boolean;
  ms: number;
  detail?: unknown;
  error?: string;
  stack?: string;
};

type Evidence = {
  marker: string;
  startedAt: string;
  env: Record<string, unknown>;
  steps: Step[];
  verdict: "PASS" | "FAIL";
};

const evidence: Evidence = {
  marker: "OA-PIAI-BROWSER-20261214-DONE",
  startedAt: new Date().toISOString(),
  env: {},
  steps: [],
  verdict: "FAIL",
};

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

async function step(name: string, fn: () => Promise<unknown> | unknown): Promise<unknown> {
  const started = performance.now();
  try {
    const detail = await fn();
    evidence.steps.push({ name, ok: true, ms: Math.round(performance.now() - started), detail });
    return detail;
  } catch (error) {
    evidence.steps.push({
      name,
      ok: false,
      ms: Math.round(performance.now() - started),
      error: describeError(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    return undefined;
  }
}

function collectEnv(): void {
  const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
  evidence.env = {
    userAgent: typeof navigator === "undefined" ? null : navigator.userAgent,
    location: typeof location === "undefined" ? null : location.href,
    hasWindow: typeof window !== "undefined",
    hasDocument: typeof document !== "undefined",
    // A browser build must not depend on a Node `process` object.
    processDefined: typeof proc !== "undefined",
    nodeVersion: proc?.versions?.node ?? null,
    hasFetch: typeof fetch === "function",
    hasWebCrypto: typeof globalThis.crypto?.getRandomValues === "function",
    hasSubtleCrypto: typeof globalThis.crypto?.subtle === "object",
  };
}

async function main(): Promise<void> {
  collectEnv();

  await step("init:entrypoints", () => {
    const model = {
      id: "faux-1",
      name: "faux-1",
      api: "faux",
      provider: "faux",
      baseUrl: "http://localhost:0",
      reasoning: true,
      input: ["text"] as const,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 16384,
    };
    return {
      piAiVersion: PI_AI_VERSION,
      rootFauxProvider: typeof fauxProvider,
      compatStreamSimple: typeof streamSimple,
      compatCompleteSimple: typeof completeSimple,
      supportedLevels: getSupportedThinkingLevels(model as never),
      clampedFromXhigh: clampThinkingLevel(model as never, "xhigh"),
    };
  });

  await step("init:uuidv7-webcrypto", () => {
    const id = uuidv7();
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`unexpected uuid shape: ${id}`);
    return { sample: id };
  });

  await step("call:faux-provider-stream", async () => {
    const faux = fauxProvider({ tokensPerSecond: 0 });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage([fauxThinking("browser check"), fauxText("faux-ok")]),
    ]);
    const model = faux.getModel();
    const context = {
      messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
    };
    const eventTypes: string[] = [];
    let text = "";
    const stream = models.stream(model, context as never);
    for await (const event of stream) {
      eventTypes.push(event.type);
      if (event.type === "text_delta") text += event.delta;
    }
    if (!text.includes("faux-ok")) throw new Error(`missing faux text, got ${JSON.stringify(text)}`);
    return { eventTypes, text, fauxCalls: faux.state.callCount };
  });

  await step("call:compat-openai-completions-local-endpoint", async () => {
    const baseUrl = (window as { __PIAI_MOCK_BASE_URL__?: string }).__PIAI_MOCK_BASE_URL__;
    if (!baseUrl) throw new Error("mock base URL not injected by the runner");
    const model = {
      id: "mock-model",
      name: "mock-model",
      api: "openai-completions" as const,
      provider: "mock",
      baseUrl,
      reasoning: false,
      input: ["text"] as const,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 256,
    };
    const context = {
      messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
    };
    const eventTypes: string[] = [];
    let text = "";
    const stream = streamSimple(model as never, context as never, {
      apiKey: "placeholder-not-a-real-key",
      maxTokens: 64,
    });
    for await (const event of stream) {
      eventTypes.push(event.type);
      if (event.type === "text_delta") text += event.delta;
    }
    if (!text.includes("pong-from-mock")) {
      throw new Error(`mock endpoint text missing, got ${JSON.stringify(text)}`);
    }
    const message = await completeSimple(model as never, context as never, {
      apiKey: "placeholder-not-a-real-key",
      maxTokens: 64,
    });
    if (message.stopReason !== "stop") throw new Error(`unexpected stopReason ${message.stopReason}`);
    return {
      eventTypes,
      streamedText: text,
      completeText: message.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join(""),
      stopReason: message.stopReason,
      usage: message.usage,
    };
  });

  evidence.verdict = evidence.steps.every((entry) => entry.ok) ? "PASS" : "FAIL";
  (window as unknown as { __PIAI_EVIDENCE__: Evidence }).__PIAI_EVIDENCE__ = evidence;

  const out = document.getElementById("out");
  if (out) {
    out.textContent = JSON.stringify(evidence, null, 2);
    out.setAttribute("data-verdict", evidence.verdict);
  }
}

main().catch((error) => {
  evidence.verdict = "FAIL";
  evidence.steps.push({
    name: "fatal",
    ok: false,
    ms: 0,
    error: describeError(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  (window as unknown as { __PIAI_EVIDENCE__: Evidence }).__PIAI_EVIDENCE__ = evidence;
});
