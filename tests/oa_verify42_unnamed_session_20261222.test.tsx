/**
 * OA-VERIFY42-UNNAMED-SESSION — independent real-DOM guard for VERIFY42-NEW-01.
 *
 * Real Wave3App + jsdom real localStorage, fresh createWave3Services() per
 * reload (= browser refresh with a new boot id over the same storage). No
 * persistence stub. Two cases:
 *   1. untouched unnamed boot session stays one row with the same id across 3
 *      reloads (no 1→2→3 accumulation);
 *   2. creating a second session keeps two distinct rows across reload (no
 *      title-based over-dedup).
 */
import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo.
import { JSDOM } from "jsdom";

import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";
import { ACTIVE_SESSION_KEY, SESSION_STORE_KEY } from "../src/app/sessionStore.ts";

interface Dom {
  win: any;
  cleanup: () => void;
}

function installDom(): Dom {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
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

function rows(win: any): Array<{ id: string; active: boolean }> {
  return Array.from(win.document.querySelectorAll('[data-testid^="recent-task-"]') as Element[])
    .map((node) => ({
      id: node.getAttribute("data-session-id") ?? "",
      title: node.textContent ?? "",
      active: node.getAttribute("data-active") === "true",
    }))
    .filter((row) => row.title.includes("未命名会话"))
    .map(({ id, active }) => ({ id, active }));
}

function mirrorCount(win: any): number {
  const raw = win.localStorage.getItem(SESSION_STORE_KEY);
  if (!raw) return 0;
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed.length : -1;
}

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
      await tick(80);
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
  const clickNewTask = async () => {
    const button = dom.win.document.querySelector('[data-testid="new-task"]') as any;
    assert.ok(button, "new-task button exists");
    await react.act(async () => {
      button.click();
      await tick(80);
    });
  };
  return { mount, reload, unmount, clickNewTask };
}

test("real DOM: untouched unnamed session stays one row across 3 refreshes (VERIFY42)", async () => {
  const dom = installDom();
  try {
    const app = await shell(dom);
    try {
      await app.mount();
      const first = rows(dom.win);
      assert.equal(first.length, 1, "fresh boot registers exactly one unnamed session");
      const bootId = first[0].id;
      assert.ok(bootId);
      assert.equal(mirrorCount(dom.win), 1);

      for (let n = 1; n <= 3; n++) {
        await app.reload();
        const current = rows(dom.win);
        assert.equal(current.length, 1, `reload #${n} must stay at one unnamed row (before=1 after=${current.length})`);
        assert.equal(current[0].id, bootId, `reload #${n} restores the same boot id`);
        assert.equal(current[0].active, true, `reload #${n} reopens the boot row as active`);
        assert.equal(mirrorCount(dom.win), 1, `reload #${n} keeps one mirror record`);
        assert.equal(dom.win.localStorage.getItem(ACTIVE_SESSION_KEY), bootId, `reload #${n} keeps the persisted active id`);
      }
    } finally {
      await app.unmount();
    }
  } finally {
    dom.cleanup();
  }
});

test("real DOM: a new task adds a distinct row that survives refresh (no over-dedup)", async () => {
  const dom = installDom();
  try {
    const app = await shell(dom);
    try {
      await app.mount();
      const bootId = rows(dom.win)[0].id;
      await app.clickNewTask();
      const afterNew = rows(dom.win);
      assert.equal(afterNew.length, 2, "new task adds a second legitimate unnamed row");
      const newId = rows(dom.win).find((row) => row.id !== bootId)?.id;
      assert.ok(newId && newId !== bootId);
      assert.equal(dom.win.localStorage.getItem(ACTIVE_SESSION_KEY), newId);
      assert.equal(mirrorCount(dom.win), 2);

      await app.reload();
      const afterReload = rows(dom.win);
      assert.equal(afterReload.length, 2, "refresh keeps both distinct sessions");
      assert.deepEqual(new Set(afterReload.map((row) => row.id)), new Set([bootId, newId]));
      assert.equal(afterReload.find((row) => row.active)?.id, newId, "refresh restores new task as active");
      assert.equal(mirrorCount(dom.win), 2);
    } finally {
      await app.unmount();
    }
  } finally {
    dom.cleanup();
  }
});
