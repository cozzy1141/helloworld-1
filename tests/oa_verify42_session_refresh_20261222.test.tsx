/**
 * OA-VERIFY42-SESSION-REFRESH — independent real-DOM guard for the
 * VERIFY42 unnamed-session refresh duplication.
 *
 * Complements `oa_verify42_unnamed_dup_20261222.test.tsx`: this guard also
 * asserts the raw localStorage mirror never accumulates dead unnamed records
 * across three refreshes, that the restored row is the active session, and
 * that the new-task path still survives a refresh with the same active id
 * after the boot fix.
 *
 * Real `Wave3App` + real jsdom localStorage; each refresh unmounts and mounts
 * a fresh React root with a fresh `createWave3Services()` boot id over the
 * same storage. Nothing in the session persistence path is stubbed.
 */
import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo (same as the other DOM harnesses).
import { JSDOM } from "jsdom";
import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";
import { ACTIVE_SESSION_KEY, SESSION_STORE_KEY } from "../src/app/sessionStore.ts";

interface Dom {
  win: any;
  cleanup: () => void;
}

function installDom(): Dom {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8766/",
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

function unnamedRows(win: any): Array<{ id: string; title: string; active: boolean }> {
  return Array.from(win.document.querySelectorAll('[data-testid^="recent-task-"]') as Element[])
    .map((node) => ({
      id: node.getAttribute("data-session-id") ?? "",
      title: node.textContent ?? "",
      active: node.getAttribute("data-active") === "true",
    }))
    .filter((row) => row.title.includes("未命名会话"))
    .map(({ id, title, active }) => ({ id, title, active }));
}

function mirrorRecords(win: any): Array<{ id: string; opencodeSessionId?: string }> {
  const raw = win.localStorage.getItem(SESSION_STORE_KEY);
  return raw ? JSON.parse(raw) : [];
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

test("VERIFY42 refresh: mirror keeps one unnamed boot record and new-task survives reload", async () => {
  const dom = installDom();
  try {
    const app = await shell(dom);
    try {
      await app.mount();
      const first = unnamedRows(dom.win);
      assert.equal(first.length, 1, "fresh boot registers exactly one unnamed row");
      const bootId = first[0].id;
      assert.ok(bootId, "boot row has a session id");
      assert.ok(first[0].active, "boot row is active");
      assert.equal(mirrorRecords(dom.win).length, 1, "mirror holds one boot record after first load");
      assert.equal(dom.win.localStorage.getItem(ACTIVE_SESSION_KEY), bootId, "boot active id persisted");

      for (let round = 1; round <= 3; round += 1) {
        await app.reload();
        const rows = unnamedRows(dom.win);
        assert.equal(rows.length, 1, `reload #${round}: sidebar stays at one unnamed row`);
        assert.equal(rows[0].id, bootId, `reload #${round}: same session id restored`);
        assert.equal(mirrorRecords(dom.win).length, 1, `reload #${round}: mirror has no dead duplicate records`);
        assert.equal(dom.win.localStorage.getItem(ACTIVE_SESSION_KEY), bootId, `reload #${round}: active id stable`);
        assert.ok(rows[0].active, `reload #${round}: restored unnamed row is the active session`);
      }

      const newTask = dom.win.document.querySelector('[data-testid="new-task"]') as HTMLElement | null;
      assert.ok(newTask, "new-task control exists");
      await (await import("react")).act(async () => {
        newTask!.click();
        await tick(40);
      });
      const afterNew = unnamedRows(dom.win);
      assert.equal(afterNew.length, 2, "new task creates a second row");
      const activeAfterNew = dom.win.localStorage.getItem(ACTIVE_SESSION_KEY);
      assert.ok(activeAfterNew && activeAfterNew !== bootId, "new task active id moves to the new session");
      assert.equal(mirrorRecords(dom.win).length, 2, "mirror holds both real sessions");
      assert.ok(afterNew.some((row) => row.id === activeAfterNew && row.active), "new task row is active");

      await app.reload();
      const afterReload = unnamedRows(dom.win);
      assert.equal(afterReload.length, 2, "reload does not add or drop rows after new task");
      assert.equal(dom.win.localStorage.getItem(ACTIVE_SESSION_KEY), activeAfterNew, "reload restores the new task active id");
      assert.equal(mirrorRecords(dom.win).length, 2, "reload leaves mirror record count unchanged");
    } finally {
      await app.unmount();
    }
  } finally {
    dom.cleanup();
  }
});
