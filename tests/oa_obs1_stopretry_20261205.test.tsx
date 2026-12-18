/**
 * OBS-1 Stop/Retry (3432) — generation-face regression test.
 *
 * Drives the real Wave3App in jsdom with a mock `/api/proxy` fetch (no real
 * key, no local secret store — mock/env auxiliary track):
 *  - fail-first prompt: first generation ends in the error phase and exposes
 *    a Retry entry; clicking Retry re-sends the same prompt (second proxied
 *    request, identical user text, no duplicate user transcript entry) and
 *    clears the error phase on success.
 *  - slow prompt: while streaming, a Stop entry is exposed; clicking Stop
 *    interrupts the turn, lands in the stopped phase, and the already-streamed
 *    partial text is written to the transcript (visible in the session JSONL,
 *    i.e. what a refresh restores from).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { DEFAULT_PROVIDER, DEFAULT_MODEL_ID, defaultSettings, SETTINGS_KEY } from "../src/providers/settings.ts";
import { SessionManager } from "../src/session/manager.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const GATEWAY = "https://gateway.example/v1";
const KEY = "local-test-key-never-a-real-secret";

// React DOM caches `canUseDOM` at module evaluation, so jsdom must be installed
// BEFORE importing wave3-app (dynamic import below), as in composer_model_menu.
type ReactModule = typeof import("react");
type DomClientModule = typeof import("react-dom/client");
type AppModule = typeof import("../src/app/wave3-app.tsx");
let react: ReactModule;
let reactDomClient: DomClientModule;
let appModule: AppModule;

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function chunk(content: string): string {
  return sse({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "mock",
    choices: [{ index: 0, delta: { content } }],
  });
}

function sseSuccess(text: string): string {
  return (
    sse({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 0,
      model: "mock",
      choices: [{ index: 0, delta: { role: "assistant", content: "" } }],
    }) +
    chunk(text) +
    sse({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 0,
      model: "mock",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }) +
    "data: [DONE]\n\n"
  );
}

interface CapturedRequest {
  url: string;
  promptText: string;
}

function promptOf(envelope: any): string {
  const messages = envelope?.body?.messages;
  if (!Array.isArray(messages)) return "";
  const lastUser = [...messages].reverse().find((m) => m?.role === "user");
  const content = lastUser?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("");
  }
  return "";
}

function slowStream(signal?: AbortSignal | null): Response {
  const encoder = new TextEncoder();
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  let closed = false;
  const body = new ReadableStream({
    start(controller) {
      const send = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk(text)));
        } catch {
          closed = true;
        }
      };
      send("STOP_PARTIAL_1 ");
      timers.push(setTimeout(() => send("STOP_PARTIAL_2 "), 80));
      // Intentionally never finishes: the turn only ends via Stop/abort.
      const onAbort = () => {
        closed = true;
        for (const timer of timers) clearTimeout(timer);
        try {
          controller.close();
        } catch {
          // already closed/errored
        }
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    },
    cancel() {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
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

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10000): Promise<void> {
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

async function sendPrompt(win: any, text: string): Promise<void> {
  const textarea = win.document.querySelector("textarea[aria-label='Message']") as HTMLTextAreaElement;
  assert.ok(textarea, "composer textarea not found");
  const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
  await react.act(async () => {
    setter?.call(textarea, text);
    textarea.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  const send = (Array.from(win.document.querySelectorAll("button")) as HTMLButtonElement[]).find(
    (b) => (b.textContent ?? "").trim() === "发送",
  );
  assert.ok(send, "Send button not found");
  await click(win, send);
}

function generationState(win: any): string {
  return win.document.querySelector('[data-testid="generation-panel"]')?.getAttribute("data-state") ?? "";
}

function messageTexts(manager: { transcript(): any[] }): string[] {
  return manager
    .transcript()
    .map((m: any) => {
      const content = m?.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        return content
          .filter((b) => b?.type === "text")
          .map((b) => b.text ?? "")
          .join("");
      }
      return "";
    });
}

test("generation failure exposes Retry that re-sends the same prompt and clears the error phase; Stop persists partial text to the transcript", async () => {
  const dom = installDom();
  react = await import("react");
  reactDomClient = await import("react-dom/client");
  appModule = await import("../src/app/wave3-app.tsx");

  const originalFetch = globalThis.fetch;
  const originalSecretSource = process.env.OA_SECRET_SOURCE;
  process.env.OA_SECRET_SOURCE = "env";
  const requests: CapturedRequest[] = [];
  const failFirstAttempts = { count: 0 };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const envelope = JSON.parse(String(init?.body ?? "{}"));
    const promptText = promptOf(envelope);
    requests.push({ url, promptText });
    if (promptText.includes("OA_STOPRETRY_SLOW")) {
      return slowStream((init as any)?.signal as AbortSignal | undefined);
    }
    if (promptText.includes("OA_STOPRETRY_FAILFIRST")) {
      failFirstAttempts.count += 1;
      if (failFirstAttempts.count === 1) {
        return new Response(JSON.stringify({ error: { message: "mock upstream 500" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(sseSuccess("RETRY_OK_42"), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(sseSuccess("OK"), {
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
    const reactRoot = reactDomClient.createRoot(dom.win.document.getElementById("root"));
    try {
      await react.act(async () => {
        // OA-HIDE-DEBUG: 生成调试面板默认不渲染，本用例读它，显式开启。
        reactRoot.render(react.createElement(appModule.Wave3App, { services, devMode: true }));
      });

      // --- (1) generation failure -> Retry ---
      assert.equal(dom.win.document.querySelector('[data-testid="generation-retry"]'), null, "no Retry before any failure");
      assert.equal(dom.win.document.querySelector('[data-testid="generation-stop"]'), null, "no Stop while idle");
      await sendPrompt(dom.win, "OA_STOPRETRY_FAILFIRST probe");
      await waitFor(() => generationState(dom.win) === "error", "generation error phase after mock 500");

      const retryButton = dom.win.document.querySelector('[data-testid="generation-retry"]') as HTMLButtonElement;
      assert.ok(retryButton, "Retry entry must exist in the error phase");
      assert.match(retryButton.textContent ?? "", /重试/);
      assert.equal(dom.win.document.querySelector('[data-testid="generation-stop"]'), null, "no Stop in the error phase");

      await click(dom.win, retryButton);
      await waitFor(
        () => generationState(dom.win) === "done" && (dom.win.document.body.textContent ?? "").includes("RETRY_OK_42"),
        "retry success to clear the error phase",
      );
      assert.equal(dom.win.document.querySelector('[data-testid="generation-retry"]'), null, "Retry disappears after success");
      const failRequests = requests.filter((r) => r.promptText.includes("OA_STOPRETRY_FAILFIRST"));
      assert.ok(failRequests.length >= 2, `Retry must re-send the request (saw ${failRequests.length})`);
      assert.ok(
        failRequests.every((r) => r.promptText === "OA_STOPRETRY_FAILFIRST probe"),
        "every attempt must carry the identical prompt text",
      );
      const userTexts = messageTexts(services.manager).filter((t) => t === "OA_STOPRETRY_FAILFIRST probe");
      assert.equal(userTexts.length, 1, "Retry must not append a duplicate user transcript entry");

      // --- (2) streaming -> Stop persists partial text ---
      await sendPrompt(dom.win, "OA_STOPRETRY_SLOW probe");
      await waitFor(
        () =>
          generationState(dom.win) === "streaming" &&
          (dom.win.document.querySelector('[data-testid="generation-stream"]')?.textContent ?? "").includes("STOP_PARTIAL_1"),
        "slow stream to reach its first partial chunk",
      );
      const stopButton = dom.win.document.querySelector('[data-testid="generation-stop"]') as HTMLButtonElement;
      assert.ok(stopButton, "Stop entry must exist while streaming");
      assert.match(stopButton.textContent ?? "", /停止生成/);
      assert.equal(dom.win.document.querySelector('[data-testid="generation-retry"]'), null, "no Retry while streaming");

      await click(dom.win, stopButton);
      await waitFor(() => generationState(dom.win) === "stopped", "generation stopped phase after Stop");
      assert.equal(dom.win.document.querySelector('[data-testid="generation-stop"]'), null, "Stop disappears after stop");

      const texts = messageTexts(services.manager);
      assert.ok(
        texts.some((t) => t.includes("STOP_PARTIAL_1")),
        `partial text must be in the transcript (saw: ${JSON.stringify(texts)})`,
      );
      // Refresh readback: the persisted session JSONL (what reload restores)
      // must carry the partial text and re-parse through the real SessionManager.
      const jsonl = services.manager.toJsonl();
      assert.ok(jsonl.includes("STOP_PARTIAL_1"), "session JSONL must contain the stopped partial text");
      const restored = SessionManager.fromJsonl(jsonl, services.systemPrompt);
      const restoredTexts = restored
        .transcript()
        .map((m: any) =>
          Array.isArray(m?.content)
            ? m.content.filter((b: any) => b?.type === "text").map((b: any) => b.text ?? "").join("")
            : "",
        );
      assert.ok(restoredTexts.some((t) => t.includes("STOP_PARTIAL_1")), "restored transcript must contain the partial text");
    } finally {
      await react.act(async () => {
        reactRoot.unmount();
      });
    }
  } finally {
    stopTicker?.();
    globalThis.fetch = originalFetch;
    if (originalSecretSource === undefined) delete process.env.OA_SECRET_SOURCE;
    else process.env.OA_SECRET_SOURCE = originalSecretSource;
    dom.cleanup();
  }
  // Defaults sanity (settings used above resolve to a real registry model).
  assert.ok(DEFAULT_PROVIDER && DEFAULT_MODEL_ID);
});
