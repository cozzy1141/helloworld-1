/**
 * Vault FAIL fixes — red-first regression (OA vault failfix2, 2026-12-01).
 *
 * Reproduces the two FAILs registered by the independent vault verification
 * (branch `oa-vault-verify-20261201`, report `reports/oa-vault-verify-20261201.md`):
 *
 *   V12b (report §2 table line 55 / §4.2) — a storage write failure is silently
 *        swallowed: `setItem` throws QuotaExceededError, localStorage keeps the
 *        old payload, the UI shows the new value, and
 *        `/QuotaExceeded|写入失败|保存失败|StorageError|无法保存/.test(innerText)`
 *        is false. Fail-open is fine; the *visible* degradation is missing.
 *
 *   V13 (report §2 table line 56 / §4.3) — the plaintext API key reaches the
 *        DOM's serializable surface: `input[aria-label="API key"]` has a
 *        `value` attribute equal to the key, so `document.documentElement
 *        .outerHTML` contains it.
 *
 * Every assertion below is RED on the fix's parent commit and green after the
 * source fix. Only FAKE placeholder credentials are used.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import {
  DEFAULT_GATEWAY_BASE_URL,
  DEFAULT_MODEL_ID,
  DEFAULT_PROVIDER,
  SETTINGS_KEY,
  defaultSettings,
  saveSettings,
  type AppSettings,
  type SettingsStorage,
} from "../src/providers/settings.ts";
import { SETTINGS_CREDENTIAL_KEY, defaultSecretSink, resetSecretSink } from "../src/execution/secret-sink.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

/** FAKE values only — never a real credential. */
const KEY = "sk-FAKE-FAILFIX2-PLACEHOLDER-NOT-A-REAL-KEY";
const NOTICE_RE = /QuotaExceeded|写入失败|保存失败|StorageError|无法保存/;

class ThrowingStorage implements SettingsStorage {
  readonly rows = new Map<string, string>();
  setItemCalls = 0;
  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }
  setItem(): void {
    this.setItemCalls += 1;
    const error = new Error("QuotaExceededError");
    error.name = "QuotaExceededError";
    throw error;
  }
}

/** Minimal browser-ish environment, same shape as the existing DOM harness. */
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

/** jsdom implements textContent but not innerText; the browser-side FAIL text
 * check (`/…/.test(innerText)`) is reproduced on the serialized text. */
function visibleText(win: any): string {
  const body = win.document.body;
  return String(body.innerText || body.textContent || "");
}

function typeInto(win: any, input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  return (async () => {
    const react = await import("react");
    await react.act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
  })();
}

test("V12b: saveSettings reports a storage write failure instead of swallowing it", () => {
  resetSecretSink();
  const storage = new ThrowingStorage();
  const settings: AppSettings = { ...defaultSettings(), apiKey: KEY };

  // The write really is attempted and really fails (the pre-fix `catch {}` shape).
  const result = saveSettings(settings, storage, defaultSecretSink()) as any;

  assert.equal(storage.setItemCalls, 1, "storage write was not attempted");
  assert.ok(result && typeof result === "object", "saveSettings must return a result object (pre-fix: undefined)");
  assert.equal(result.ok, false, "a failed write must not report ok");
  assert.equal(result.code, "STORAGE_WRITE_FAILED", "failure must carry a stable error code");
  assert.match(String(result.message ?? ""), NOTICE_RE, "failure message must be user-visible wording");
  assert.equal(String(result.message ?? "").includes(KEY), false, "failure message must not echo the key");

  // Fail-open still holds: nothing is persisted, no plaintext downgrade, the
  // session sink keeps the key so the in-memory turn still works.
  assert.equal(storage.rows.size, 0, "no plaintext may be written as a fallback");
  assert.equal(defaultSecretSink().get(SETTINGS_CREDENTIAL_KEY), KEY, "session sink must keep the key");
  resetSecretSink();
});

