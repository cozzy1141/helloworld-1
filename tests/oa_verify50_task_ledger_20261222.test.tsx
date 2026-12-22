/**
 * OA-VERIFY50-TASK-LEDGER — real-DOM guard for the shell TaskPanel wiring.
 *
 * Covers the previously unverified task-ledger surface at the composition
 * boundary (real `Wave3App` + jsdom localStorage, no persistence stubbing):
 *   1. Tasks seeded in `oa.tasks.v1` survive `createWave3Services()` and a
 *      full unmount/remount reload; a newly created task writes back to
 *      localStorage and reappears in `TaskPanel`.
 *   2. The latest compaction entry on the active branch is passed to
 *      `TaskPanel` as `summary`, so Progress/store drift is visible in the UI.
 */
import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo (same as the other DOM harnesses).
import { JSDOM } from "jsdom";
import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";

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

async function mountShell(dom: Dom) {
  const react = await import("react");
  const client = await import("react-dom/client");
  const services = await createWave3Services();
  const container = dom.win.document.createElement("div");
  dom.win.document.body.appendChild(container);
  const root = client.createRoot(container);
  await react.act(async () => {
    root.render(react.createElement(Wave3App, { services, devMode: true }));
    await tick(60);
  });
  const unmount = async () => {
    await react.act(async () => {
      root.unmount();
      await tick(5);
    });
    services.ticker.stop();
    if (container.parentNode) container.parentNode.removeChild(container);
  };
  return { services, unmount };
}

function taskPanel(win: any): Element {
  const panel = win.document.querySelector('section[aria-label="任务账本"]');
  assert.ok(panel, "TaskPanel section must be mounted in dev mode");
  return panel;
}

test("VERIFY50 task ledger: localStorage tasks load and survive a shell reload", async () => {
  const dom = installDom();
  try {
    const now = Date.now();
    dom.win.localStorage.setItem("oa.tasks.v1", JSON.stringify({
      version: 1,
      updatedAt: now,
      tasks: [{
        id: "task-seeded",
        title: "持久化任务",
        goal: "reload keeps it",
        status: "in-progress",
        acceptance: [{ id: "ac-1", text: "survives reload", done: false }],
        parentId: null,
        blockedBy: [],
        sessionIds: [],
        compactionEntryIds: [],
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      }],
    }));

    const first = await mountShell(dom);
    try {
      assert.match(taskPanel(dom.win).textContent ?? "", /持久化任务/, "seeded task must render from localStorage");
      assert.match(taskPanel(dom.win).textContent ?? "", /0\/1 已完成/, "seed progress must render");
      await (await import("react")).act(async () => {
        await first.services.taskStore.create({ title: "刷新后仍在" });
        await first.services.taskStore.flush();
      });
      assert.match(
        dom.win.localStorage.getItem("oa.tasks.v1") ?? "",
        /刷新后仍在/,
        "new task must be written through to localStorage",
      );
    } finally {
      await first.unmount();
    }

    const second = await mountShell(dom);
    try {
      const text = taskPanel(dom.win).textContent ?? "";
      assert.match(text, /持久化任务/, "seeded task survives a fresh services boot");
      assert.match(text, /刷新后仍在/, "task created before reload survives a fresh services boot");
      assert.match(text, /0\/2 已完成/, "reloaded progress reflects both persisted tasks");
    } finally {
      await second.unmount();
    }
  } finally {
    dom.cleanup();
  }
});

test("VERIFY50 task ledger: latest compaction summary is passed to TaskPanel", async () => {
  const dom = installDom();
  try {
    const services = await createWave3Services();
    try {
      const summary = ["## Progress", "### Done", "- [x] 未完成任务"].join("\n");
      services.manager.append({
        type: "compaction",
        id: "compaction-verify50",
        parentId: null,
        timestamp: new Date().toISOString(),
        summary,
        firstKeptEntryId: "",
        tokensBefore: 128,
      });
      await services.taskStore.create({ title: "未完成任务" });
      await services.taskStore.flush();

      const react = await import("react");
      const client = await import("react-dom/client");
      const container = dom.win.document.createElement("div");
      dom.win.document.body.appendChild(container);
      const root = client.createRoot(container);
      try {
        await react.act(async () => {
          root.render(react.createElement(Wave3App, { services, devMode: true }));
          await tick(60);
        });
        const text = taskPanel(dom.win).textContent ?? "";
        assert.match(
          text,
          /1 task\(s\) disagree with the summary Progress section/,
          "TaskPanel must surface Progress/store drift from the latest compaction entry",
        );
        assert.match(text, /未完成任务/, "the drifting task title must be named");
      } finally {
        await react.act(async () => {
          root.unmount();
          await tick(5);
        });
        if (container.parentNode) container.parentNode.removeChild(container);
      }
    } finally {
      services.ticker.stop();
    }
  } finally {
    dom.cleanup();
  }
});
