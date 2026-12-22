/**
 * OA-MODEL-GROUP-DRIFT-20261222 regression.
 *
 * Live defect: provider section counts in the model picker drifted with the
 * current model (OPENAI 19/OPENROUTER 208 <-> 20/207 while the total stayed
 * 256). Choosing a model updates "最近使用", which removes whole canonical
 * groups from the provider sections; the header count was derived from those
 * transient rows instead of the canonical provider grouping.
 *
 * This drives the real Wave3App in jsdom and reads the rendered section counts
 * before/after selecting models across providers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import {
  buildModelGroups,
  MODEL_RECENT_LIMIT,
  MODEL_RECENT_STORAGE_KEY,
  pickerEntryKey,
  providerGroupCounts,
  sectionGroups,
  withoutPinnedVariants,
  withoutShortcutGroups,
} from "../src/providers/modelPicker.ts";
import { autoPinEntries } from "../src/providers/modelPicker.ts";
import {
  chatModelOptions,
  defaultSettings,
  DEFAULT_MODEL_ID,
  DEFAULT_PROVIDER,
  SETTINGS_KEY,
} from "../src/providers/settings.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

const SESSION_ID = "22222222-3333-4444-8555-666666666666";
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

test("provider section counts stay stable when the current model changes", async () => {
  const dom = installDom();
  react = await import("react");
  reactDomClient = await import("react-dom/client");
  appModule = await import("../src/app/wave3-app.tsx");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("unexpected network request in model-group-drift test");
  }) as typeof globalThis.fetch;

  let stopTicker: (() => void) | undefined;
  try {
    const groups = buildModelGroups(chatModelOptions());
    // Seed a full recent list from OpenRouter so selecting an OpenAI model
    // evicts an OpenRouter recent shortcut (the live 19/208 <-> 20/207 swap).
    const recentSeed = groups
      .filter((group) => group.provider === "openrouter")
      .slice(0, MODEL_RECENT_LIMIT)
      .map((group) => pickerEntryKey(group.preferred));
    assert.equal(recentSeed.length, MODEL_RECENT_LIMIT);
    dom.win.localStorage.setItem(MODEL_RECENT_STORAGE_KEY, JSON.stringify(recentSeed));
    dom.win.localStorage.setItem(SETTINGS_KEY, JSON.stringify(defaultSettings()));

    const openaiGroup = groups.find(
      (group) => group.provider === "openai" && !recentSeed.includes(pickerEntryKey(group.preferred)),
    );
    assert.ok(openaiGroup, "an OpenAI catalog group exists");
    const openaiKey = pickerEntryKey(openaiGroup!.preferred);

    const services = await appModule.createWave3Services({ opencodeSessionId: SESSION_ID });
    stopTicker = () => services.ticker.stop();
    const reactRoot = reactDomClient.createRoot(dom.win.document.getElementById("root"));
    try {
      await react.act(async () => {
        reactRoot.render(react.createElement(appModule.Wave3App, { services }));
      });

      const before = await readCounts(dom.win);
      const beforeTotal = Object.values(before).reduce((sum, value) => sum + value, 0);
      await chooseMenuModel(dom.win, openaiKey);
      const after = await readCounts(dom.win);
      const afterTotal = Object.values(after).reduce((sum, value) => sum + value, 0);

      console.log("MODEL_GROUP_COUNTS_BEFORE", JSON.stringify(before), "total", beforeTotal);
      console.log("MODEL_GROUP_COUNTS_AFTER_OPENAI", JSON.stringify(after), "total", afterTotal);

      assert.equal(afterTotal, beforeTotal, "total provider count must not drift with current model");
      assert.deepEqual(after, before, "provider section counts must not drift with current model");
    } finally {
      await react.act(async () => reactRoot.unmount());
    }
  } finally {
    globalThis.fetch = originalFetch;
    stopTicker?.();
    dom.cleanup();
  }
});

test("providerGroupCounts is the canonical count source, independent of shortcuts", () => {
  const options = chatModelOptions();
  const groups = buildModelGroups(options);
  const base = withoutPinnedVariants(
    groups,
    autoPinEntries(options, DEFAULT_PROVIDER, DEFAULT_MODEL_ID).map((pin) => pickerEntryKey(pin.entry)),
  );
  const canonical = providerGroupCounts(base);
  const fromSections: Record<string, number> = {};
  for (const section of sectionGroups(base)) fromSections[section.provider] = section.groups.length;
  assert.deepEqual(canonical, fromSections, "count map and canonical sections agree");

  const recent = base
    .filter((group) => group.provider === "openrouter")
    .slice(0, MODEL_RECENT_LIMIT)
    .map((group) => pickerEntryKey(group.preferred));
  const afterShortcut = withoutShortcutGroups(base, recent);
  const drifted: Record<string, number> = {};
  for (const section of sectionGroups(afterShortcut)) drifted[section.provider] = section.groups.length;
  assert.notDeepEqual(drifted, canonical, "transient row counts would drift");
  assert.deepEqual(providerGroupCounts(base), canonical, "canonical counts stay stable");
});
