/**
 * OA-VERIFY42-UNNAMED-DUP — real-DOM reproduction for VERIFY42-NEW-01.
 *
 * Browser repro (oa-verify-next, D1): open the shell with an untouched unnamed
 * session, reload, and the sidebar shows 2 "未命名会话" rows instead of 1.
 *
 * This is the equivalent fixture: the real `Wave3App` is mounted in jsdom with
 * jsdom's real `localStorage` (no IndexedDB here, so the documented
 * localStorage history fallback runs), then unmounted and re-mounted with a
 * fresh `createWave3Services()` — exactly what a browser refresh does: a new
 * boot session id over the same storage. Nothing is stubbed in the session
 * persistence path; the assertions read the real sidebar rows.
 *
 * Acceptance: an untouched unnamed session survives a reload as the *same*
 * row. It must never accumulate one extra row per reload.
 */

import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo (same as the other DOM harnesses).
import { JSDOM } from "jsdom";

import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";
import { ACTIVE_SESSION_KEY } from "../src/app/sessionStore.ts";

interface Dom {
  win: any;
  cleanup: () => void;
}

function installDom(): Dom {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  // jsdom has no layout: the shell's composer focus() would throw inside a timer.
  win.HTMLElement.prototype.focus = function focus(): void {};
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of [
    "window", "document", "Node", "Event", "MouseEvent", "HTMLElement",
    "HTMLInputElement", "HTMLTextAreaElement", "HTMLButtonElement", "navigator", "localStorage",
  ]) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: win[key] });
  }
  const previousActFlag = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return {
    win,
    cleanup: () => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = previousActFlag;
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Sidebar rows whose visible title is the unnamed boot title. */
function unnamedRows(win: any): Array<{ id: string; active: boolean }> {
  return Array.from(win.document.querySelectorAll('[data-testid^="recent-task-"]') as Element[])
    .map((node) => ({
      id: node.getAttribute("data-session-id") ?? "",
      title: node.textContent ?? "",
      active: node.getAttribute("data-active") === "true",
    }))
    .filter((row) => row.title.includes("未命名会话"))
    .map(({ id, active }) => ({ id, active }));
}

/** Mount/reload harness: a fresh React root + fresh services per "refresh". */
async function shell(dom: Dom) {
  const react = await import("react");
  const client = await import("react-dom/client");
  let services = await createWave3Services();
  let root: any = undefined;
  let container: any = undefined;

  const mount = async () => {
    container = dom.win.document.createElement("div");
    dom.win.document.body.appendChild(container);
    root = client.createRoot(container);
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services, devMode: true }));
      await tick(60);
    });
  };
  const unmount = async () => {
    if (!root) return;
    await react.act(async () => {
      root.unmount();
      await tick(5);
    });
    services.ticker.stop();
    root = undefined;
    if (container?.parentNode) container.parentNode.removeChild(container);
    container = undefined;
  };
  const reload = async () => {
    await unmount();
    services = await createWave3Services();
    await mount();
  };
  return { mount, reload, unmount };
}

test("real DOM: an untouched unnamed session is restored, not duplicated, across reloads (VERIFY42-NEW-01)", async () => {
  const dom = installDom();
  try {
    const app = await shell(dom);
    try {
      await app.mount();
      const first = unnamedRows(dom.win);
      assert.equal(first.length, 1, "fresh boot registers exactly one unnamed session");
      const bootId = first[0].id;
      assert.ok(bootId, "boot session row carries its session id");

      await app.reload();
      const second = unnamedRows(dom.win);
      assert.equal(second.length, 1, `reload must not accumulate unnamed sessions (before=1 after=${second.length})`);
      assert.equal(second[0].id, bootId, "reload restores the same boot session instead of minting a new one");
      assert.equal(dom.win.localStorage.getItem(ACTIVE_SESSION_KEY), bootId, "the restored session is the persisted active id");

      await app.reload();
      assert.equal(unnamedRows(dom.win).length, 1, "a second reload stays at one row");
    } finally {
      await app.unmount();
    }
  } finally {
    dom.cleanup();
  }
});
