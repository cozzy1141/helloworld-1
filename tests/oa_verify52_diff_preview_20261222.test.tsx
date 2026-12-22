/**
 * OA-VERIFY52-DIFF-PREVIEW decisions settle the pending list.
 *
 * Covers the uncovered DiffPreview accept/reject -> apply host wiring:
 *   1. Rejecting one proposed file and applying the accepted one must land
 *      only the accepted bytes and clear BOTH decisions from the pending
 *      preview (a rejected proposal must not linger in services.proposedChanges
 *      or the rendered diff list after the user finalized the decision).
 *   2. A proposal pushed while the accepted write is still in flight is newer
 *      than the snapshot the user decided on and must stay pending.
 */
import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo (same as the other DOM harnesses).
import { JSDOM } from "jsdom";
import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";
import { MemoryBackend, MemoryStorage } from "../src/vfs/adapters.ts";
import { createVfs, type Vfs } from "../src/vfs/vfs.ts";
import type { FileChange } from "../src/ui/DiffPreview.tsx";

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

function memoryVfs(): Vfs {
  return createVfs(new MemoryBackend(new MemoryStorage()));
}

async function mountShell(dom: Dom, services: Awaited<ReturnType<typeof createWave3Services>>) {
  const react = await import("react");
  const client = await import("react-dom/client");
  const container = dom.win.document.createElement("div");
  dom.win.document.body.appendChild(container);
  const root = client.createRoot(container);
  await react.act(async () => {
    root.render(react.createElement(Wave3App, { services, devMode: true }));
    await tick(60);
  });
  const click = async (selector: string) => {
    const el = dom.win.document.querySelector(selector);
    assert.ok(el, `missing clickable ${selector}`);
    await react.act(async () => {
      el.dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
      await tick(40);
    });
  };
  const unmount = async () => {
    await react.act(async () => {
      root.unmount();
      await tick(5);
    });
    services.ticker.stop();
    if (container.parentNode) container.parentNode.removeChild(container);
  };
  return { click, unmount };
}

test("VERIFY52 rejected proposal is cleared with the accepted apply, never landed", async () => {
  const dom = installDom();
  try {
    const vfs = memoryVfs();
    await vfs.write("reject.md", "old reject\n", { createParents: true });
    const seeded: FileChange[] = [
      { path: "apply.md", oldText: "", newText: "accepted bytes\n" },
      { path: "reject.md", oldText: "old reject\n", newText: "should not land\n" },
    ];
    const services = await createWave3Services({ vfs, proposedChanges: seeded });
    const { click, unmount } = await mountShell(dom, services);
    try {
      const previewBefore = dom.win.document.querySelector('[data-testid="diff-preview"]');
      assert.ok(previewBefore, "DiffPreview must be mounted in dev mode");
      assert.equal(previewBefore.querySelectorAll('[data-testid="diff-file"]').length, 2);

      await click('[data-testid="diff-file"][data-path="reject.md"] [data-testid="diff-reject"]');
      assert.match(
        dom.win.document.querySelector('[data-testid="diff-file"][data-path="reject.md"] [data-testid="diff-status"]')?.textContent ?? "",
        /rejected/,
      );
      await click('[data-testid="diff-apply"]');

      assert.equal(await vfs.read("apply.md"), "accepted bytes\n", "accepted file must land");
      assert.equal(await vfs.read("reject.md"), "old reject\n", "rejected file bytes must stay untouched");
      assert.deepEqual(services.proposedChanges, [], "both accepted and rejected decisions must leave the pending list");
      const previewAfter = dom.win.document.querySelector('[data-testid="diff-preview"]');
      assert.ok(previewAfter, "DiffPreview stays mounted");
      assert.equal(previewAfter.querySelectorAll('[data-testid="diff-file"]').length, 0, "no resolved file remains listed");
      assert.match(previewAfter.textContent ?? "", /暂无改动/);
      assert.match(services.terminal.text(), /已落盘 1 个文件/);
    } finally {
      await unmount();
    }
  } finally {
    dom.cleanup();
  }
});

test("VERIFY52 proposal added while apply is in flight stays pending", async () => {
  const dom = installDom();
  try {
    const base = memoryVfs();
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let firstWrite = true;
    const slowVfs = new Proxy(base, {
      get(target, prop) {
        if (prop === "write") {
          return async (...args: Parameters<Vfs["write"]>) => {
            if (firstWrite) {
              firstWrite = false;
              await writeGate;
            }
            return target.write(...args);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Vfs;
    const services = await createWave3Services({
      vfs: slowVfs,
      proposedChanges: [{ path: "first.md", oldText: "", newText: "first\n" }],
    });
    const { click, unmount } = await mountShell(dom, services);
    try {
      await click('[data-testid="diff-apply"]');
      assert.equal(await base.exists("/workspace/first.md"), false, "write is still gated in flight");
      const late: FileChange = { path: "late.md", oldText: "", newText: "late\n" };
      services.proposedChanges.push(late);
      releaseWrite();
      await tick(60);
      assert.equal(await base.read("first.md"), "first\n");
      assert.deepEqual(services.proposedChanges, [late], "only the pre-decision snapshot is cleared");
    } finally {
      await unmount();
    }
  } finally {
    dom.cleanup();
  }
});
