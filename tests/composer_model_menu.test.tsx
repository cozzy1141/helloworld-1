/**
 * Composer model menu → real generation wiring.
 *
 * Regression for the fake menu: clicking a chip used to only set a local UI
 * label while `runGenerationTurn()` kept using `settings.modelId`. This test
 * drives the real Wave3App in jsdom, clicks the menu, sends a prompt and
 * captures the /api/proxy envelope produced by the real gateway stream.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import {
  applyComposerModelPreset,
  COMPOSER_MODEL_PRESETS,
  composerModelLabel,
  findComposerModelPreset,
} from "../src/providers/composerModels.ts";
import { OPENCODE_SESSION_HEADER } from "../src/providers/gateway-stream.ts";
import { createProviderRegistry } from "../src/providers/registry.ts";
import {
  DEFAULT_MODEL_ID,
  DEFAULT_PROVIDER,
  defaultSettings,
  loadSettings,
  SETTINGS_KEY,
  type AppSettings,
} from "../src/providers/settings.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const GATEWAY = "https://gateway.example/v1";
const KEY = "local-test-key-never-a-real-secret";

// React DOM caches `canUseDOM` at module evaluation, so jsdom must be installed
// BEFORE these imports. wave3-app imports react-dom/client, hence the dynamic
// loading in the interaction test below.
type ReactModule = typeof import("react");
type DomClientModule = typeof import("react-dom/client");
type AppModule = typeof import("../src/app/wave3-app.tsx");
let react: ReactModule;
let reactDomClient: DomClientModule;
let appModule: AppModule;

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** Minimal OpenAI-compatible streaming reply; no network and no real key. */
const STREAM_BODY =
  sse({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "mock",
    choices: [{ index: 0, delta: { role: "assistant", content: "" } }],
  }) +
  sse({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "mock",
    choices: [{ index: 0, delta: { content: "OK" } }],
  }) +
  sse({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "mock",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  }) +
  "data: [DONE]\n\n";

interface CapturedRequest {
  url: string;
  envelope: { url: string; headers: Record<string, string>; body: Record<string, any> };
}

