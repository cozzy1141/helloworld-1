/**
 * OA-ERROR-TOAST-V2 (2026-12-14) — regression guard for the compact error toast.
 *
 * The live failure was a full-width/column error surface with raw resolver
 * text and no way out. These checks pin the replacement contract:
 *   - the visible prompt is one compact, dismissible toast with Chinese copy;
 *   - its action routes to the settings panel;
 *   - dismissing it does not change the send/retry mechanics;
 *   - raw English never reaches the visible toast or transcript.
 *
 * The provider key now lives in browser site storage, so no secret-store stub
 * is involved: the fetch mock is the only external surface.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { DEFAULT_PROVIDER, DEFAULT_MODEL_ID, SETTINGS_KEY } from "../src/providers/settings.ts";
import { actionLabel, toUserFacingError } from "../src/app/error-toast-copy.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const GATEWAY = "https://gateway.example/v1";
const KEY = "local-test-key-never-a-real-secret";

type ReactModule = typeof import("react");
type DomClientModule = typeof import("react-dom/client");
type AppModule = typeof import("../src/app/wave3-app.tsx");
let react: ReactModule;
let reactDomClient: DomClientModule;
let appModule: AppModule;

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

// ---- copy unit checks (no DOM) -------------------------------------------------

test("copy: credential codes become one Chinese sentence plus a settings route", () => {
  const storageFailure = toUserFacingError("key lookup failed: STORAGE_FAILURE");
  assert.equal(storageFailure.code, "STORAGE_FAILURE");
  assert.equal(storageFailure.message, "浏览器存储不可用，密钥读写失败。");
  assert.equal(storageFailure.action, "settings");
  assert.equal(actionLabel(storageFailure.action), "去配置");

  const missing = toUserFacingError("未配置 API key，请先在设置里填写。");
  assert.equal(missing.code, "MISSING_API_KEY");
  assert.equal(missing.message, "还没有配置 API key，请先填写密钥。");
  assert.equal(missing.action, "settings");

  for (const code of ["UNKNOWN_KEY", "DECRYPT_FAILED", "STALE_ENVELOPE", "INVALID_ENVELOPE", "INVALID_CONFIG"]) {
    const copy = toUserFacingError(`credential lookup failed: ${code}`);
    assert.equal(copy.code, code);
    assert.ok(copy.message.length > 0, `${code} needs copy`);
    assert.equal(copy.message.includes(code), false, `${code} code leaked into copy`);
    assert.equal(/credential lookup failed/i.test(copy.message), false, `${code} raw English leaked`);
  }

  const generic = toUserFacingError("mock upstream 500");
  assert.equal(generic.code, null);
  assert.equal(generic.message, "生成失败，请重试。");
  assert.equal(generic.action, "retry");
  assert.equal(actionLabel(generic.action), "重试");
});

test("provider failure keeps raw English out of the transcript and the toast Retry re-sends", async () => {
  const dom = installDom();
  react = await import("react");
  reactDomClient = await import("react-dom/client");
  appModule = await import("../src/app/wave3-app.tsx");

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response("upstream exploded: mock provider 500", {
      status: 500,
      headers: { "content-type": "text/plain" },
    });
  }) as typeof globalThis.fetch;

  let stopTicker: (() => void) | undefined;
  const win = dom.win;
  try {
    win.localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ provider: DEFAULT_PROVIDER, modelId: DEFAULT_MODEL_ID, baseUrl: GATEWAY, apiKey: KEY }),
    );
    const services = await appModule.createWave3Services({ opencodeSessionId: SESSION_ID });
    stopTicker = () => services.ticker.stop();
    const root = reactDomClient.createRoot(win.document.getElementById("root"));
    try {
      await react.act(async () => {
        // OA-HIDE-DEBUG（beta）: 生成调试面板默认不渲染，本用例读它的
        // data-state，显式开启 devMode（与 oa_obs1 / oa_gapq4 同一约定）。
        root.render(react.createElement(appModule.Wave3App, { services, devMode: true }));
      });

      await sendPrompt(win, "OA_ERROR_TOAST_V2 provider probe");
      await waitFor(() => Boolean(win.document.querySelector('[data-testid="error-toast"]')), "provider error toast");
      await waitFor(() => generationState(win) === "error", "provider error phase");
      const toastText = win.document.querySelector('[data-testid="error-toast-text"]')?.textContent ?? "";
      assert.equal(toastText, "生成失败，请重试。");
      const transcript = win.document.querySelector('[data-testid="message-list"]')?.textContent ?? "";
      assert.equal(/upstream exploded|mock provider|HTTP 500/i.test(transcript), false, "raw provider English reached the transcript");
      assert.equal(fetchCalls, 1);

      const action = win.document.querySelector('[data-testid="error-toast-action"]') as HTMLButtonElement;
      assert.equal((action.textContent ?? "").trim(), "重试");
      await click(win, action);
      await waitFor(() => fetchCalls === 2, "retry request");
      await waitFor(() => Boolean(win.document.querySelector('[data-testid="error-toast"]')), "retry error toast");
      assert.equal((win.document.querySelector('[data-testid="error-toast-text"]')?.textContent ?? ""), "生成失败，请重试。");
    } finally {
      await react.act(async () => root.unmount());
    }
  } finally {
    globalThis.fetch = originalFetch;
    stopTicker?.();
    dom.cleanup();
  }
});
