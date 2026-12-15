/**
 * OA-SIDEBAR-LABELS-20261215 — sidebar copy and collapse control contract.
 *
 * The default sidebar must not expose internal/debug labels:
 *   - group label is the short「最近」, not「最近 · 本机会话」;
 *   - the user row has no「本机」badge;
 *   - the sidebar collapse button switches its accessible name/title between
 *     「收起侧边栏」and「展开侧边栏」with the collapsed state.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
// @ts-ignore jsdom has no bundled types in this repo (same as existing harnesses).
import { JSDOM } from "jsdom";

const tick = (ms = 0) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

function installDom(): { win: any; cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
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

test("default sidebar uses short group label and has no 本机 badge", async () => {
  const { Wave3App, createWave3Services } = await import("../src/app/wave3-app.tsx");
  const services = await createWave3Services();
  try {
    const html = renderToStaticMarkup(createElement(Wave3App, { services }));
    assert.ok(html.includes('<div class="oa-group-label">最近</div>'), "short group label missing");
    assert.equal(/最近\s*·\s*本机会话/.test(html), false, "internal session-source wording leaked into sidebar");
    assert.equal(html.includes("oa-user-local"), false, "本机 badge class must be gone");
    assert.equal(/<span[^>]*>\s*本机\s*<\/span>/.test(html), false, "本机 badge must be gone");
  } finally {
    services.ticker.stop();
  }
});

test("sidebar collapse button aria-label and title follow collapsed state", async () => {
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

    const button = () => dom.win.document.querySelector('[data-testid="sidebar-collapse"]') as HTMLElement;
    assert.equal(button().getAttribute("aria-label"), "收起侧边栏", "expanded default label");
    assert.equal(button().getAttribute("title"), "收起侧边栏", "expanded default title");

    await react.act(async () => {
      button().dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
      await tick(40);
    });
    assert.equal(dom.win.document.querySelector(".oa-app")?.getAttribute("data-sidebar-collapsed"), "true");
    assert.equal(button().getAttribute("aria-label"), "展开侧边栏", "collapsed label must say expand");
    assert.equal(button().getAttribute("title"), "展开侧边栏", "collapsed title must say expand");

    await react.act(async () => {
      button().dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
      await tick(40);
    });
    assert.equal(dom.win.document.querySelector(".oa-app")?.getAttribute("data-sidebar-collapsed"), "false");
    assert.equal(button().getAttribute("aria-label"), "收起侧边栏", "re-expanded label must say collapse");
    assert.equal(button().getAttribute("title"), "收起侧边栏", "re-expanded title must say collapse");
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});
