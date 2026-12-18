/**
 * OA-ERROR-PLAIN (2026-12-14) — historical transcript failures.
 *
 * Live report: old error messages still rendered the raw resolver string
 * (`生成失败：credential resolution failed: VAULT_LOCKED`) with no way to close
 * them. These checks pin the replacement contract:
 *   - a stored failure renders one Chinese sentence; raw text is behind 详情;
 *   - ✕ hides that entry and the choice survives a reload (localStorage);
 *   - already-human stored copy is shown unchanged;
 *   - non-failure assistant text keeps the normal renderer.
 *
 * No vault, passphrase or network is involved: the entry is seeded into the
 * in-memory SessionManager exactly as an old client persisted it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import {
  DISMISSED_FAILURES_KEY,
  MAX_DISMISSED_FAILURES,
  loadDismissedFailures,
  parseDismissedFailures,
  resolveStoredFailure,
  saveDismissedFailures,
  withDismissedFailure,
} from "../src/app/error-plain.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const RAW_LOCKED = "生成失败：credential resolution failed: VAULT_LOCKED";
const RAW_PROVIDER = "生成失败：upstream exploded: mock provider 500";

type ReactModule = typeof import("react");
type DomClientModule = typeof import("react-dom/client");
type AppModule = typeof import("../src/app/wave3-app.tsx");
let react: ReactModule;
let reactDomClient: DomClientModule;
let appModule: AppModule;

function installDom(): { win: any; cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8766/",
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

function click(win: any, element: Element): Promise<void> {
  return react.act(async () => {
    element.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
  });
}

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
}

// ---- pure copy/dismissal checks ------------------------------------------------

test("legacy VAULT_LOCKED failure still renders one Chinese line and keeps the raw text in detail", () => {
  const failure = resolveStoredFailure(RAW_LOCKED);
  assert.ok(failure, "stored failure must be recognised");
  // OA-REMOVE-VAULT: the vault is gone, so its machine code no longer maps to a
  // credential copy; a historical VAULT_LOCKED line degrades to the generic
  // sentence while the raw text stays available in 详情.
  assert.equal(failure.code, null);
  assert.equal(failure.message, "生成失败，请重试。");
  assert.equal(/VAULT_LOCKED|credential resolution failed/i.test(failure.message), false, "raw text in the sentence");
  assert.equal(failure.detail, "credential resolution failed: VAULT_LOCKED");
});

test("unknown technical failures never leak: generic sentence + raw detail", () => {
  const failure = resolveStoredFailure(RAW_PROVIDER);
  assert.ok(failure);
  assert.equal(failure.message, "生成失败，请重试。");
  assert.equal(failure.code, null);
  assert.equal(failure.detail, "upstream exploded: mock provider 500");

  const stopped = resolveStoredFailure("模型请求失败（error）：provider stopped: boom");
  assert.ok(stopped, "provider-stopped envelope is recognised too");
  assert.equal(stopped.message, "生成失败，请重试。");
  assert.equal(stopped.detail, "provider stopped: boom");
});

test("already-human stored copy is shown unchanged with nothing to expand", () => {
  const failure = resolveStoredFailure("生成失败：金库未解锁，消息没有发出去。");
  assert.ok(failure);
  assert.equal(failure.message, "金库未解锁，消息没有发出去。");
  assert.equal(failure.detail, null);

  const plain = resolveStoredFailure("生成失败：模型返回空内容（没有可展示的生成文本）");
  assert.ok(plain);
  assert.equal(plain.message, "模型返回空内容（没有可展示的生成文本）");
});

test("normal assistant text is not treated as a failure", () => {
  assert.equal(resolveStoredFailure("这是正常的回答。"), null);
  assert.equal(resolveStoredFailure("```ts\nconst a = 1;\n```"), null);
  assert.equal(resolveStoredFailure(""), null);
  assert.equal(resolveStoredFailure("上一条生成仍在进行；当前输入已记入会话，但未排队发送给模型。"), null);
});

test("dismissals are duplicate-free, bounded, and survive corrupt storage", () => {
  const once = withDismissedFailure([], "entry-a");
  assert.deepEqual(once, ["entry-a"]);
  assert.equal(withDismissedFailure(once, "entry-a"), once, "duplicate dismiss must be idempotent");

  let ids: string[] = [];
  for (let index = 0; index < MAX_DISMISSED_FAILURES + 5; index += 1) ids = withDismissedFailure(ids, `e${index}`);
  assert.equal(ids.length, MAX_DISMISSED_FAILURES);
  assert.equal(ids.at(-1), `e${MAX_DISMISSED_FAILURES + 4}`);
  assert.equal(ids.includes("e0"), false, "oldest ids fall off");

  const storage = fakeStorage({ [DISMISSED_FAILURES_KEY]: JSON.stringify(ids) });
  assert.deepEqual(loadDismissedFailures(storage), ids);
  assert.equal(saveDismissedFailures(["entry-b"], storage), true);
  assert.deepEqual(loadDismissedFailures(storage), ["entry-b"]);

  assert.deepEqual(parseDismissedFailures("{not json"), []);
  assert.deepEqual(parseDismissedFailures(JSON.stringify({ a: 1 })), []);
  assert.deepEqual(parseDismissedFailures(JSON.stringify(["ok", 3, null, ""])), ["ok"]);
});

// ---- DOM checks ----------------------------------------------------------------

test("historical failures render as one Chinese line, expand on 详情, and stay dismissed after reload", async () => {
  const dom = installDom();
  react = await import("react");
  reactDomClient = await import("react-dom/client");
  appModule = await import("../src/app/wave3-app.tsx");

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("no provider call must happen while inspecting history");
  }) as typeof globalThis.fetch;

  let stopTicker: (() => void) | undefined;
  const win = dom.win;
  try {
    const services = await appModule.createWave3Services({ opencodeSessionId: SESSION_ID });
    stopTicker = () => services.ticker.stop();
    // Seed what an older client persisted: raw resolver text in the transcript.
    services.manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: RAW_LOCKED }],
      timestamp: new Date().toISOString(),
    } as never);
    services.manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: RAW_PROVIDER }],
      timestamp: new Date().toISOString(),
    } as never);

    let root = reactDomClient.createRoot(win.document.getElementById("root"));
    const mount = async () => {
      root = reactDomClient.createRoot(win.document.getElementById("root"));
      await react.act(async () => {
        root.render(react.createElement(appModule.Wave3App, { services }));
      });
    };
    try {
      await mount();

      const cards = () => Array.from(win.document.querySelectorAll('[data-testid="transcript-error"]')) as HTMLElement[];
      assert.equal(cards().length, 2, "both stored failures render as error lines");
      const first = cards()[0];
      // OA-REMOVE-VAULT: legacy VAULT_LOCKED is an unknown code now, so the card
      // carries the UNKNOWN fallback; the raw text still lives in 详情.
      assert.equal(first.getAttribute("data-code"), "UNKNOWN", "unmapped legacy code falls back to UNKNOWN");
      assert.equal(first.getAttribute("role"), "alert");
      assert.equal(first.querySelector('[data-testid="transcript-error-text"]')?.textContent, "生成失败，请重试。");
      assert.equal(cards()[1].querySelector('[data-testid="transcript-error-text"]')?.textContent, "生成失败，请重试。");

      // Not one raw byte in the default reading.
      const transcript = win.document.querySelector('[data-testid="message-list"]')?.textContent ?? "";
      assert.equal(/VAULT_LOCKED|credential resolution failed|upstream exploded|mock provider/i.test(transcript), false, "raw text leaked into the transcript");
      assert.equal(win.document.querySelector('[data-testid="transcript-error-detail"]'), null, "detail starts collapsed");

      // 详情 is the only route to the raw text.
      const toggle = first.querySelector('[data-testid="transcript-error-detail-toggle"]') as HTMLButtonElement;
      assert.ok(toggle, "detail toggle must exist");
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      await click(win, toggle);
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.equal(
        cards()[0].querySelector('[data-testid="transcript-error-detail"]')?.textContent,
        "credential resolution failed: VAULT_LOCKED",
      );
      await click(win, toggle);
      assert.equal(win.document.querySelector('[data-testid="transcript-error-detail"]'), null, "toggle collapses again");

      // ✕ dismisses just that entry and records it browser-locally.
      const close = first.querySelector('[data-testid="transcript-error-close"]') as HTMLButtonElement;
      assert.equal(close.getAttribute("aria-label"), "忽略这条错误");
      await click(win, close);
      assert.equal(cards().length, 1, "only the dismissed entry disappears");
      assert.equal(
        cards()[0].querySelector('[data-testid="transcript-error-text"]')?.textContent,
        "生成失败，请重试。",
      );
      const stored = JSON.parse(win.localStorage.getItem(DISMISSED_FAILURES_KEY) ?? "[]") as string[];
      assert.equal(stored.length, 1, "dismissed id persisted");

      // Reload: same session, same ids — the closed error must not pop back.
      await react.act(async () => root.unmount());
      await mount();
      assert.equal(cards().length, 1, "dismissal survives a reload");
      assert.equal(
        cards()[0].querySelector('[data-testid="transcript-error-text"]')?.textContent,
        "生成失败，请重试。",
      );
      assert.equal(fetchCalls, 0, "no provider call was made");
    } finally {
      await react.act(async () => root.unmount());
    }
  } finally {
    globalThis.fetch = originalFetch;
    stopTicker?.();
    dom.cleanup();
  }
});

test("a normal assistant reply still renders its text, not an error line", async () => {
  const dom = installDom();
  react = await import("react");
  reactDomClient = await import("react-dom/client");
  appModule = await import("../src/app/wave3-app.tsx");
  let stopTicker: (() => void) | undefined;
  const win = dom.win;
  try {
    const services = await appModule.createWave3Services({ opencodeSessionId: SESSION_ID });
    stopTicker = () => services.ticker.stop();
    services.manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "好的，已经处理完了。" }],
      timestamp: new Date().toISOString(),
    } as never);
    const root = reactDomClient.createRoot(win.document.getElementById("root"));
    try {
      await react.act(async () => {
        root.render(react.createElement(appModule.Wave3App, { services }));
      });
      assert.equal(win.document.querySelector('[data-testid="transcript-error"]'), null);
      assert.match(win.document.querySelector('[data-testid="message-list"]')?.textContent ?? "", /已经处理完了/);
    } finally {
      await react.act(async () => root.unmount());
    }
  } finally {
    stopTicker?.();
    dom.cleanup();
  }
});
