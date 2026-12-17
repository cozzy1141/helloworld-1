/**
 * OA-DELETE-CONFIRM-20261218 — deleting a session from the sidebar row menu
 * needs one explicit confirmation step and leaves feedback afterwards.
 *
 * Regression for the 2026-12-17 report: one click on 删除会话 removed the
 * session immediately. The row menu must first swap to 确认删除 / 取消; cancel
 * keeps the session, confirm deletes it and shows the undo toast.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
// @ts-ignore jsdom has no bundled types in this repo (same as existing harnesses).
import { JSDOM } from "jsdom";

import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";

const tick = (ms = 0) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

function installDom(): { win: any; cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of [
    "window", "document", "Node", "Event", "MouseEvent", "KeyboardEvent",
    "HTMLInputElement", "HTMLTextAreaElement", "HTMLButtonElement",
    "navigator", "localStorage", "matchMedia",
  ]) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value: key === "window" ? win : win[key], configurable: true, writable: true });
  }
  win.matchMedia = () => ({
    matches: false,
    media: "(prefers-color-scheme: dark)",
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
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

test("DOM: row delete asks first; cancel keeps the session; confirm deletes with feedback", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = (await import("react-dom/client")) as any;
  const services = await createWave3Services();
  const root = client.createRoot(dom.win.document.getElementById("root"));
  try {
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services }));
      await tick(80);
    });
    const doc = dom.win.document as Document;
    const click = async (testId: string, ms = 30) => {
      const element = doc.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
      assert.ok(element, `${testId} exists`);
      await react.act(async () => {
        element!.dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
        await tick(ms);
      });
    };

    // A real session row to operate on.
    await click("new-task", 80);
    const row = () => doc.querySelector('[data-testid="recent-task-0"]') as HTMLElement | null;
    assert.ok(row(), "a session row exists");
    const sessionId = row()!.getAttribute("data-session-id");
    assert.ok(sessionId, "row carries a session id");

    // First click only opens the confirm step: nothing is deleted yet.
    await click("recent-more-0", 20);
    await click("recent-delete-0", 40);
    assert.ok(doc.querySelector('[data-testid="recent-delete-confirm-0"]'), "confirm step appears");
    assert.ok(doc.querySelector('[data-testid="recent-delete-cancel-0"]'), "cancel is offered");
    assert.equal(row()?.getAttribute("data-session-id"), sessionId, "session survives the first click");

    // Cancel keeps the session and clears the confirm step.
    await click("recent-delete-cancel-0", 30);
    assert.equal(doc.querySelector('[data-testid="recent-delete-confirm-0"]'), null, "cancel clears the confirm step");
    assert.equal(row()?.getAttribute("data-session-id"), sessionId, "cancel keeps the session");

    // Confirm really deletes and reports it.
    await click("recent-more-0", 20);
    await click("recent-delete-0", 30);
    await click("recent-delete-confirm-0", 40);
    for (let i = 0; i < 25 && !doc.querySelector('[data-testid="toast"]'); i += 1) {
      await react.act(async () => { await tick(40); });
    }
    const toast = doc.querySelector('[data-testid="toast"]') as HTMLElement | null;
    assert.ok(toast, "delete shows feedback");
    assert.match(toast!.textContent ?? "", /已删除会话/);
    assert.equal(doc.querySelector(`[data-session-id="${sessionId}"]`), null, "confirmed delete removes the session");
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});
