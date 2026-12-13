/**
 * OA-ERROR-TOAST-V2 (2026-12-14) — regression guard for the compact error toast.
 *
 * The live failure was a full-width/column error surface with the raw resolver
 * text (`credential resolution failed: VAULT_LOCKED`) and no way out. These
 * checks pin the replacement contract:
 *   - the visible prompt is one compact, dismissible toast with Chinese copy;
 *   - its action routes to the vault panel (unlock entry);
 *   - dismissing it does not change the send/retry mechanics;
 *   - raw English never reaches the visible toast or transcript.
 *
 * No real vault, passphrase or network request is involved: the resolver is a
 * stub and the fetch mock fails the test if it is ever called.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { CredentialResolutionError } from "../src/execution/host-credentials.ts";
import { DEFAULT_PROVIDER, DEFAULT_MODEL_ID, defaultSettings, SETTINGS_KEY } from "../src/providers/settings.ts";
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

test("copy: credential codes become one Chinese sentence plus an unlock route", () => {
  const locked = toUserFacingError("credential resolution failed: VAULT_LOCKED");
  assert.equal(locked.code, "VAULT_LOCKED");
  assert.equal(locked.message, "金库未解锁，消息没有发出去。");
  assert.equal(locked.action, "unlock-vault");
  assert.equal(actionLabel(locked.action), "解锁金库");
  assert.equal(/credential resolution failed|VAULT_LOCKED/i.test(locked.message), false, "raw English/code leaked");

  for (const code of ["UNKNOWN_KEY", "DECRYPT_FAILED", "STORAGE_FAILURE", "INVALID_ENVELOPE"]) {
    const copy = toUserFacingError(`credential resolution failed: ${code}`);
    assert.equal(copy.code, code);
    assert.ok(copy.message.length > 0, `${code} needs copy`);
    assert.equal(copy.message.includes(code), false, `${code} code leaked into copy`);
    assert.equal(/credential resolution failed/i.test(copy.message), false, `${code} raw English leaked`);
  }

  const generic = toUserFacingError("mock upstream 500");
  assert.equal(generic.code, null);
  assert.equal(generic.message, "生成失败，请重试。");
  assert.equal(generic.action, "retry");
  assert.equal(actionLabel(generic.action), "重试");
});

// ---- DOM checks ----------------------------------------------------------------

/**
 * SUPERSEDED ON beta (merge OA-MERGE2-20261214, 不强行解决): beta 已合入的
 * OA-VAULT-FLOW（fix/one-agent-vault-flow-20261214）在发送前就拦截了 locked
 * vault（onSend 的 VAULT_LOCKED 早退 + Composer 置灰 + credential-guide），
 * 并让 `reportCredentialFailure` 接管全部 CredentialResolutionError —— 同一句
 * 中文（"金库未解锁，消息没有发出去。"）改由 composer 旁的 credential-guide
 * 呈现。因此"locked 发送 → 错误 toast"这条路径在 beta 上不可达，本用例原样
 * 保留（断言未改，供契约决策后恢复），仅在此标 skip，见
 * reports/oa-merge2-20261214.md。
 */
