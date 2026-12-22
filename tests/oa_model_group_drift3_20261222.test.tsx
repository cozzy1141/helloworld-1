/**
 * OA-MODEL-GROUP-DRIFT3-20261222 regression.
 *
 * Residual drift after DRIFT2: the picker injects the current model into
 * chatOptions when settings point at a model that is absent from the catalog
 * (legacy/removed snapshot or user-custom id). Group counts were computed from
 * that current-model-dependent list, so the first time the user switches to a
 * catalog model the injected group disappears and a provider count (and the
 * total) drops by one.
 *
 * This drives the real Wave3App and reads the rendered section counts before
 * and after switching the current model from an unknown persisted id to a
 * catalog model.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { buildModelGroups, pickerEntryKey } from "../src/providers/modelPicker.ts";
import {
  chatModelOptions,
  defaultSettings,
  SETTINGS_KEY,
} from "../src/providers/settings.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

const SESSION_ID = "33333333-4444-4555-8666-777777777777";
const UNKNOWN_PROVIDER = "openai";
const UNKNOWN_MODEL_ID = "legacy-custom-model-removed-2020";
type ReactModule = typeof import("react");
type DomClientModule = typeof import("react-dom/client");
type AppModule = typeof import("../src/app/wave3-app.tsx");
let react: ReactModule;
let reactDomClient: DomClientModule;
let appModule: AppModule;

function installDom(): { win: any; cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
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

async function openPicker(win: any): Promise<void> {
  const button = win.document.querySelector('[data-testid="model-selector"]');
  assert.ok(button, "model selector button not found");
  if (!win.document.querySelector('[data-testid="model-menu"]')) await click(win, button as Element);
  assert.ok(win.document.querySelector('[data-testid="model-menu"]'), "model menu did not open");
}

async function readCounts(win: any): Promise<Record<string, number>> {
  await openPicker(win);
  const counts: Record<string, number> = {};
  const sections = Array.from(
    win.document.querySelectorAll('[data-testid="model-menu"] .oa-model-section[data-provider]'),
  ) as Element[];
  for (const section of sections) {
    const provider = section.getAttribute("data-provider")!;
    counts[provider] = Number(section.querySelector(".oa-model-section-count")?.textContent ?? "0");
  }
  return counts;
}

async function chooseMenuModel(win: any, modelKey: string): Promise<void> {
  await openPicker(win);
  const selector = `[data-testid="model-menu"] [data-model-id="${modelKey}"]`;
  let row = win.document.querySelector(selector);
  if (!row) {
    const provider = modelKey.split("/")[0];
    const head = win.document.querySelector(`[data-testid="model-section-${provider}"]`);
    assert.ok(head, `model section ${provider} not found in the picker`);
    await click(win, head as Element);
    row = win.document.querySelector(selector);
  }
  assert.ok(row, `model row ${modelKey} not found in the picker`);
  await click(win, row as Element);
  assert.equal(win.document.querySelector('[data-testid="model-menu"]'), null, "menu did not close after selection");
}

test("unknown persisted current model does not inflate section counts before a switch", async () => {
  const dom = installDom();
  react = await import("react");
  reactDomClient = await import("react-dom/client");
  appModule = await import("../src/app/wave3-app.tsx");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("unexpected network request in model-group-drift3 test");
  }) as typeof globalThis.fetch;

  let stopTicker: (() => void) | undefined;
  try {
    const catalogOptions = chatModelOptions();
    const catalogKeys = new Set(catalogOptions.map((option) => `${option.provider}/${option.id}`));
    const unknownKey = `${UNKNOWN_PROVIDER}/${UNKNOWN_MODEL_ID}`;
    assert.ok(!catalogKeys.has(unknownKey), "fixture model must not exist in the catalog");

    const groups = buildModelGroups(catalogOptions);
    const openaiGroup = groups.find((group) => group.provider === "openai");
    assert.ok(openaiGroup, "an OpenAI catalog group exists");
    const openaiKey = pickerEntryKey(openaiGroup!.preferred);

    dom.win.localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ ...defaultSettings(), provider: UNKNOWN_PROVIDER, modelId: UNKNOWN_MODEL_ID }),
    );

    const services = await appModule.createWave3Services({ opencodeSessionId: SESSION_ID });
    stopTicker = () => services.ticker.stop();
    const reactRoot = reactDomClient.createRoot(dom.win.document.getElementById("root"));
    try {
      await react.act(async () => {
        reactRoot.render(react.createElement(appModule.Wave3App, { services }));
      });

      const before = await readCounts(dom.win);
      const beforeTotal = Object.values(before).reduce((sum, value) => sum + value, 0);
      // The injected unknown row is visible under its provider section.
      const openaiHead = dom.win.document.querySelector('[data-testid="model-section-openai"]');
      assert.ok(openaiHead, "openai section exists before switching");
      if (!dom.win.document.querySelector(`[data-testid="model-menu"] [data-model-id="${unknownKey}"]`)) {
        await click(dom.win, openaiHead as Element);
      }
      assert.ok(
        dom.win.document.querySelector(`[data-testid="model-menu"] [data-model-id="${unknownKey}"]`),
        "unknown persisted current model is still reachable in the picker",
      );

      await chooseMenuModel(dom.win, openaiKey);
      const after = await readCounts(dom.win);
      const afterTotal = Object.values(after).reduce((sum, value) => sum + value, 0);

      console.log("MODEL_GROUP_DRIFT3_BEFORE", JSON.stringify(before), "total", beforeTotal);
      console.log("MODEL_GROUP_DRIFT3_AFTER_CATALOG", JSON.stringify(after), "total", afterTotal);

      assert.equal(afterTotal, beforeTotal, "total provider count must not depend on the current model");
      assert.deepEqual(after, before, "provider section counts must not depend on the current model");
    } finally {
      await react.act(async () => reactRoot.unmount());
    }
  } finally {
    globalThis.fetch = originalFetch;
    stopTicker?.();
    dom.cleanup();
  }
});
