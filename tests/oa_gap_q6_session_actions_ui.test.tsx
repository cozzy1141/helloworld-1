/**
 * OA-GAP-Q6 UI acceptance:
 *  - SessionTree without callbacks stays pure display (no action buttons);
 *    with callbacks every row can navigate and every non-leaf row can fork.
 *  - Wave3App (SSR) mounts the import controls + tree actions and the
 *    per-session export button surface.
 *  - Wave3App (jsdom, real clicks): navigate rewinds the visible transcript,
 *    fork stamps a branch boundary, row-export downloads the live JSONL,
 *    bad-file import shows a structured sidebar error without touching the
 *    current session, and a good import opens as a new session.
 */

import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo (same as the existing DOM harness).
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";

import { SessionTree } from "../src/ui/SessionTree.tsx";
import { SessionManager } from "../src/session/manager.ts";
import { parseSessionImport, serializeSessionExport } from "../src/session/sessionActions.ts";
import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";
import { SessionStore, SESSION_STORE_KEY } from "../src/app/sessionStore.ts";

function user(text: string) {
  return { role: "user", content: [{ type: "text", text }], timestamp: "2026-12-06T00:00:00.000Z" };
}
function assistant(text: string) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: "2026-12-06T00:00:00.000Z" };
}

function scenario() {
  const manager = SessionManager.inMemory({ systemPrompt: "SYS", header: { opencodeSessionId: "q6-ui-sess" } });
  const e1 = manager.appendMessage(user("u1-第一问Q6"));
  const e2 = manager.appendMessage(assistant("a1-第一答Q6"));
  const e3 = manager.appendMessage(user("u2-第二问Q6不应残留"));
  const e4 = manager.appendMessage(assistant("a2-第二答Q6不应残留"));
  return { manager, e1, e2, e3, e4 };
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

test("Q6-UI1 SessionTree without callbacks renders no action buttons", () => {
  const { manager } = scenario();
  const html = renderToStaticMarkup(<SessionTree manager={manager} showIds />);
  assert.doesNotMatch(html, /tree-navigate/);
  assert.doesNotMatch(html, /tree-fork/);
  assert.match(html, /data-testid="session-tree"/);
});

test("Q6-UI2 SessionTree with callbacks: navigate everywhere, fork off-leaf only", () => {
  const { manager, e1, e4 } = scenario();
  const html = renderToStaticMarkup(
    <SessionTree manager={manager} showIds onNavigate={() => {}} onFork={() => {}} />,
  );
  assert.equal(countOccurrences(html, 'data-testid="tree-navigate"'), 4);
  assert.equal(countOccurrences(html, 'data-testid="tree-fork"'), 3);
  assert.match(html, new RegExp(`data-testid="tree-fork" data-entry-id="${e1.id}"`));
  assert.doesNotMatch(html, new RegExp(`data-testid="tree-fork" data-entry-id="${e4.id}"`));
  // The leaf row's navigate button is disabled (already there).
  assert.match(html, new RegExp(`data-testid="tree-navigate" data-entry-id="${e4.id}"[^>]*disabled`));
});

test("Q6-UI3 Wave3App SSR mounts import controls and tree actions", async () => {
  const services = await createWave3Services();
  const { e2 } = scenario();
  services.manager.appendMessage(user("u1-第一问Q6"));
  services.manager.appendMessage(assistant("a1-第一答Q6"));
  void e2;
  // OA-HIDE-DEBUG: 会话树 / JSONL 导入导出默认收在开发者模式里，这里显式打开。
  const html = renderToStaticMarkup(<Wave3App services={services} devMode />);
  assert.match(html, /data-testid="session-import"/);
  assert.match(html, /导入会话 JSONL/);
  assert.match(html, /data-testid="session-import-input"/);
  assert.match(html, /data-testid="tree-navigate"/);
  assert.match(html, /data-testid="tree-fork"/);
  assert.match(html, /u1-第一问Q6/);
  services.ticker.stop();
});

// ---------------------------------------------------------------------------
// jsdom real-DOM walk
// ---------------------------------------------------------------------------

interface Dom {
  win: any;
  cleanup: () => void;
}

function installDom(): Dom {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  win.HTMLElement.prototype.focus = function focus(): void {};
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of ["window", "document", "Node", "Event", "MouseEvent", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLButtonElement", "navigator", "localStorage", "FileReader"]) {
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

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await tick(30);
}

test("Q6-UI4 real DOM: navigate/fork/export/import against the live shell", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = await import("react-dom/client");
  const services = await createWave3Services();
  const { manager, e1, e2 } = scenario();
  // Rebind the seeded transcript onto the services manager the shell renders.
  for (const entry of manager.entries) services.manager.append(entry);
  const title = "Q6真DOM会话";
  const seedStore = new SessionStore(dom.win.localStorage);
  seedStore.save({
    id: services.opencodeSessionId,
    opencodeSessionId: services.opencodeSessionId,
    title,
    updatedAt: Date.now(),
    jsonl: serializeSessionExport(services.manager, { title }),
  });

  const container = dom.win.document.createElement("div");
  dom.win.document.body.appendChild(container);
  const root = client.createRoot(container);
  const click = async (selector: string) => {
    const node = dom.win.document.querySelector(selector);
    assert.ok(node, `control exists: ${selector}`);
    await react.act(async () => {
      node.dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
      await tick(80);
    });
  };
  const pageText = () => container.textContent ?? "";
  // Transcript assertions scope to the message list: the tree keeps showing
  // every entry's preview (including abandoned branches) by design.
  const messageListText = () => dom.win.document.querySelector('[data-testid="message-list"]')?.textContent ?? "";

  try {
    await react.act(async () => {
      // OA-HIDE-DEBUG: 树/导出/导入入口默认不渲染，本用例显式开启开发者模式。
      root.render(react.createElement(Wave3App, { services, devMode: true }));
      await tick(120);
    });

    // Sidebar row + export/import surfaces are real, mounted controls.
    assert.ok(dom.win.document.querySelector('[data-testid="recent-export-0"]'), "export row button missing");
    assert.ok(dom.win.document.querySelector('[data-testid="session-import"]'), "import button missing");
    assert.match(messageListText(), /第二答Q6不应残留/);

    // Navigate to e2: leaf moves; visible transcript rewinds to that prefix.
    await click(`[data-testid="tree-navigate"][data-entry-id="${e2.id}"]`);
    assert.equal(services.manager.leafId, e2.id);
    assert.match(messageListText(), /第一答Q6/);
    assert.doesNotMatch(messageListText(), /第二答Q6不应残留/);
    assert.doesNotMatch(messageListText(), /第二问Q6不应残留/);

    // Fork at e1: branch_summary boundary becomes the leaf; appended entry
    // count grows by exactly one and the summary renders in the tree.
    const entriesBeforeFork = services.manager.entries.length;
    await click(`[data-testid="tree-fork"][data-entry-id="${e1.id}"]`);
    assert.equal(services.manager.entries.length, entriesBeforeFork + 1);
    assert.equal(services.manager.entries[services.manager.entries.length - 1].type, "branch_summary");
    assert.match(pageText(), /tree-summary|分支摘要/);
    await flush(2);

    // Row export: capture the Blob instead of navigating jsdom away.
    const captured: { blob?: Blob; filename?: string } = {};
    const urlGlobal = globalThis as { URL: typeof URL };
    const originalCreate = urlGlobal.URL.createObjectURL;
    const originalRevoke = urlGlobal.URL.revokeObjectURL;
    const anchorProto = dom.win.HTMLAnchorElement.prototype;
    const originalAnchorClick = anchorProto.click;
    urlGlobal.URL.createObjectURL = (blob: Blob) => {
      captured.blob = blob;
      return "blob:q6-captured";
    };
    urlGlobal.URL.revokeObjectURL = () => {};
    anchorProto.click = function click(this: any) {
      captured.filename = this.download;
    };
    try {
      await click('[data-testid="recent-export-0"]');
    } finally {
      urlGlobal.URL.createObjectURL = originalCreate;
      urlGlobal.URL.revokeObjectURL = originalRevoke;
      anchorProto.click = originalAnchorClick;
    }
    assert.equal(captured.filename, `${title}.jsonl`);
    assert.ok(captured.blob, "export produced no Blob");
    const exportedText = await captured.blob!.text();
    const reparsed = parseSessionImport(exportedText, "SYS");
    assert.equal(reparsed.ok, true);
    if (reparsed.ok) {
      assert.equal(reparsed.entries, services.manager.entries.length);
      assert.equal(reparsed.leafId, services.manager.leafId, "exported leaf must be the fork boundary, not the abandoned tip");
      assert.equal(reparsed.title, title);
    }

    // Bad import: structured sidebar error; active session id + leaf unchanged.
    const activeBefore = dom.win.document.querySelector('[data-testid="active-session-id"]')?.textContent;
    const leafBeforeBadImport = services.manager.leafId;
    const dispatchFile = async (content: string, name: string) => {
      const input = dom.win.document.querySelector('[data-testid="session-import-input"]');
      assert.ok(input, "import input missing");
      const file = new dom.win.File([content], name, { type: "text/plain" });
      Object.defineProperty(input, "files", { configurable: true, value: [file] });
      await react.act(async () => {
        input.dispatchEvent(new dom.win.Event("change", { bubbles: true }));
        input.dispatchEvent(new dom.win.Event("input", { bubbles: true }));
        await tick(200);
      });
      await flush(10);
    };
    await dispatchFile("这不是JSONL\n{坏掉的", "bad.jsonl");
    const importErrorNode = dom.win.document.querySelector('[data-testid="session-import-error"]');
    assert.ok(importErrorNode, "bad import must surface a sidebar error");
    assert.match(importErrorNode.textContent ?? "", /导入失败/);
    assert.equal(dom.win.document.querySelector('[data-testid="active-session-id"]')?.textContent, activeBefore);
    assert.equal(services.manager.leafId, leafBeforeBadImport);

    // Good import: opens as a new stored session carrying the marker text.
    const other = SessionManager.inMemory({ systemPrompt: "SYS", header: { opencodeSessionId: "q6-import-target" } });
    other.appendMessage(user("导入标记文本Q6导入成功"));
    const goodText = serializeSessionExport(other, { title: "导入来的会话Q6" });
    await dispatchFile(goodText, "good.jsonl");
    assert.equal(dom.win.document.querySelector('[data-testid="session-import-error"]'), null);
    assert.match(messageListText(), /导入标记文本Q6导入成功/);
    const stored = JSON.parse(dom.win.localStorage.getItem(SESSION_STORE_KEY) ?? "[]") as Array<{ title: string }>;
    assert.ok(stored.some((record) => record.title === "导入来的会话Q6"), "imported session must be stored");
  } finally {
    await react.act(async () => {
      root.unmount();
      await tick(10);
    });
    services.ticker.stop();
    dom.cleanup();
  }
});
