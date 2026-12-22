/**
 * OA-VERIFY53 · CronPanel create failure must be visible, not an unhandled
 * rejection.
 *
 * Real CronPanel + real CronStore (memory persistence). Submitting an invalid
 * cron exercises the same path as a user typing a bad expression: the store
 * throws CronExpressionError. Before the fix the rejection escaped with no UI
 * feedback; after the fix one inline alert explains it and the draft survives.
 */
import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo (same as the other DOM harnesses).
import { JSDOM } from "jsdom";

import { CronPanel } from "../src/ui/CronPanel.tsx";
import { CronStore, createMemoryCronPersistence } from "../src/cron/schedules.ts";

const T0 = Date.UTC(2026, 11, 22, 12, 0, 0);

interface Dom {
  win: any;
  cleanup: () => void;
}

function installDom(): Dom {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8767/",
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
      configurable: true,
      writable: true,
      value: key === "window" ? win : win[key],
    });
  }
  const previousAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return {
    win,
    cleanup: () => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = previousAct;
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

const tick = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("VERIFY53 cron create failure renders an alert, keeps the draft, and emits no unhandled rejection", async () => {
  const dom = installDom();
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => {
    rejections.push(reason);
  };
  process.on("unhandledRejection", onRejection);
  try {
    const react = await import("react");
    const client = await import("react-dom/client");
    const store = await CronStore.open({ persistence: createMemoryCronPersistence(), now: () => T0 });
    const container = dom.win.document.createElement("div");
    dom.win.document.body.appendChild(container);
    const root = client.createRoot(container);

    await react.act(async () => {
      root.render(
        react.createElement(CronPanel, {
          store,
          now: T0,
          onCreate: async (input: { cron: string; brief: string; title?: string }) => {
            // Production wiring: the store is the validator and throws.
            await store.create(input);
          },
        }),
      );
      await tick(60);
    });

    const setInput = async (element: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(dom.win.HTMLInputElement.prototype, "value")?.set;
      await react.act(async () => {
        setter?.call(element, value);
        element.dispatchEvent(new dom.win.Event("input", { bubbles: true }));
      });
    };

    const cronInput = dom.win.document.querySelector('input[aria-label="cron expression"]') as HTMLInputElement | null;
    const briefInput = dom.win.document.querySelector('input[aria-label="task brief"]') as HTMLInputElement | null;
    const form = dom.win.document.querySelector('[data-testid="cron-form"]') as HTMLFormElement | null;
    assert.ok(cronInput && briefInput && form, "cron form controls must render");

    await setInput(cronInput, "not a cron");
    await setInput(briefInput, "check CI");
    await react.act(async () => {
      form.dispatchEvent(new dom.win.Event("submit", { bubbles: true, cancelable: true }));
      await tick(80);
    });
    await tick(80);

    const alert = dom.win.document.querySelector('[data-testid="cron-create-error"]');
    assert.ok(alert, "invalid cron must show an inline error instead of failing silently");
    assert.match(alert.textContent ?? "", /5 个字段|cron/i);
    assert.equal(store.list().length, 0, "a failed create must not add a schedule");
    assert.equal(briefInput.value, "check CI", "the brief must survive so the user can fix the cron");
    assert.deepEqual(rejections, [], "the create rejection must be handled");

    await react.act(async () => {
      root.unmount();
    });
  } finally {
    process.off("unhandledRejection", onRejection);
    dom.cleanup();
  }
});