test("V12b: a failing localStorage write surfaces a visible, persistent notice", async () => {
  const dom = installDom();
  const react = await import("react");
  const reactDomClient = await import("react-dom/client");
  const appModule = await import("../src/app/wave3-app.tsx");
  resetSecretSink();

  let stopTicker: (() => void) | undefined;
  const win = dom.win;
  try {
    win.localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ provider: DEFAULT_PROVIDER, modelId: DEFAULT_MODEL_ID, baseUrl: DEFAULT_GATEWAY_BASE_URL }),
    );
    // Break every subsequent write the way private mode / quota exhaustion does.
    const originalSetItem = win.Storage.prototype.setItem;
    win.Storage.prototype.setItem = function brokenSetItem() {
      const error = new win.Error("QuotaExceededError");
      error.name = "QuotaExceededError";
      throw error;
    };

    const services = await appModule.createWave3Services({});
    stopTicker = () => services.ticker.stop();
    const root = reactDomClient.createRoot(win.document.getElementById("root"));
    try {
      await react.act(async () => {
        root.render(react.createElement(appModule.Wave3App, { services }));
      });

      const baseUrlInput = win.document.querySelector('[data-testid="gateway-base"]') as HTMLInputElement;
      assert.ok(baseUrlInput, "gateway base input not found");
      await typeInto(win, baseUrlInput, "https://quota.example/v1");

      const notice = win.document.querySelector('[data-testid="settings-save-error"]');
      assert.ok(notice, "no visible save-failure notice (pre-fix: silently swallowed)");
      assert.equal(notice?.getAttribute("role"), "alert", "the failure must be announced as an alert");
      assert.equal(
        win.document.querySelector('aside.wb-right [data-testid="settings-save-error"]'),
        null,
        "notice must live at the app root, not inside the collapsible right panel",
      );
      assert.match(visibleText(win), NOTICE_RE, "notice text must contain the user-visible wording");
      assert.match(String(notice?.textContent ?? ""), NOTICE_RE, "notice element text must match");

      // Not a transient toast: it is still there after a tick.
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.ok(win.document.querySelector('[data-testid="settings-save-error"]'), "notice disappeared on its own");
      // Fail-open: the app is still mounted and usable.
      assert.ok(win.document.querySelector('[data-testid="composer"]'), "app was torn down by the storage failure");
    } finally {
      await react.act(async () => root.unmount());
    }
    win.Storage.prototype.setItem = originalSetItem;
  } finally {
    stopTicker?.();
    resetSecretSink();
    dom.cleanup();
  }
});

test("V13: the API key never reaches the DOM serializable surface (input[value])", async () => {
  const dom = installDom();
  const react = await import("react");
  const reactDomClient = await import("react-dom/client");
  const appModule = await import("../src/app/wave3-app.tsx");
  resetSecretSink();

  let stopTicker: (() => void) | undefined;
  const win = dom.win;
  try {
    // A legacy plaintext payload: loadSettings() migrates KEY into the session
    // sink, so the component really holds a non-empty apiKey in state.
    win.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...defaultSettings(), apiKey: KEY }));

    const services = await appModule.createWave3Services({});
    stopTicker = () => services.ticker.stop();
    const root = reactDomClient.createRoot(win.document.getElementById("root"));
    try {
      await react.act(async () => {
        root.render(react.createElement(appModule.Wave3App, { services }));
      });

      const keyInput = win.document.querySelector('input[aria-label="API key"]') as HTMLInputElement;
      assert.ok(keyInput, "API key input not found");

      // The key is live in state (the turn can still use it) …
      assert.equal(defaultSecretSink().get(SETTINGS_CREDENTIAL_KEY), KEY, "session sink must hold the migrated key");
      // … but it must not be serialized into the DOM.
      assert.equal(keyInput.hasAttribute("value"), false, "input must not carry a value attribute");
      assert.equal(win.document.documentElement.outerHTML.includes(KEY), false, "outerHTML must not contain the key");

      // Typing a new key keeps it out of the attribute/HTML surface too.
      await typeInto(win, keyInput, KEY);
      assert.equal(keyInput.value, KEY, "typing must still reach the control (uncontrolled input)");
      assert.equal(keyInput.hasAttribute("value"), false, "typed input must not create a value attribute");
      assert.equal(win.document.documentElement.outerHTML.includes(KEY), false, "outerHTML leaked the typed key");
      // And the write side still refuses to persist it.
      const persisted = win.localStorage.getItem(SETTINGS_KEY) ?? "";
      assert.equal(persisted.includes(KEY), false, "key must not be persisted to localStorage");
    } finally {
      await react.act(async () => root.unmount());
    }
  } finally {
    stopTicker?.();
    resetSecretSink();
    dom.cleanup();
  }
});
