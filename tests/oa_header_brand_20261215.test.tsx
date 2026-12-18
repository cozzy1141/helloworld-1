/**
 * OA-HEADER-BRAND-20261215 — single brand in the shell, icon-only theme switch.
 *
 * Contract:
 *   1. The chat header no longer repeats the one-agent title; the sidebar brand
 *      is the only visible brand. When the sidebar collapses, its logo mark stays
 *      visible and carries an accessible/tooltip name ("one-agent").
 *   2. The light/dark switch is a pure icon button (sun/moon) with aria-label +
 *      title, no visible "深色"/"浅色" text; state and target stay discoverable
 *      via data attributes and icon, and clicking still toggles/persists.
 *   3. Header actions are compact and every icon button has an accessible name.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
// @ts-ignore jsdom has no bundled types in this repo (same as the existing harnesses).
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
    "window", "document", "Node", "Event", "MouseEvent", "HTMLElement",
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

test("SSR: header drops the duplicate brand title; sidebar owns the brand", async () => {
  const services = await createWave3Services();
  try {
    const html = renderToStaticMarkup(createElement(Wave3App, { services }));
    assert.ok(html.includes('data-testid="sidebar-brand"'), "sidebar brand row is rendered");
    assert.match(html, /<span class="oa-logo" role="img" aria-label="one-agent" title="one-agent"/);
    assert.ok(html.includes('<strong class="oa-brand-name">one-agent</strong>'), "sidebar keeps the one-agent wordmark");
    assert.equal(html.includes("oa-chat-title"), false, "chat header title class is gone");
    assert.equal(html.includes("oa-chat-heading"), false, "chat header heading wrapper is gone");
    const headerMatch = html.match(/<header class="oa-chat-header">([\s\S]*?)<\/header>/);
    assert.ok(headerMatch, "chat header missing");
    assert.equal(headerMatch![1].includes("one-agent"), false, "header must not repeat the brand");
    assert.equal(/>深色</.test(headerMatch![1]), false, "theme switch is icon-only");
  } finally {
    services.ticker.stop();
  }
});

test("DOM: collapsed sidebar keeps an identifiable logo; header actions stay named", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = (await import("react-dom/client")) as any;
  const services = await createWave3Services();
  const root = client.createRoot(dom.win.document.getElementById("root"));
  try {
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services }));
      await tick(60);
    });

    const app = dom.win.document.querySelector('[data-testid="wave3-app"]') as Element;
    const header = dom.win.document.querySelector(".oa-chat-header") as Element;
    const brand = dom.win.document.querySelector('[data-testid="sidebar-brand"]') as Element;
    assert.ok(app && header && brand, "shell parts present");
    assert.equal(header.querySelector("h1"), null, "header has no title");
    assert.equal(String(header.textContent).includes("one-agent"), false, "header text has no brand");
    assert.equal(String(header.textContent).trim(), "", "header only carries icon actions");

    const logo = brand.querySelector(".oa-logo") as Element;
    assert.ok(logo, "brand logo present");
    assert.equal(logo.getAttribute("aria-label"), "one-agent");
    assert.equal(logo.getAttribute("title"), "one-agent");
    assert.equal(String(brand.querySelector(".oa-brand-name")?.textContent), "one-agent");

    const buttons = Array.from(header.querySelectorAll("button")) as Element[];
    assert.ok(buttons.length >= 3, "theme + search + settings actions present");
    for (const button of buttons) {
      assert.ok((button.getAttribute("aria-label") ?? "").trim().length > 0, "every header action has aria-label");
    }

    // Collapse: brand wordmark hides by CSS, but the logo mark stays visible/identifiable.
    const collapse = dom.win.document.querySelector('[data-testid="sidebar-collapse"]') as HTMLElement;
    await react.act(async () => {
      collapse.dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
      await tick(20);
    });
    assert.equal(app.getAttribute("data-sidebar-collapsed"), "true", "sidebar collapsed");
    assert.ok(dom.win.document.querySelector('[data-testid="sidebar-brand"] .oa-logo'), "logo remains in collapsed sidebar");
    const css = String(dom.win.document.querySelector("style")?.textContent ?? "");
    assert.match(css, /\.oa-app\[data-sidebar-collapsed="true"\] \.oa-sidebar \.oa-brand-name/);
    assert.equal(/\.oa-app\[data-sidebar-collapsed="true"\][^{]*\.oa-logo/.test(css), false, "collapsed CSS must not hide the logo");
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});

test("DOM: theme switch is icon-only, keeps aria-label/title/state, and toggles", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = (await import("react-dom/client")) as any;
  const services = await createWave3Services();
  const root = client.createRoot(dom.win.document.getElementById("root"));
  try {
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services }));
      await tick(60);
    });
    const app = () => dom.win.document.querySelector('[data-testid="wave3-app"]') as Element;
    const toggle = () => dom.win.document.querySelector('[data-testid="theme-toggle"]') as HTMLElement;
    assert.ok(toggle(), "theme toggle present");
    assert.equal(toggle().textContent, "", "toggle renders icon only, no 深色/浅色 text");
    assert.equal(toggle().getAttribute("data-theme-value"), "light");
    assert.equal(toggle().getAttribute("data-target-theme"), "dark");
    assert.equal(toggle().getAttribute("data-icon"), "dark");
    assert.equal(toggle().getAttribute("aria-label"), "切换到深色主题");
    assert.equal(toggle().getAttribute("title"), "切换到深色主题");
    assert.ok(toggle().querySelector('svg[data-icon="dark"]'), "moon icon present in light theme");

    await react.act(async () => {
      toggle().dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
      await tick(20);
    });
    assert.equal(app().getAttribute("data-theme"), "dark");
    assert.equal(dom.win.localStorage.getItem("oa-theme"), "dark");
    assert.equal(toggle().textContent, "", "still icon-only after toggle");
    assert.equal(toggle().getAttribute("data-theme-value"), "dark");
    assert.equal(toggle().getAttribute("data-target-theme"), "light");
    assert.equal(toggle().getAttribute("data-icon"), "light");
    assert.equal(toggle().getAttribute("aria-label"), "切换到浅色主题");
    assert.equal(toggle().getAttribute("title"), "切换到浅色主题");
    assert.ok(toggle().querySelector('svg[data-icon="light"]'), "sun icon present in dark theme");
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});
