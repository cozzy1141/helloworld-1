/**
 * OA-UI-RESIDUAL-20261214 — regression guard for the four live residues.
 *
 * The live shell (agent.stickland.top) still showed:
 *   1. a disabled composer whose placeholder promised "Enter 发送", and a
 *      「去配置」 that only opened a panel without landing on the key field;
 *   2. deleting a session auto-creating a replacement row + 「已新建任务」 toast;
 *   3. the session ID printed in the chat header;
 *   4. a vault panel labelled 「本机密钥（可选）」 and errors carrying raw codes
 *      (`VAULT-UNAVAILABLE（…）`) with no way to close them.
 *
 * These checks pin the fixed contract at the real-DOM level. No network, no
 * real vault, no passphrase material: only UI wiring and copy.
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
    assert.equal(composer.placeholder, "未配置网关地址和 API key", "placeholder must state the blocker");
    assert.equal(/Enter 发送/.test(composer.placeholder), false, "disabled field must not promise Enter 发送");
    const reason = dom.win.document.querySelector('[data-testid="send-disabled-reason"]');
    assert.ok(reason, "disabled reason row missing");
    assert.match(String(reason.textContent), /未配置|解锁金库/, "the row must keep its visible reason");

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
      await tick(80);
    });

    await waitFor(() => recentIds(dom.win).length === 1, "one session remains after deleting the open one");
    const remaining = recentIds(dom.win);
    assert.equal(remaining.includes(String(activeBefore)), false, "deleted row is gone");
    assert.notEqual(dom.win.localStorage.getItem(ACTIVE_SESSION_KEY), activeBefore, "focus moved to an existing session");
    assert.ok(dom.win.document.querySelector('[data-testid="toast"]') === null, "delete must not toast");
    const openRow = dom.win.document.querySelector(`[data-session-id="${remaining[0]}"]`) as Element;
    assert.equal(openRow.getAttribute("data-active"), "true", "the remaining session is open, not a fresh one");

    // Deleting the last one leaves an honest empty workspace: no new row, no toast.
    await react.act(async () => {
      click(dom.win, '[data-testid="recent-delete-0"]');
      await tick(80);
    });
    await waitFor(() => recentIds(dom.win).length === 0, "no session row is auto-created");
    assert.ok(dom.win.document.querySelector('[data-testid="recent-empty"]'), "sidebar says there are no sessions");
    assert.ok(dom.win.document.querySelector('[data-testid="empty-state"]'), "conversation is empty");
    assert.ok(dom.win.document.querySelector('[data-testid="toast"]') === null, "vacuum must not toast");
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

test("vault label never says 可选; raw codes live in details; the error can be closed", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const react = await import("react");
  const { VaultUnlockPanel } = await import("../src/ui/VaultUnlockPanel.tsx");
  const { VaultUnlockError } = await import("../src/execution/vault-session.ts");

  const staticHtml = renderToStaticMarkup(react.createElement(VaultUnlockPanel, { resolver: null, secretSource: "vault" }));
  assert.equal(staticHtml.includes("（可选）"), false, "vault panel must never be called optional");
  assert.equal(staticHtml.includes("本机密钥（可选）"), false, "no optional label anywhere");
  assert.match(staticHtml, /本部署未接入金库/);

  const dom = installDom();
  const client = (await import("react-dom/client")) as any;
  const statusP = dom.win.document.createElement("div");
  dom.win.document.getElementById("panel").appendChild(statusP);
  const root = client.createRoot(statusP);
  try {
    await react.act(async () => {
      root.render(react.createElement(VaultUnlockPanel, { resolver: null, secretSource: "vault" }));
      await tick(40);
    });
    const status = dom.win.document.querySelector('[data-testid="vault-unlock-status"]');
    assert.ok(status, "vault status line missing");
    assert.equal(/VAULT-UNAVAILABLE/.test(String(status.textContent)), false, "status line must be human-only");
    assert.match(String(status.textContent), /本部署未接入金库/);
    const details = dom.win.document.querySelector('[data-testid="vault-unavailable-details"]');
    assert.ok(details, "raw code must be reachable under 详情");
    assert.match(String(details.textContent), /VAULT-UNAVAILABLE/);
  } finally {
    await react.act(async () => { root.unmount(); });
  }

  // A closable, human-only error: local init validation needs no vault/crypto.
  const errorHost = dom.win.document.createElement("div");
  dom.win.document.getElementById("panel").appendChild(errorHost);
  const errorRoot = client.createRoot(errorHost);
  const snapshot = {
    status: "locked" as const,
    source: "vault" as const,
    idleTimeoutMs: 60_000,
    expiresAt: null,
    passphraseResident: false,
    lastFailure: null,
    lastFailureResolverCode: null,
    lastLockReason: null,
  };
  const fakeSession = {
    subscribe: () => () => {},
    snapshot: () => snapshot,
    unlock: async () => { throw new VaultUnlockError("UNLOCK_FAILED"); },
    initialize: async () => { throw new VaultUnlockError("INIT_FAILED"); },
    probeInitialization: async () => "empty" as const,
    lock: () => {},
    resolveCredential: async () => "",
    remainingMs: () => null,
    dispose: () => {},
    idleTimeoutMs: 60_000,
  };
  try {
    await react.act(async () => {
      errorRoot.render(react.createElement(VaultUnlockPanel, { session: fakeSession as never, resolver: null, secretSource: "vault" }));
      await tick(60);
    });
    await react.act(async () => {
      click(dom.win, '[data-testid="vault-init-toggle"]');
      await tick(40);
    });
    await react.act(async () => {
      click(dom.win, '[data-testid="vault-init-submit"]');
      await tick(40);
    });
    const error = dom.win.document.querySelector('[data-testid="vault-init-error"]');
    assert.ok(error, "init error missing");
    assert.equal(String(error.textContent), "口令不能为空", "visible error is one human sentence");
    const close = dom.win.document.querySelector('[data-testid="vault-init-error-close"]');
    assert.ok(close, "init error needs a close button");
    await react.act(async () => {
      (close as HTMLElement).dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
      await tick(40);
    });
    assert.ok(dom.win.document.querySelector('[data-testid="vault-init-error"]') === null, "close removes the error");
  } finally {
    await react.act(async () => { errorRoot.unmount(); });
    dom.cleanup();
  }
});