function installDom(): { win: any; cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of [
    "window",
    "document",
    "Node",
    "Event",
    "MouseEvent",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLButtonElement",
    "navigator",
    "localStorage",
  ]) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, {
      value: key === "window" ? win : win[key],
      configurable: true,
      writable: true,
    });
  }
  saved.push(["IS_REACT_ACT_ENVIRONMENT", Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT")]);
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });
  return {
    win,
    cleanup: () => {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function click(win: any, element: Element): Promise<void> {
  return react.act(async () => {
    element.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
  });
}

/**
 * The v2 composer has ONE model picker (the catalog list, keyed by
 * `provider/modelId`) instead of preset chips, so select by model id.
 */
async function chooseMenuModel(win: any, modelKey: string): Promise<void> {
  await click(win, win.document.querySelector('[data-testid="model-selector"]') as Element);
  assert.ok(win.document.querySelector('[data-testid="model-menu"]'), "model menu did not open");
  const selector = `[data-testid="model-menu"] [data-model-id="${modelKey}"]`;
  let row = win.document.querySelector(selector);
  if (!row) {
    // Provider sections are collapsed by default; expand the matching one.
    const provider = modelKey.split("/")[0];
    const head = win.document.querySelector(`[data-testid="model-section-${provider}"]`);
    assert.ok(head, `model section ${provider} not found in the picker`);
    await click(win, head as Element);
    row = win.document.querySelector(selector);
  }
  assert.ok(row, `model row ${modelKey} not found in the picker`);
  await click(win, row as Element);
  assert.equal(win.document.querySelector('[data-testid="model-menu"]'), null, "menu did not close after selection");
}

async function sendPrompt(win: any, text: string): Promise<void> {
  const textarea = win.document.querySelector("textarea[aria-label='Message']") as HTMLTextAreaElement;
  assert.ok(textarea, "composer textarea not found");
  const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
  await react.act(async () => {
    setter?.call(textarea, text);
    textarea.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  // Exact match: the empty state's example chip is itself a button, so a
  // substring match would grab it instead of the composer's submit.
  const submit = (Array.from(win.document.querySelectorAll("button")) as HTMLButtonElement[]).find(
    (button) => (button.textContent ?? "").trim() === "发送",
  );
  assert.ok(submit, "composer submit button not found");
  await click(win, submit);
}

test("Composer presets resolve to real registry models and only overwrite provider/model", () => {
  const registry = createProviderRegistry();
  for (const preset of COMPOSER_MODEL_PRESETS) {
    assert.ok(registry.getModel(preset.provider, preset.modelId), `${preset.label} must be a real model`);
    assert.ok(preset.hint, `${preset.label} keeps its existing menu hint`);
  }
  const settings: AppSettings = {
    provider: "other",
    modelId: "other-model",
    baseUrl: "https://custom.example/v1",
    thinkingLevel: "low",
    apiKey: "keep-me",
  };
  const switched = applyComposerModelPreset(settings, "Hy4 flash");
  assert.deepEqual(switched, {
    provider: "openrouter",
    modelId: "tencent/hy4-flash",
    baseUrl: "https://custom.example/v1",
    thinkingLevel: "low",
    apiKey: "keep-me",
  });
  assert.equal(applyComposerModelPreset(settings, "Unknown"), undefined);
  assert.equal(composerModelLabel(switched!), "Hy4 flash");
  assert.equal(composerModelLabel({ provider: DEFAULT_PROVIDER, modelId: DEFAULT_MODEL_ID }), "Auto");
  assert.equal(findComposerModelPreset("Max")?.modelId, "deepseek-v4-pro");
});

test("switching the Composer menu changes the upstream model field and keeps x-opencode-session; Auto restores default", async () => {
  const dom = installDom();
  react = await import("react");
  reactDomClient = await import("react-dom/client");
  appModule = await import("../src/app/wave3-app.tsx");

  const originalFetch = globalThis.fetch;
  // The key comes straight from the settings panel, which persists it in the
  // browser's site storage; no env switch participates in this path.
  const requests: CapturedRequest[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const envelope = JSON.parse(String(init?.body ?? "{}"));
    requests.push({ url, envelope });
    return new Response(STREAM_BODY, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof globalThis.fetch;

  let stopTicker: (() => void) | undefined;
  try {
    dom.win.localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ ...defaultSettings(), baseUrl: GATEWAY, apiKey: KEY }),
    );
    const services = await appModule.createWave3Services({ opencodeSessionId: SESSION_ID });
    stopTicker = () => services.ticker.stop();
    assert.equal(services.opencodeSessionId, SESSION_ID);
    // The same id is persisted in the session JSONL header (wave3-app.tsx:131).
    assert.equal(services.manager.header?.opencodeSessionId, SESSION_ID);
    const reactRoot = reactDomClient.createRoot(dom.win.document.getElementById("root"));
    try {
      await react.act(async () => {
        reactRoot.render(react.createElement(appModule.Wave3App, { services }));
      });

      const selector = dom.win.document.querySelector('[data-testid="model-selector"]');
      assert.match(selector?.textContent ?? "", /Auto/);
      await chooseMenuModel(dom.win, "deepseek/deepseek-v4-pro");
      assert.match(dom.win.document.querySelector('[data-testid="model-selector"]')?.textContent ?? "", /Max/);
      // The picker itself reflects the upstream model the next turn will use.
      await click(dom.win, dom.win.document.querySelector('[data-testid="model-selector"]') as Element);
      assert.equal(
        dom.win.document.querySelector('[data-testid="model-menu"] [data-model-id="deepseek/deepseek-v4-pro"]')?.getAttribute("data-active"),
        "true",
        "active model row is marked in the picker",
      );
      await click(dom.win, dom.win.document.querySelector('[data-testid="model-selector"]') as Element);
      assert.deepEqual(loadSettings(), {
        provider: "deepseek",
        modelId: "deepseek-v4-pro",
        baseUrl: GATEWAY,
        thinkingLevel: "off",
        apiKey: KEY,
      });

      await sendPrompt(dom.win, "which model are you");
      await waitFor(() => requests.length >= 1, "first proxied generation request");
      const first = requests[0];
      assert.equal(first.url, "/api/proxy");
      assert.equal(first.envelope.url, `${GATEWAY}/chat/completions`);
      assert.equal(first.envelope.body.model, "deepseek-v4-pro");
      assert.equal(first.envelope.headers[OPENCODE_SESSION_HEADER], services.opencodeSessionId);
      assert.equal(first.envelope.headers[OPENCODE_SESSION_HEADER], SESSION_ID);
      await waitFor(() => (dom.win.document.body.textContent ?? "").includes("OK"), "first turn to finish");

      await chooseMenuModel(dom.win, `${DEFAULT_PROVIDER}/${DEFAULT_MODEL_ID}`);
      assert.equal(loadSettings().modelId, DEFAULT_MODEL_ID);
      assert.equal(loadSettings().provider, DEFAULT_PROVIDER);
      assert.equal(loadSettings().apiKey, KEY);
      assert.equal(loadSettings().baseUrl, GATEWAY);
      await sendPrompt(dom.win, "and now");
      await waitFor(() => requests.length >= 2, "second proxied generation request");
      const second = requests[requests.length - 1];
      assert.equal(second.url, "/api/proxy");
      assert.equal(second.envelope.body.model, DEFAULT_MODEL_ID);
      assert.equal(second.envelope.headers[OPENCODE_SESSION_HEADER], SESSION_ID);
      assert.ok(
        requests.every((request) => request.envelope.headers[OPENCODE_SESSION_HEADER] === SESSION_ID),
        "x-opencode-session must be stable across model switches",
      );
    } finally {
      await react.act(async () => {
        reactRoot.unmount();
      });
    }
  } finally {
    stopTicker?.();
    globalThis.fetch = originalFetch;
    dom.cleanup();
  }
});
