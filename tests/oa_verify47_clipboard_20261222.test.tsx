/**
 * OA-VERIFY47-CLIPBOARD — independent real-DOM guard for copy feedback.
 *
 * Surface: the transcript "复制" button and the fenced-code card copy button.
 * The transcript button used to show "✓ 已复制" unconditionally, even when the
 * Clipboard API was missing or rejected the write. This test mounts the real
 * Wave3App in jsdom and asserts the feedback matches what actually happened.
 */
import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo.
import { JSDOM } from "jsdom";

import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";

interface Dom {
  win: any;
  cleanup: () => void;
}

function installDom(): Dom {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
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

function setClipboard(win: any, value: unknown): void {
  Object.defineProperty(win.navigator, "clipboard", { configurable: true, value });
}

test("copy feedback tells the truth for message and code-card copy", async () => {
  const dom = installDom();
  let services: Awaited<ReturnType<typeof createWave3Services>> | undefined;
  let root: any;
  try {
    const react = await import("react");
    const client = await import("react-dom/client");
    const svc = await createWave3Services();
    services = svc;
    svc.manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "需要复制的原文" }],
      timestamp: new Date().toISOString(),
    });
    svc.manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "代码：\n```js\nconsole.log(1)\n```" }],
      timestamp: new Date().toISOString(),
    });
    const container = dom.win.document.createElement("div");
    dom.win.document.body.appendChild(container);
    root = client.createRoot(container);
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services: svc }));
      await tick(80);
    });

    const clickCopy = async (selector: string): Promise<any> => {
      const button = dom.win.document.querySelector(selector);
      assert.ok(button, `copy button exists: ${selector}`);
      await react.act(async () => {
        button.click();
        await tick(50);
      });
      return button;
    };

    // 1. Clipboard write rejects -> never claim success.
    const written: string[] = [];
    setClipboard(dom.win, {
      writeText: async (text: string) => {
        written.push(text);
        throw new Error("clipboard denied");
      },
    });
    let button = await clickCopy('[data-testid^="message-copy-"]');
    assert.deepEqual(written, ["需要复制的原文"], "the exact message text is attempted");
    assert.notEqual(button.textContent, "✓ 已复制", "must not claim success after a rejected write");
    assert.equal(button.textContent, "复制失败");

    // 2. Clipboard API missing -> same honest failure.
    setClipboard(dom.win, undefined);
    button = await clickCopy('[data-testid^="message-copy-"]');
    assert.notEqual(button.textContent, "✓ 已复制", "must not claim success without a clipboard");
    assert.equal(button.textContent, "复制失败");

    // 3. Success is shown only after the write resolves.
    const writtenOk: string[] = [];
    setClipboard(dom.win, {
      writeText: async (text: string) => {
        writtenOk.push(text);
      },
    });
    button = await clickCopy('[data-testid^="message-copy-"]');
    assert.deepEqual(writtenOk, ["需要复制的原文"]);
    assert.equal(button.textContent, "✓ 已复制");

    // 4. Code card keeps its own honest failure feedback.
    setClipboard(dom.win, {
      writeText: async () => {
        throw new Error("clipboard denied");
      },
    });
    button = await clickCopy('[data-testid="code-copy"]');
    assert.equal(button.textContent, "复制失败");
  } finally {
    if (root) {
      await import("react").then(async (react) => {
        await react.act(async () => {
          root.unmount();
          await tick(5);
        });
      }).catch(() => {});
    }
    services?.ticker.stop();
    // Let the component's 1600ms feedback timers fire before the jsdom globals go away.
    await tick(1700);
    dom.cleanup();
  }
});
