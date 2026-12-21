/**
 * OA-GAP-Q5: thinking-level selector through-wiring (3627 §3 Q5).
 *
 * Acceptance mapping:
 *  ① a non-off selected level reaches the request policy verbatim for a
 *    reasoning model; an unsupported model falls back to off with a
 *    structured (non-silent) resolution callback.
 *  ② changing the level appends a `thinking_level_change` session entry:
 *    SessionTree already renders that type, the JSONL export contains it,
 *    and replay (`fromJsonl` + `currentThinkingLevel`) restores the level —
 *    branch-aware, so reverting past the entry restores the earlier level.
 *  ③ the level persists across reload like provider/modelId, while apiKey
 *    stays in the session sink only.
 *
 * The last case is the live path: real Wave3App in jsdom, real panel
 * `<select>`, real generation turn, captured `/api/proxy` envelope.
 * Pure frontend throughout — no server sandbox is involved.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";

import {
  APP_THINKING_LEVELS,
  defaultSettings,
  loadSettings,
  modelOptions,
  normalizeThinkingLevel,
  persistedSettings,
  saveSettings,
  thinkingLevelOptions,
  type AppSettings,
} from "../src/providers/settings.ts";
import { resolveThinkingLevel, runGenerationTurn, type ThinkingLevelResolution } from "../src/agent/turn.ts";
import { SessionManager } from "../src/session/manager.ts";
import { branchThinkingLevel } from "../src/session/sessionActions.ts";
import { MemorySecretSink, SETTINGS_CREDENTIAL_KEY } from "../src/execution/secret-sink.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

const KEY = "q5-test-key-never-a-real-secret";

class MemoryStorage {
  readonly rows = new Map<string, string>();
  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.rows.set(key, value);
  }
  removeItem(key: string): void {
    this.rows.delete(key);
  }
  raw(): string {
    return Array.from(this.rows.values()).join("\n");
  }
}

function fakeModel(reasoning: boolean, thinkingLevelMap?: Record<string, string | null>): Model<any> {
  return {
    id: "q5-faux",
    provider: "faux",
    api: "faux",
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    contextWindow: 128000,
    maxTokens: 512,
  } as unknown as Model<any>;
}

test("Q5 settings: default is off and only the documented ladder is accepted", () => {
  assert.equal(defaultSettings().thinkingLevel, "off");
  assert.deepEqual([...APP_THINKING_LEVELS], ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  for (const level of APP_THINKING_LEVELS) assert.equal(normalizeThinkingLevel(level), level);
  for (const bad of [undefined, null, "", "banana", "HIGH", 3, {}]) {
    assert.equal(normalizeThinkingLevel(bad), "off", `${String(bad)} must degrade to off`);
  }
});

test("Q5 acceptance ③: level and apiKey both persist across reload", () => {
  const storage = new MemoryStorage();
  const sink = new MemorySecretSink();
  const settings: AppSettings = { ...defaultSettings(), thinkingLevel: "high", apiKey: KEY };
  assert.deepEqual(saveSettings(settings, storage, sink), { ok: true });
  assert.ok(storage.raw().includes('"thinkingLevel":"high"'), "level is in the persisted payload");
  assert.ok(storage.raw().includes('"apiKey"'), "the key is persisted in site storage");
  assert.equal(sink.get(SETTINGS_CREDENTIAL_KEY), KEY, "key also lands in the redaction sink");

  const reloaded = loadSettings(storage, new MemorySecretSink());
  assert.equal(reloaded.thinkingLevel, "high", "level survives a fresh session (reload)");
  assert.equal(reloaded.apiKey, KEY, "the saved key survives reload — no unlock step");
});

test("Q5 settings shapes: legacy/invalid payloads load as off; persisted projection is exact", () => {
  const storage = new MemoryStorage();
  storage.setItem("oa-wave3-settings-v1", JSON.stringify({ provider: "deepseek", modelId: "deepseek-flash", baseUrl: "https://x.example/v1" }));
  assert.equal(loadSettings(storage, new MemorySecretSink()).thinkingLevel, "off", "missing field → off");
  storage.setItem("oa-wave3-settings-v1", JSON.stringify({ provider: "p", modelId: "m", baseUrl: "https://x.example/v1", thinkingLevel: "banana" }));
  assert.equal(loadSettings(storage, new MemorySecretSink()).thinkingLevel, "off", "invalid stored value → off");

  const projected = persistedSettings({ ...defaultSettings(), thinkingLevel: "low", apiKey: KEY });
  assert.deepEqual(Object.keys(projected).sort(), ["apiKey", "baseUrl", "modelId", "provider", "thinkingLevel"]);
  assert.deepEqual(projected, {
    provider: defaultSettings().provider,
    modelId: defaultSettings().modelId,
    baseUrl: defaultSettings().baseUrl,
    thinkingLevel: "low",
    apiKey: KEY,
  });
});

test("Q5 options: reasoning models offer the full ladder, others only off; catalog flag flows to ModelOption", () => {
  assert.deepEqual(thinkingLevelOptions(true), [...APP_THINKING_LEVELS]);
  assert.deepEqual(thinkingLevelOptions(false), ["off"]);
  assert.deepEqual(thinkingLevelOptions(undefined), ["off"]);

  const options = modelOptions();
  const flash = options.find((option) => option.provider === "deepseek" && option.id === "deepseek-flash");
  assert.equal(flash?.reasoning, true, "default model is a catalog reasoning model");
  const nonReasoning = options.find((option) => option.reasoning === false);
  assert.ok(nonReasoning, "catalog contains non-reasoning models");
  assert.deepEqual(thinkingLevelOptions(nonReasoning.reasoning), ["off"]);
});

test("Q5 resolveThinkingLevel: pi-ai clamp matrix (supported verbatim, unsupported structured)", () => {
  const reasoning = fakeModel(true, { minimal: null, medium: null });
  const ok = resolveThinkingLevel(reasoning, "high");
  // pi-ai: xhigh/max are supported only when explicitly mapped; unmapped
  // max is therefore absent here and clamps down to high.
  assert.deepEqual(ok.supported, ["off", "low", "high"]);
  assert.equal(ok.resolved, "high");
  assert.equal(ok.clamped, false);

  const clampedMax = resolveThinkingLevel(reasoning, "max");
  assert.equal(clampedMax.resolved, "high", "unmapped max clamps down to the highest supported level");
  assert.equal(clampedMax.clamped, true);
  const clampedFromNull = resolveThinkingLevel(reasoning, "medium");
  assert.equal(clampedFromNull.resolved, "high", "null-mapped medium clamps to nearest supported");
  assert.equal(clampedFromNull.clamped, true);
  assert.equal(clampedFromNull.requested, "medium");

  const nonReasoning = resolveThinkingLevel(fakeModel(false), "high");
  assert.deepEqual(nonReasoning.supported, ["off"]);
  assert.equal(nonReasoning.resolved, "off", "non-reasoning model falls back to off");
  assert.equal(nonReasoning.clamped, true);

  const absent = resolveThinkingLevel(fakeModel(false), undefined);
  assert.equal(absent.resolved, "off");
  assert.equal(absent.clamped, false, "no request → off without a fallback event (Q4 compat)");
});

async function runCapturedTurn(model: Model<any>, requested: "high" | undefined) {
  const faux = createFauxCore({ models: [{ id: "q5-turn", contextWindow: 128000, maxTokens: 512 }], tokensPerSecond: 0 });
  faux.setResponses([fauxAssistantMessage("OK")]);
  const seenOptions: Array<Record<string, unknown> | undefined> = [];
  const resolutions: ThinkingLevelResolution[] = [];
  const streamFn = ((m: Model<any>, c: unknown, o: Record<string, unknown>) => {
    seenOptions.push(o);
    return faux.streamSimple(m, c as never, o as never);
  }) as unknown as StreamFn;
  const produced = await runGenerationTurn({
    model,
    systemPrompt: "q5 turn test",
    messages: [],
    prompt: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() } as AgentMessage,
    apiKey: "",
    streamFn,
    onEvent: () => {},
    ...(requested ? { thinkingLevel: requested } : {}),
    onThinkingLevelResolved: (resolution) => resolutions.push(resolution),
  });
  return { produced, seenOptions, resolutions };
}

test("Q5 acceptance ① (turn): a supported non-off level reaches the stream options verbatim", async () => {
  const { seenOptions, resolutions } = await runCapturedTurn(fakeModel(true), "high");
  assert.equal(seenOptions[0]?.reasoning, "high", "agent loop forwards the resolved level as reasoning");
  assert.deepEqual(resolutions, [], "no clamp → no fallback notice");
});

test("Q5 acceptance ① (turn): unsupported model falls back to off with a structured notice", async () => {
  const { seenOptions, resolutions } = await runCapturedTurn(fakeModel(false), "high");
  assert.equal(seenOptions[0]?.reasoning, undefined, "off is forwarded as no reasoning effort");
  assert.equal(resolutions.length, 1, "fallback is surfaced exactly once, never silent");
  assert.equal(resolutions[0].requested, "high");
  assert.equal(resolutions[0].resolved, "off");
  assert.equal(resolutions[0].clamped, true);
});

test("Q5 acceptance ② (session): producer entry lands in JSONL and replay restores the level", () => {
  const manager = SessionManager.inMemory();
  assert.equal(manager.currentThinkingLevel(), "off", "fresh session defaults to off");
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }] });
  const entry = manager.appendThinkingLevelChange("high");
  assert.equal(entry.type, "thinking_level_change");
  assert.equal(manager.currentThinkingLevel(), "high");

  const jsonl = manager.toJsonl();
  assert.ok(jsonl.includes('"type":"thinking_level_change"'), "export JSONL contains the entry");
  assert.ok(jsonl.includes('"thinkingLevel":"high"'));

  const restored = SessionManager.fromJsonl(jsonl);
  assert.equal(restored.currentThinkingLevel(), "high", "replay restores the level from the entry stream");
});

test("Q5 acceptance ② (session): currentThinkingLevel is active-branch aware", () => {
  const manager = SessionManager.inMemory();
  const first = manager.appendMessage({ role: "user", content: [{ type: "text", text: "one" }] });
  const change = manager.appendThinkingLevelChange("low");
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "two" }] });
  assert.equal(manager.currentThinkingLevel(), "low");

  manager.navigateTree(first.id);
  assert.equal(manager.currentThinkingLevel(), "off", "reverting before the change restores the earlier level");
  manager.navigateTree(change.id);
  assert.equal(manager.currentThinkingLevel(), "low", "returning to the change re-applies it");
});
test("Q5 acceptance ② (UI restore): branchThinkingLevel follows a tree move, not the stale setting", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "one" }] });
  const high = manager.appendThinkingLevelChange("high");
  manager.appendThinkingLevelChange("low");
  assert.equal(branchThinkingLevel(manager, "low"), "low");

  manager.navigateTree(high.id);
  assert.equal(manager.currentThinkingLevel(), "high", "the manager restores the branch level");
  assert.equal(branchThinkingLevel(manager, "low"), "high", "the UI adopts the branch level after navigate");
  assert.equal(branchThinkingLevel(SessionManager.inMemory(), "max"), "max", "no branch entry keeps the saved preference");
});

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

const STREAM_BODY =
  sse({ id: "chatcmpl-q5", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }) +
  sse({ id: "chatcmpl-q5", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { content: "OK" } }] }) +
  sse({ id: "chatcmpl-q5", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }) +
  "data: [DONE]\n\n";

test("Q5 live path: panel select persists, appends the entry, and the proxy envelope carries the level", async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://127.0.0.1:8765/" });
  const win = dom.window as any;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of ["window", "document", "Node", "Event", "MouseEvent", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLButtonElement", "navigator", "localStorage"]) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === "window" ? win : win[key] });
  }
  saved.push(["IS_REACT_ACT_ENVIRONMENT", Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT")]);
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });

  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; envelope: any }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    requests.push({ url, envelope: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(STREAM_BODY, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof globalThis.fetch;

  const react = await import("react");
  const reactDomClient = await import("react-dom/client");
  const appModule = await import("../src/app/wave3-app.tsx");
  const settingsModule = await import("../src/providers/settings.ts");
  let stopTicker: (() => void) | undefined;
  try {
    win.localStorage.setItem(
      settingsModule.SETTINGS_KEY,
      JSON.stringify({ ...settingsModule.defaultSettings(), baseUrl: "https://gateway.example/v1", apiKey: KEY }),
    );
    const services = await appModule.createWave3Services({ opencodeSessionId: "11111111-2222-4333-8444-555555555555" });
    stopTicker = () => services.ticker.stop();
    const root = reactDomClient.createRoot(win.document.getElementById("root"));
    try {
      await react.act(async () => {
        root.render(react.createElement(appModule.Wave3App, { services }));
      });
      const select = win.document.querySelector('[data-testid="thinking-level-select"]') as HTMLSelectElement;
      assert.ok(select, "thinking-level select rendered in the model panel");
      const offered = Array.from(select.querySelectorAll("option")).map((option) => (option as HTMLOptionElement).value);
      assert.ok(offered.includes("high"), `reasoning default model offers high (offered: ${offered.join(",")})`);
      assert.equal(select.value, "off");

      const setter = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, "value")?.set;
      await react.act(async () => {
        setter?.call(select, "high");
        select.dispatchEvent(new win.Event("change", { bubbles: true }));
      });
      assert.equal(settingsModule.loadSettings().thinkingLevel, "high", "selection persisted to localStorage settings");
      assert.equal(services.manager.currentThinkingLevel(), "high", "selection appended a thinking_level_change entry");
      assert.ok(services.manager.toJsonl().includes('"thinking_level_change"'));

      const textarea = win.document.querySelector("textarea[aria-label='Message']");
      assert.ok(textarea, "composer textarea present");
      const textSetter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
      await react.act(async () => {
        textSetter?.call(textarea, "thinking check");
        textarea.dispatchEvent(new win.Event("input", { bubbles: true }));
      });
      const send = (Array.from(win.document.querySelectorAll("button")) as any[]).find((button) => (button.textContent ?? "").trim() === "发送");
      assert.ok(send, "Send button present");
      await react.act(async () => {
        send!.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
      });
      const deadline = Date.now() + 8000;
      while (requests.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(requests.length >= 1, "generation reached the mock /api/proxy fetch");
      assert.equal(requests[0].url, "/api/proxy");
      assert.equal(
        requests[0].envelope.body.reasoning_effort,
        "high",
        `proxy envelope body carries reasoning_effort=high for deepseek format: ${JSON.stringify(requests[0].envelope.body).slice(0, 400)}`,
      );
      assert.deepEqual(requests[0].envelope.body.thinking, { type: "enabled" });
    } finally {
      await react.act(async () => {
        root.unmount();
      });
    }
  } finally {
    stopTicker?.();
    globalThis.fetch = originalFetch;
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
