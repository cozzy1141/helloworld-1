/**
 * OA-UI-RESIDUAL-20261214 — regression guard for the four live residues.
 *
 * The live shell (agent.stickland.top) still showed:
 *   1. a disabled composer whose placeholder promised "Enter 发送", and a
 *      「去配置」 that only opened a panel without landing on the key field;
 *   2. deleting a session auto-creating a replacement row + 「已新建任务」 toast;
 *   3. the session ID printed in the chat header;
 *   4. a passphrase panel for local keys, labelled 「本机密钥（可选）」, and
 *      errors carrying raw machine codes with no way to close them.
 *
 * These checks pin the fixed contract at the real-DOM level. No network, no
 * local secret store, no passphrase material: only UI wiring and copy.
 */

import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo (same as the existing harnesses).
import { JSDOM } from "jsdom";

const tick = (ms = 0) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

function installDom(): { win: any; cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><div id="panel"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of [
    "window", "document", "Node", "Event", "MouseEvent", "HTMLElement",
    "HTMLInputElement", "HTMLTextAreaElement", "HTMLButtonElement",
    "HTMLDetailsElement", "navigator", "localStorage",
  ]) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value: key === "window" ? win : win[key], configurable: true, writable: true });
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
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await tick(25);
  }
}

function click(win: any, selector: string): void {
  const node = win.document.querySelector(selector) as HTMLElement | null;
  if (!node) throw new Error(`missing ${selector}`);
  node.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
}

function recentIds(win: any): string[] {
  return Array.from(win.document.querySelectorAll('[data-testid^="recent-task-"]') as Element[])
    .map((node) => node.getAttribute("data-session-id") ?? "");
}

test("disabled composer states the real blocker; 「去配置」 lands on the key field", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = (await import("react-dom/client")) as any;
  const { Wave3App, createWave3Services } = await import("../src/app/wave3-app.tsx");
  const services = await createWave3Services();
  const root = client.createRoot(dom.win.document.getElementById("root"));
  try {
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services }));
      await tick(80);
    });

    const composer = dom.win.document.getElementById("composer-input") as HTMLTextAreaElement;
    assert.ok(composer, "composer textarea missing");
    assert.equal(composer.disabled, true, "precondition: send is disabled without a gateway/key");
    assert.equal(composer.placeholder, "输入任务", "disabled placeholder must not repeat the blocker");
    assert.equal(/未配置|Enter 发送/.test(composer.placeholder), false, "disabled field must not promise Enter 发送 or duplicate the reason");
    const reason = dom.win.document.querySelector('[data-testid="send-disabled-reason"]');
    assert.ok(reason, "disabled reason row missing");
    assert.match(String(reason.textContent), /未配置网关地址和 API key/, "the row owns the blocker text");
    assert.equal(/口令|解锁/.test(String(reason.textContent)), false, "the row must not mention a passphrase prompt");

    await react.act(async () => {
      click(dom.win, '[data-testid="send-disabled-config"]');
      await tick(40);
    });

    const key = dom.win.document.querySelector('[data-testid="api-key"]') as HTMLInputElement | null;
    assert.ok(key, "api key input missing");
    assert.equal(dom.win.document.activeElement, key, "「去配置」 must focus the API key field");
    assert.match(key.className, /oa-field-attention/, "the focused field must be visibly highlighted");
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});

test("「去配置」 lands on the gateway field when only the gateway is missing", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = (await import("react-dom/client")) as any;
  const { Wave3App, createWave3Services } = await import("../src/app/wave3-app.tsx");
  const services = await createWave3Services();
  const root = client.createRoot(dom.win.document.getElementById("root"));
  try {
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services }));
      await tick(80);
    });

    const key = dom.win.document.querySelector('[data-testid="api-key"]') as HTMLInputElement;
    const gateway = dom.win.document.querySelector('[data-testid="gateway-base"]') as HTMLInputElement;
    assert.ok(key && gateway, "gateway + key fields must be in the settings panel");
    // Only the gateway is missing: keep a key so the reason row names the gateway.
    const setValue = Object.getOwnPropertyDescriptor(dom.win.HTMLInputElement.prototype, "value")?.set;
    await react.act(async () => {
      setValue?.call(key, "sk-local-test");
      key.dispatchEvent(new dom.win.Event("input", { bubbles: true }));
      await tick(60);
    });

    const reason = dom.win.document.querySelector('[data-testid="send-disabled-reason"]');
    assert.match(String(reason?.textContent), /未配置网关地址/, "the row names the missing gateway");

    await react.act(async () => {
      click(dom.win, '[data-testid="send-disabled-config"]');
      await tick(40);
    });

    assert.equal(dom.win.document.activeElement, gateway, "「去配置」 must focus the field that is actually missing");
    assert.match(gateway.className, /oa-field-attention/, "the focused field must be visibly highlighted");
    assert.doesNotMatch(key.className, /oa-field-attention/, "the key field is not the blocker here");
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});

