/**
 * OA-GAP-Q4 F4 overflow shell face (defect from OA-GAPQ4-PARTIAL @f604c95,
 * step-6 verify §F4) — drives the real Wave3App in jsdom with a mock
 * `/api/proxy` fetch (no real key):
 *  - overflow-once: first main attempt returns a context-overflow 400, the
 *    turn layer's single compact-and-retry (masking the seeded tool log)
 *    succeeds on the second main attempt. The SHELL must settle `done`
 *    with the recovered answer as the last transcript assistant entry —
 *    pre-fix it settled `error` (phase=status of first 400, failure lines
 *    in transcript, recovered text only in the generation-stream panel)
 *    because `handleEvent` set `providerError` on the first error
 *    message_end (and appended a failure entry) and nothing ever cleared
 *    it, so the post-run `if (providerError) throw` fired unconditionally.
 *  - overflow-twice: both attempts overflow → exactly two main calls, the
 *    shell settles `error` with one structured failure entry and Retry.
 *
 * Setup note: the host compaction window is large (100000) so neither the
 * entry-level nor the pre-turn checkpoint fires on the seeded log; only
 * the overflow-recovery checkpoint acts (it bypasses the threshold and
 * masks the tool result), which mirrors the turn-level overflow cases in
 * oa_gap_q4_compaction_steering.test.ts through the real shell.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { SETTINGS_KEY, defaultSettings } from "../src/providers/settings.ts";
import type { CompactionSettings } from "../src/compaction/settings.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const GATEWAY = "https://gateway.example/v1";
const KEY = "local-test-key-never-a-real-secret";

const SMALL_SETTINGS: CompactionSettings = {
  enabled: true,
  reserveTokens: 100,
  keepRecentTokens: 80,
  mask: { enabled: true, keepRecentToolResults: 0, minBytes: 16, previewChars: 40 },
  summarize: { enabled: true },
};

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

function finishChunk(): string {
  return (
    sse({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 0,
      model: "mock",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }) + "data: [DONE]\n\n"
  );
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
    finishChunk()
  );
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

function overflowResponse(): Response {
  return new Response(
    JSON.stringify({ error: { message: "400: maximum context length exceeded (mock gateway)" } }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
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

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 15000): Promise<void> {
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

function findButton(win: any, text: string): HTMLButtonElement | undefined {
  return (Array.from(win.document.querySelectorAll("button")) as HTMLButtonElement[]).find(
    (b) => (b.textContent ?? "").trim() === text,
  );
}

async function sendPrompt(win: any, text: string): Promise<void> {
  const textarea = win.document.querySelector("textarea[aria-label='Message']") as HTMLTextAreaElement;
  assert.ok(textarea, "composer textarea not found");
  const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
  await react.act(async () => {
    setter?.call(textarea, text);
    textarea.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  const send = findButton(win, "发送");
  assert.ok(send, "Send button not found while idle");
  await click(win, send);
}

function generationState(win: any): string {
  return win.document.querySelector('[data-testid="generation-panel"]')?.getAttribute("data-state") ?? "";
}

function transcriptTexts(manager: { transcript(): any[] }): string[] {
  return manager.transcript().map((m: any) => {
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

test("F4 shell: overflow-once compact-and-retry settles done with recovered transcript entry; overflow-twice terminates structured", async () => {
  const dom = installDom();
  react = await import("react");
  reactDomClient = await import("react-dom/client");
  appModule = await import("../src/app/wave3-app.tsx");

  const originalFetch = globalThis.fetch;
  const originalSecretSource = process.env.OA_SECRET_SOURCE;
  process.env.OA_SECRET_SOURCE = "env";

  let overflowOnceMainCalls = 0;
  let overflowTwiceMainCalls = 0;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const bodyText = String(init?.body ?? "{}");
    // Classify main attempts by the last user message (the current prompt):
    // the raw body also carries the full history, so a marker mentioned by
    // an earlier prompt would otherwise misclassify later attempts.
    let promptText = "";
    try {
      promptText = promptOf(JSON.parse(bodyText));
    } catch {
      promptText = "";
    }
    // Summary generation rides the same gateway streamFn (guard first: a
    // summarization request renders the conversation, marker included).
    if (bodyText.includes("context summarization assistant")) {
      return new Response(sseSuccess("## Goal\nmock summary"), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (promptText.includes("OA_Q4_F4_OVERFLOW_ONCE")) {
      overflowOnceMainCalls += 1;
      if (overflowOnceMainCalls === 1) return overflowResponse();
      return new Response(sseSuccess("OVERFLOW_RECOVERED_OK"), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (promptText.includes("OA_Q4_F4_OVERFLOW_TWICE")) {
      overflowTwiceMainCalls += 1;
      return overflowResponse();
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
    const services = await appModule.createWave3Services({
      opencodeSessionId: SESSION_ID,
      compactionSettings: SMALL_SETTINGS,
      compactionContextWindow: 100000,
    });
    stopTicker = () => services.ticker.stop();

    // Seed a long tool log the overflow-recovery checkpoint can mask.
    services.manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "seed prompt" }],
      timestamp: new Date().toISOString(),
    } as never);
    services.manager.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "f4-c1", name: "read", arguments: {} }],
      timestamp: new Date().toISOString(),
    } as never);
    services.manager.appendMessage({
      role: "toolResult",
      toolCallId: "f4-c1",
      toolName: "read",
      content: [{ type: "text", text: "log ".repeat(2000) }],
      timestamp: new Date().toISOString(),
    } as never);
    services.manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "done reading" }],
      timestamp: new Date().toISOString(),
    } as never);

    const reactRoot = reactDomClient.createRoot(dom.win.document.getElementById("root"));
    try {
      await react.act(async () => {
        // OA-HIDE-DEBUG: 生成调试面板默认不渲染，本用例读它，显式开启。
        reactRoot.render(react.createElement(appModule.Wave3App, { services, devMode: true }));
      });

      // --- overflow-once: recovery succeeds, shell must settle done ---
      await sendPrompt(dom.win, "OA_Q4_F4_OVERFLOW_ONCE probe");
      await waitFor(
        () => ["done", "error", "stopped"].includes(generationState(dom.win)),
        "overflow-once run settles",
      );
      assert.equal(
        generationState(dom.win),
        "done",
        `overflow-once recovery must settle done (state=${generationState(dom.win)}, calls=${overflowOnceMainCalls}, status=${dom.win.document.querySelector('[data-testid="generation-actions-status"]')?.textContent ?? ""}, transcript=${JSON.stringify(transcriptTexts(services.manager).slice(-4))})`,
      );
      assert.equal(overflowOnceMainCalls, 2, "overflow-once: exactly one compact-and-retry main call");
      assert.ok((dom.win.document.body.textContent ?? "").includes("OVERFLOW_RECOVERED_OK"), "recovered answer visible");
      const textsAfterRecovery = transcriptTexts(services.manager);
      assert.equal(
        textsAfterRecovery[textsAfterRecovery.length - 1],
        "OVERFLOW_RECOVERED_OK",
        "recovered answer must land as the last transcript assistant entry",
      );
      assert.ok(
        !textsAfterRecovery.some((t) => t.includes("模型请求失败") || t.includes("生成失败")),
        `a recovered overflow must not leave failure transcript entries (saw ${JSON.stringify(textsAfterRecovery.filter((t) => t.includes("失败")))})`,
      );
      assert.ok(!services.manager.toJsonl().includes("生成失败"), "persisted JSONL must carry no failure line for a recovered overflow");
      assert.ok(services.manager.toJsonl().includes("OVERFLOW_RECOVERED_OK"), "persisted JSONL must carry the recovered answer");
      assert.match(services.terminal.text(), /overflow-recovery/, "terminal must surface the overflow-recovery compaction");
      assert.equal(
        dom.win.document.querySelector('[data-testid="generation-retry"]'),
        null,
        "no Retry after a recovered overflow",
      );

      // --- overflow-twice: exactly two main calls, structured error ---
      await sendPrompt(dom.win, "OA_Q4_F4_OVERFLOW_TWICE probe");
      // The panel still reads `done` from the previous run until this run
      // starts, so settle on (main calls made + terminal state), not state alone.
      await waitFor(
        () => overflowTwiceMainCalls >= 2 && ["done", "error", "stopped"].includes(generationState(dom.win)),
        "overflow-twice run settles",
      );
      assert.equal(
        generationState(dom.win),
        "error",
        `second overflow must terminate in error (state=${generationState(dom.win)}, calls=${overflowTwiceMainCalls})`,
      );
      assert.equal(overflowTwiceMainCalls, 2, "overflow-twice: exactly two main calls total, never a third");
      assert.match(
        dom.win.document.querySelector('[data-testid="generation-actions-status"]')?.textContent ?? "",
        /maximum context/,
        "terminal overflow surfaces as structured provider error status",
      );
      assert.ok(dom.win.document.querySelector('[data-testid="generation-retry"]'), "Retry must be offered after terminal overflow");
      // OA-ERROR-TOAST-V2: the visible transcript is localized; the raw
      // provider text stays on generation.status for machines/tests.
      const overflowFailureEntries = transcriptTexts(services.manager).filter((t) => t.includes("对话超出模型上下文上限"));
      assert.equal(
        overflowFailureEntries.length,
        1,
        `terminal overflow must leave exactly one localized failure transcript entry (saw ${JSON.stringify(overflowFailureEntries)})`,
      );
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
});
