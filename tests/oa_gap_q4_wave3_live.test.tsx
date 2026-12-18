/**
 * OA-GAP-Q4 live-path test (3627 reaudit §Q4) — drives the real Wave3App in
 * jsdom with a mock `/api/proxy` fetch (no real key, no local secret store):
 *  - Phase A (entry compaction): a seeded long transcript crosses the
 *    (host-overridden small) threshold on the next user prompt → a summary
 *    request goes through the same gateway streamFn, a real `compaction`
 *    entry lands in SessionManager/JSONL, and the main generation request
 *    carries summary+kept tail instead of the raw tool log.
 *  - Phase B (steering): while a slow generation streams, Composer is in
 *    its running mode (Steer button + queue chips — `isRunning` is the real
 *    generation flag now); a steered message is queued (no "未排队" dead-end
 *    note in the transcript), then delivered to the model on the next turn
 *    inside the same run and produces a visible answer.
 * SR Stop/Retry regression is covered by oa_obs1_stopretry_20261205.test.tsx
 * (same runner).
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
const SUMMARY_FACT = "FACT_ONLY_IN_SUMMARY=blue-orchid-live";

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

interface CapturedRequest {
  bodyText: string;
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

async function typeIntoComposer(win: any, text: string): Promise<void> {
  const textarea = win.document.querySelector("textarea[aria-label='Message']") as HTMLTextAreaElement;
  assert.ok(textarea, "composer textarea not found");
  const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
  await react.act(async () => {
    setter?.call(textarea, text);
    textarea.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
}

async function sendPrompt(win: any, text: string): Promise<void> {
  await typeIntoComposer(win, text);
  const send = findButton(win, "发送");
  assert.ok(send, "Send button not found while idle");
  await click(win, send);
}

function generationState(win: any): string {
  return win.document.querySelector('[data-testid="generation-panel"]')?.getAttribute("data-state") ?? "";
}

test("Q4 live: pre-turn entry compaction persists + steering queues and delivers mid-run", async () => {
  const dom = installDom();
  react = await import("react");
  reactDomClient = await import("react-dom/client");
  appModule = await import("../src/app/wave3-app.tsx");

  const originalFetch = globalThis.fetch;
  const originalSecretSource = process.env.OA_SECRET_SOURCE;
  process.env.OA_SECRET_SOURCE = "env";
  const requests: CapturedRequest[] = [];

  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const bodyText = String(init?.body ?? "{}");
    requests.push({ bodyText });
    // Summary generation rides the same gateway streamFn: its system prompt
    // is the summarization-assistant instruct. Answer with the fact summary.
    if (bodyText.includes("context summarization assistant")) {
      return new Response(sseSuccess(`## Goal\n${SUMMARY_FACT}`), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    // Steered follow-up turn: prior context carries both the slow prompt and
    // the steering fact — check this before the slow branch.
    if (bodyText.includes("OA_Q4_STEER_FACT_42")) {
      return new Response(sseSuccess("STEERED_OK_42"), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (bodyText.includes("OA_Q4_SLOW")) {
      const encoder = new TextEncoder();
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
          send("SLOW_PART_1 ");
          void slowGate.then(() => {
            if (closed) return;
            send("SLOW_DONE ");
            try {
              controller.enqueue(encoder.encode(finishChunk()));
              controller.close();
            } catch {
              closed = true;
            }
          });
          const signal = (init as any)?.signal as AbortSignal | undefined;
          signal?.addEventListener(
            "abort",
            () => {
              closed = true;
              try {
                controller.close();
              } catch {
                closed = true;
              }
            },
            { once: true },
          );
        },
        cancel() {
          closed = true;
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (bodyText.includes("What is the fact")) {
      // NB: the envelope is a JSON string, so the summary prefix's trailing
      // newline is escaped — match on the prefix text without it.
      const text = bodyText.includes("此前对话的压缩摘要") ? "ANSWER_FROM_SUMMARY" : "ANSWER_RAW";
      return new Response(sseSuccess(text), {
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
    const services = await appModule.createWave3Services({
      opencodeSessionId: SESSION_ID,
      compactionSettings: SMALL_SETTINGS,
      compactionContextWindow: 500,
    });
    stopTicker = () => services.ticker.stop();

    // Seed a long transcript (raw tool log >> threshold) before first render.
    services.manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: SUMMARY_FACT }],
      timestamp: new Date().toISOString(),
    } as never);
    services.manager.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "q4-c1", name: "read", arguments: {} }],
      timestamp: new Date().toISOString(),
    } as never);
    services.manager.appendMessage({
      role: "toolResult",
      toolCallId: "q4-c1",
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

      // --- Phase A: entry compaction before the new user prompt ---
      await sendPrompt(dom.win, "What is the fact from earlier?");
      await waitFor(
        () => generationState(dom.win) === "done" && (dom.win.document.body.textContent ?? "").includes("ANSWER_FROM_SUMMARY"),
        "phase A done answered from summary",
      );

      const compactionEntries = services.manager.entries.filter((e) => e.type === "compaction");
      assert.equal(compactionEntries.length, 1, "exactly one compaction entry must land in SessionManager");
      assert.match((compactionEntries[0] as { summary: string }).summary, /blue-orchid-live/);
      assert.ok(services.manager.toJsonl().includes('"type":"compaction"'), "compaction entry must persist in JSONL");

      const summaryIdx = requests.findIndex((r) => r.bodyText.includes("context summarization assistant"));
      const mainIdx = requests.findIndex((r) => r.bodyText.includes("What is the fact") && !r.bodyText.includes("context summarization assistant"));
      assert.ok(summaryIdx >= 0, "a gateway summary request must have fired");
      assert.ok(mainIdx > summaryIdx, "summary must precede the main generation request");
      assert.ok(
        !requests[mainIdx].bodyText.includes("log ".repeat(20)),
        "main request must carry summary+kept tail, not the raw tool log",
      );
      assert.match(services.terminal.text(), /上下文已压缩（compaction/, "terminal must surface the compaction checkpoint");

      // --- Phase B: steering while streaming ---
      await sendPrompt(dom.win, "OA_Q4_SLOW probe");
      await waitFor(
        () =>
          generationState(dom.win) === "streaming" &&
          (dom.win.document.querySelector('[data-testid="generation-stream"]')?.textContent ?? "").includes("SLOW_PART_1"),
        "slow stream first chunk",
      );

      // The running composer's primary action is "追加" (steer) by default.
      const steerButton = findButton(dom.win, "追加");
      assert.ok(steerButton, "Composer must expose the steer action while running (isRunning wired to real generation state)");

      await typeIntoComposer(dom.win, "OA_Q4_STEER_FACT_42");
      await click(dom.win, steerButton);
      await waitFor(
        () => (dom.win.document.querySelector('[data-testid="composer-queue"]')?.textContent ?? "").includes("OA_Q4_STEER_FACT_42"),
        "steering chip queued in Composer",
      );
      assert.ok(!services.manager.toJsonl().includes("未排队"), "no 'recorded but not queued' dead-end note may be written");

      releaseSlow();
      await waitFor(
        () => generationState(dom.win) === "done" && (dom.win.document.body.textContent ?? "").includes("STEERED_OK_42"),
        "steered delivery completes the run",
      );

      const slowIdx = requests.findIndex((r) => r.bodyText.includes("OA_Q4_SLOW") && !r.bodyText.includes("context summarization assistant"));
      const steerIdx = requests.findIndex((r) => r.bodyText.includes("OA_Q4_STEER_FACT_42"));
      assert.ok(slowIdx >= 0 && steerIdx > slowIdx, "steering must reach the model in a later request of the same run");
      await waitFor(
        () => !(dom.win.document.querySelector('[data-testid="composer-queue"]')?.textContent ?? "").includes("OA_Q4_STEER_FACT_42"),
        "steering chip drained after delivery",
      );
      assert.ok(!services.manager.toJsonl().includes("未排队"), "transcript must stay free of the old dead-end note");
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