test("deleting the open session never auto-creates a row or fires 「已新建任务」", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = (await import("react-dom/client")) as any;
  const { Wave3App, createWave3Services } = await import("../src/app/wave3-app.tsx");
  const { ACTIVE_SESSION_KEY } = await import("../src/app/sessionStore.ts");
  const services = await createWave3Services();
  const root = client.createRoot(dom.win.document.getElementById("root"));
  try {
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services }));
      await tick(120);
    });

    // Two saved sessions: the boot mirror row + a real ＋新建任务 row.
    await react.act(async () => {
      click(dom.win, '[data-testid="new-task"]');
      await tick(80);
    });
    assert.equal(recentIds(dom.win).length, 2, "precondition: two sessions listed");
    // Let the new-task toast expire so the delete assertion is about delete only.
    await react.act(async () => { await tick(2000); });

    const idsBefore = recentIds(dom.win);
    const activeBefore = dom.win.localStorage.getItem(ACTIVE_SESSION_KEY);
    const activeIndex = idsBefore.indexOf(String(activeBefore));
    assert.ok(activeIndex >= 0, "active session is in the list");
    await react.act(async () => {
      click(dom.win, `[data-testid="recent-delete-${activeIndex}"]`);
      await tick(40);
      click(dom.win, `[data-testid="recent-delete-confirm-${activeIndex}"]`);
      await tick(80);
    });

    await waitFor(() => recentIds(dom.win).length === 1, "one session remains after deleting the open one");
    const remaining = recentIds(dom.win);
    assert.equal(remaining.includes(String(activeBefore)), false, "deleted row is gone");
    assert.notEqual(dom.win.localStorage.getItem(ACTIVE_SESSION_KEY), activeBefore, "focus moved to an existing session");
    // OA-DELETE-CONFIRM: a successful delete now offers a 6s undo toast. What
    // must never come back is the fabricated 「已新建任务」 toast or an
    // auto-created replacement row.
    await waitFor(() => dom.win.document.querySelector('[data-testid="toast"]') !== null, "delete offers an undo toast");
    const deleteToast = dom.win.document.querySelector('[data-testid="toast"]') as HTMLElement;
    assert.match(String(deleteToast.textContent), /已删除会话/, "delete toast names the removed session");
    assert.ok(deleteToast.querySelector('[data-testid="toast-undo"]'), "delete toast offers undo");
    assert.equal(/已新建任务/.test(String(deleteToast.textContent)), false, "delete must not fire 「已新建任务」");
    const openRow = dom.win.document.querySelector(`[data-session-id="${remaining[0]}"]`) as Element;
    assert.equal(openRow.getAttribute("data-active"), "true", "the remaining session is open, not a fresh one");

    // Deleting the last one leaves an honest empty workspace: no new row. The
    // delete/undo toast is expected; the forbidden one is 「已新建任务」.
    await react.act(async () => {
      click(dom.win, '[data-testid="recent-delete-0"]');
      await tick(40);
      click(dom.win, '[data-testid="recent-delete-confirm-0"]');
      await tick(80);
    });
    await waitFor(() => recentIds(dom.win).length === 0, "no session row is auto-created");
    assert.ok(dom.win.document.querySelector('[data-testid="recent-empty"]'), "sidebar says there are no sessions");
    assert.ok(dom.win.document.querySelector('[data-testid="empty-state"]'), "conversation is empty");
    const lastToast = dom.win.document.querySelector('[data-testid="toast"]');
    assert.equal(/已新建任务/.test(String(lastToast?.textContent ?? "")), false, "vacuum must not fake a new task");
    await react.act(async () => { await tick(300); });
    assert.equal(recentIds(dom.win).length, 0, "no row appears later either");
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});

test("session ID stays out of the header; developer mode lists it in the sidebar details", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = (await import("react-dom/client")) as any;
  const { Wave3App, createWave3Services } = await import("../src/app/wave3-app.tsx");
  const services = await createWave3Services();
  const root = client.createRoot(dom.win.document.getElementById("root"));
  try {
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services, devMode: true }));
      await tick(80);
    });
    const header = dom.win.document.querySelector(".oa-chat-header") as Element;
    assert.ok(header, "chat header missing");
    assert.ok(header.querySelector('[data-testid="active-session-id"]') === null, "header must not print the session ID");
    const details = dom.win.document.querySelector('[data-testid="sidebar-advanced"]');
    assert.ok(details, "dev details missing");
    const id = details.querySelector('[data-testid="active-session-id"]');
    assert.ok(id, "dev details must still expose the session ID");
    assert.match(String(id.textContent), /^会话 /);
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});

test("settings hold the gateway and key directly; no passphrase panel is rendered", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = (await import("react-dom/client")) as any;
  const { Wave3App, createWave3Services } = await import("../src/app/wave3-app.tsx");
  const { SETTINGS_KEY } = await import("../src/providers/settings.ts");
  const services = await createWave3Services();
  const root = client.createRoot(dom.win.document.getElementById("root"));
  try {
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services }));
      await tick(80);
    });

    // Nothing in the shell offers a passphrase/unlock flow.
    const shellText = String(dom.win.document.body.textContent);
    assert.equal(/口令|解锁|本机密钥/.test(shellText), false, "no passphrase wording anywhere in the shell");
    assert.equal(dom.win.document.querySelectorAll("details[data-testid^='snapshot-']").length, 0, "no snapshot backend block");

    const key = dom.win.document.querySelector('[data-testid="api-key"]') as HTMLInputElement;
    const gateway = dom.win.document.querySelector('[data-testid="gateway-base"]') as HTMLInputElement;
    assert.ok(key && gateway, "gateway + key fields must be in the settings panel");
    const setValue = Object.getOwnPropertyDescriptor(dom.win.HTMLInputElement.prototype, "value")?.set;
    await react.act(async () => {
      setValue?.call(gateway, "https://gateway.example/v1");
      gateway.dispatchEvent(new dom.win.Event("input", { bubbles: true }));
      setValue?.call(key, "sk-local-test");
      key.dispatchEvent(new dom.win.Event("input", { bubbles: true }));
      await tick(60);
    });

    const stored = JSON.parse(dom.win.localStorage.getItem(SETTINGS_KEY) ?? "{}");
    assert.equal(stored.apiKey, "sk-local-test", "the key is persisted in site storage");
    assert.equal(stored.baseUrl, "https://gateway.example/v1");
    const keys = Object.keys(dom.win.localStorage);
    assert.equal(keys.some((name) => name.includes("secret") || name.includes("passphrase")), false, "only plain settings are stored");
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});
