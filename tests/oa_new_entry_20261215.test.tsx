/**
 * OA-NEW-ENTRY-20261215 — one visible "new task" entry in the shell.
 *
 * The sidebar primary button is the only visible new-task entry:
 *   - the sidebar overflow menu has no new-task item (only session import/export);
 *   - global search is session retrieval only, never a new-task command item;
 *   - the old composer "更多操作" popover (plus-new-task) is gone;
 *   - clicking the remaining sidebar button still creates a real session, and on
 *     narrow screens it stays reachable inside the drawer;
 *   - the existing Cmd/Ctrl+K search shortcut is untouched.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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

test("SSR: sidebar new-task is the only new-task entry; no menu/search duplicates", async () => {
  const services = await createWave3Services();
  try {
    const html = renderToStaticMarkup(createElement(Wave3App, { services }));
    assert.equal((html.match(/data-testid="new-task"/g) ?? []).length, 1, "exactly one primary new-task button");
    assert.equal(html.includes('data-testid="plus-new-task"'), false, "composer more-menu new-task entry is gone");
    assert.equal(html.includes('data-testid="composer-plus"'), false, "empty composer more-menu trigger is gone");
    assert.equal((html.match(/新建任务/g) ?? []).length, 1, "new-task label appears once in the shell DOM");

    const menu = html.slice(
      html.indexOf('data-testid="sidebar-overflow-menu"'),
      html.indexOf('data-testid="session-import"'),
    );
    assert.ok(menu.length > 0, "sidebar overflow menu is still present");
    assert.equal(menu.includes("新建任务"), false, "overflow menu must not repeat new-task");
    assert.equal(menu.includes('data-testid="plus-new-task"'), false);

    const devHtml = renderToStaticMarkup(createElement(Wave3App, { services, devMode: true }));
    assert.equal((devHtml.match(/data-testid="new-task"/g) ?? []).length, 1, "dev mode also has one visible new-task");
    assert.equal(devHtml.includes('data-testid="plus-new-task"'), false);
  } finally {
    services.ticker.stop();
  }
});

test("DOM: only sidebar entry remains; search shortcut kept; narrow drawer reaches new-task", async () => {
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
    const newTaskButtons = () =>
      Array.from(doc.querySelectorAll("button")).filter((button) => (button.textContent ?? "").includes("新建任务"));
    assert.equal(newTaskButtons().length, 1, "only one visible/clickable new-task button");
    assert.equal(newTaskButtons()[0].getAttribute("data-testid"), "new-task");
    assert.equal(doc.querySelector('[data-testid="plus-new-task"]'), null);
    assert.equal(doc.querySelector('[data-testid="composer-plus"]'), null);

    // Sidebar overflow menu still opens for import/export, without new-task.
    await react.act(async () => {
      (doc.querySelector('[data-testid="sidebar-overflow"]') as HTMLElement).dispatchEvent(
        new dom.win.MouseEvent("click", { bubbles: true }),
      );
      await tick(30);
    });
    const menu = doc.querySelector('[data-testid="sidebar-overflow-menu"]') as HTMLElement;
    assert.equal(menu.getAttribute("data-open"), "true");
    assert.equal(menu.textContent?.includes("新建任务"), false, "overflow menu has no new-task item");
    assert.ok(menu.querySelector('[data-testid="session-import"]'), "import stays available");
    await react.act(async () => {
      doc.dispatchEvent(new dom.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await tick(20);
    });

    // Cmd/Ctrl+K still opens global search; search contains no new-task item.
    await react.act(async () => {
      doc.dispatchEvent(new dom.win.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
      await tick(30);
    });
    const layer = doc.querySelector('[data-testid="global-search-layer"]') as HTMLElement;
    assert.ok(layer, "global search opens from the preserved shortcut");
    const setValue = Object.getOwnPropertyDescriptor(dom.win.HTMLInputElement.prototype, "value")?.set;
    const input = layer.querySelector('[data-testid="global-search-input"]') as HTMLInputElement;
    await react.act(async () => {
      setValue?.call(input, "新建任务");
      input.dispatchEvent(new dom.win.Event("input", { bubbles: true }));
      await tick(180);
    });
    const searchItems = Array.from(
      layer.querySelectorAll('button, [role="menuitem"], [role="option"]'),
    ).filter((item) => (item.textContent ?? "").includes("新建任务"));
    assert.equal(searchItems.length, 0, "global search must not expose a new-task command item");
    assert.equal(doc.querySelector('[data-testid="plus-new-task"]'), null);
    await react.act(async () => {
      doc.dispatchEvent(new dom.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await tick(20);
    });
    assert.equal(doc.querySelector('[data-testid="global-search-layer"]'), null, "Esc closes search");

    // Narrow-screen path: hamburger opens the drawer; the sidebar new-task is in it.
    await react.act(async () => {
      (doc.querySelector('[data-testid="mobile-hamburger"]') as HTMLElement).dispatchEvent(
        new dom.win.MouseEvent("click", { bubbles: true }),
      );
      await tick(30);
    });
    const app = doc.querySelector('[data-testid="wave3-app"]') as HTMLElement;
    assert.equal(app.getAttribute("data-drawer-open"), "true", "mobile drawer opens");
    const drawerButton = doc.querySelector('.oa-sidebar [data-testid="new-task"]') as HTMLElement;
    assert.ok(drawerButton, "new-task lives inside the sidebar drawer");
    assert.equal((drawerButton as HTMLButtonElement).disabled, false);
    assert.equal(newTaskButtons().length, 1, "still only one new-task button with drawer open");

    // Clicking it still creates a real session and closes the drawer.
    const beforeRev = app.getAttribute("data-session-rev");
    await react.act(async () => {
      drawerButton.dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
      await tick(60);
    });
    assert.equal(app.getAttribute("data-drawer-open"), "false", "drawer closes after starting a new task");
    assert.notEqual(app.getAttribute("data-session-rev"), beforeRev, "new session state was created");
    assert.ok(doc.querySelector('[data-testid="recent-task-0"]'), "new session appears in recent tasks");
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});