test.skip("vault-locked send renders a compact closable toast, not raw English, and routes to unlock", async () => {
  const dom = installDom();
  react = await import("react");
  reactDomClient = await import("react-dom/client");
  appModule = await import("../src/app/wave3-app.tsx");

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("network must not be reached when the vault is locked");
  }) as typeof globalThis.fetch;

  let stopTicker: (() => void) | undefined;
  const win = dom.win;
  try {
    win.localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ provider: DEFAULT_PROVIDER, modelId: DEFAULT_MODEL_ID, baseUrl: GATEWAY, apiKey: KEY }),
    );

    const resolver = {
      source: "vault" as const,
      locked: true,
      resolve: async () => {
        throw new CredentialResolutionError("VAULT_LOCKED");
      },
      unlock: () => {},
      lock: () => {},
      rotate: async () => 0,
      listKeys: async () => [],
    };

    const services = await appModule.createWave3Services({ opencodeSessionId: SESSION_ID, credentialResolver: resolver as never });
    stopTicker = () => services.ticker.stop();
    const root = reactDomClient.createRoot(win.document.getElementById("root"));
    try {
      await react.act(async () => {
        // OA-HIDE-DEBUG（beta）: 生成调试面板默认不渲染，本用例读它的
        // data-state，显式开启 devMode（与 oa_obs1 / oa_gapq4 同一约定）。
        root.render(react.createElement(appModule.Wave3App, { services, devMode: true }));
      });

      await sendPrompt(win, "OA_ERROR_TOAST_V2 probe");
      await waitFor(() => generationState(win) === "error", "generation error phase");
      await waitFor(() => Boolean(win.document.querySelector('[data-testid="error-toast"]')), "error toast");

      assert.equal(fetchCalls, 0, "locked-vault failure must happen before any provider call");

      const toast = win.document.querySelector('[data-testid="error-toast"]') as HTMLElement;
      const toastText = win.document.querySelector('[data-testid="error-toast-text"]')?.textContent ?? "";
      assert.equal(toast.getAttribute("role"), "alert", "toast must be announced as an alert");
      assert.equal(toast.getAttribute("data-code"), "VAULT_LOCKED", "stable code stays on data-code");
      assert.equal(toastText, "金库未解锁，消息没有发出去。");
      assert.equal(/credential resolution failed|VAULT_LOCKED/i.test(toastText), false, "raw English in the toast");

      // Compact + top-anchored: not inside the bottom composer dock and not the
      // old full-width strip. The model selector keeps its own row.
      assert.equal(Boolean(toast.closest(".oa-composer-dock")), false, "toast must not live in the composer dock");
      const style = win.getComputedStyle(toast);
      assert.equal(style.position, "fixed");
      assert.equal(style.top, "64px");
      assert.match(style.maxWidth, /360px/);
      assert.ok(win.document.querySelector('[data-testid="model-selector"]'), "model selector still rendered");

      // No raw resolver text anywhere in the body (transcript is Chinese too).
      const body = win.document.body.textContent ?? "";
      assert.equal(/credential resolution failed/i.test(body), false, "raw resolver English leaked into the page");
      assert.equal(body.includes("VAULT_LOCKED"), false, "machine code leaked into visible page text");

      // The action opens the vault panel and does not send anything.
      const action = win.document.querySelector('[data-testid="error-toast-action"]') as HTMLButtonElement;
      assert.ok(action, "toast needs an action button");
      assert.equal((action.textContent ?? "").trim(), "解锁金库");
      await click(win, action);
      const details = win.document.querySelector('[data-testid="vault-details"]') as HTMLDetailsElement;
      assert.ok(details, "vault details not found");
      assert.equal(details.open, true, "action must expand the vault panel");
      assert.ok(win.document.querySelector('[data-testid="vault-unlock-panel"]'), "vault panel must be visible");
      assert.equal(win.document.querySelector('[data-testid="error-toast"]'), null, "action retires the toast");

      // Second failure -> dismiss with the close button; retry mechanics remain.
      await sendPrompt(win, "OA_ERROR_TOAST_V2 probe 2");
      await waitFor(() => Boolean(win.document.querySelector('[data-testid="error-toast"]')), "second error toast");
      const close = win.document.querySelector('[data-testid="error-toast-close"]') as HTMLButtonElement;
      assert.ok(close, "toast needs a close button");
      assert.equal(close.getAttribute("aria-label"), "关闭错误提示");
      await click(win, close);
      assert.equal(win.document.querySelector('[data-testid="error-toast"]'), null, "close must remove the toast");
      assert.equal(generationState(win), "error", "dismissing the toast must not rewrite the generation result");
      assert.ok(win.document.querySelector('[data-testid="generation-retry"]'), "Retry entry must survive dismissal");
      assert.equal(fetchCalls, 0, "dismiss/action must not trigger a provider call");
    } finally {
      await react.act(async () => root.unmount());
    }
  } finally {
    globalThis.fetch = originalFetch;
    stopTicker?.();
    dom.cleanup();
  }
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
    const resolver = {
      source: "vault" as const,
      locked: false,
      resolve: async () => KEY,
      unlock: () => {},
      lock: () => {},
      rotate: async () => 0,
      listKeys: async () => [],
    };
    const services = await appModule.createWave3Services({ opencodeSessionId: SESSION_ID, credentialResolver: resolver as never });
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
