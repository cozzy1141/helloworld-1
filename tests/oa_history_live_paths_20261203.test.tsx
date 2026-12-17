/**
 * OA-HISTORY-SLICE — real-DOM acceptance for the three user-facing paths.
 *
 * Not a unit test: this mounts the actual `Wave3App` in jsdom, uses jsdom's real
 * `localStorage` as the persistence layer (this environment has no IndexedDB, so
 * `resolveHistoryBackend()` takes the documented localStorage fallback — the
 * same code path a privacy-mode browser takes), and drives the real buttons.
 *
 * Sessions are seeded through the real `SessionHistoryStore` + real
 * `SessionManager` JSONL, then the shell is mounted with the synchronous mirror
 * deliberately wiped. That is the exact failure the old entry points could not
 * survive, and it exercises all three acceptance paths:
 *
 *   1. list    — the sidebar shows sessions that exist only in the history layer;
 *   2. restore — clicking such a durable-only row opens that session (old code
 *                returned silently because `sessionStore.get(id)` was undefined),
 *                and so does the last-active-id auto-restore on mount;
 *   3. delete  — the × removes the row *and* the history payload key, and the
 *                session does not reappear after a simulated reload.
 *
 * The secret-surface test asserts against the raw localStorage bytes.
 */

import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo (same as the existing DOM harness).
import { JSDOM } from "jsdom";

import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";
import { SessionStore, SESSION_STORE_KEY, ACTIVE_SESSION_KEY } from "../src/app/sessionStore.ts";
import { HISTORY_KEY_PREFIX, HISTORY_INDEX_KEY, createSessionHistory } from "../src/app/session-history.ts";
import { SessionManager } from "../src/session/manager.ts";
import {
  MemorySecretSink,
  configureSecretSink,
  mcpAuthHeaderSecretKey,
  resetSecretSink,
  SETTINGS_CREDENTIAL_KEY,
} from "../src/execution/secret-sink.ts";
import { activeSecretValues } from "../src/execution/secret-redaction.ts";

interface Dom {
  win: any;
  cleanup: () => void;
}

function installDom(): Dom {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  // jsdom has no layout: `focus()` triggers React's input polyfill, which calls
  // the non-existent `attachEvent` on the active element and throws inside a
  // timer. The shell focuses the composer after "new task"; neutralise it.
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

function realJsonl(id: string, texts: string[]): string {
  const manager = SessionManager.inMemory({ systemPrompt: "", header: { opencodeSessionId: id } });
  manager.append({
    type: "custom",
    id: `${id}-c0`,
    parentId: null,
    customType: "session.created",
    data: { sessionId: id },
    timestamp: "2026-12-03T00:00:00.000Z",
  } as never);
  texts.forEach((text, index) => {
    manager.append({
      type: "message",
      id: `${id}-m${index}`,
      parentId: null,
      timestamp: "2026-12-03T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text }] },
    } as never);
  });
  return manager.toJsonl();
}

function recentRows(win: any): Array<{ id: string; title: string; index: number; active: boolean }> {
  return Array.from(win.document.querySelectorAll('[data-testid^="recent-task-"]') as Element[]).map((node) => ({
    id: node.getAttribute("data-session-id") ?? "",
    title: node.textContent ?? "",
    index: Number((node.getAttribute("data-testid") ?? "").replace("recent-task-", "")),
    active: node.getAttribute("data-active") === "true",
  }));
}

/**
 * Durable (history-layer) rows only. The wave3 shell registers the current
 * boot session in the recents list on mount (so the sidebar can never claim
 * "no sessions" while the main pane holds one); that session is flagged
 * data-active and is not part of the durable history layer this test asserts on.
 */
function durableRows(win: any) {
  return recentRows(win).filter((row) => !row.active);
}

function historyKeys(win: any): string[] {
  const out: string[] = [];
  for (let index = 0; index < win.localStorage.length; index += 1) {
    const key = win.localStorage.key(index);
    if (key && key.startsWith(HISTORY_KEY_PREFIX)) out.push(key);
  }
  return out.sort();
}

/** Mount/reload harness: a fresh React root per "reload", shared localStorage. */
async function shell(dom: Dom) {
  const react = await import("react");
  const client = await import("react-dom/client");
  let services = await createWave3Services();
  let root: any = undefined;
  let container: any = undefined;

  const mount = async () => {
    container = dom.win.document.createElement("div");
    dom.win.document.body.appendChild(container);
    root = client.createRoot(container);
    await react.act(async () => {
      // OA-HIDE-DEBUG: header 的 session ID 与侧栏会话树默认不渲染，
      // 本用例要观察它们，显式打开开发者模式。
      root.render(react.createElement(Wave3App, { services, devMode: true }));
      await tick(60);
    });
  };
  const reload = async () => {
    await unmount();
    services = await createWave3Services();
    await mount();
  };
  const unmount = async () => {
    if (root) {
      await react.act(async () => {
        root.unmount();
        await tick(5);
      });
    }
    services.ticker.stop();
    root = undefined;
    if (container?.parentNode) container.parentNode.removeChild(container);
    container = undefined;
  };
  const click = async (selector: string) => {
    const node = dom.win.document.querySelector(selector);
    assert.ok(node, `control exists: ${selector}`);
    await react.act(async () => {
      node.dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
      await tick(80);
    });
  };
  return { mount, reload, unmount, click, react };
}

test("real DOM: list / restore / delete work against the history layer when the mirror was wiped", async () => {
  const dom = installDom();
  try {
    // Seed two real sessions durably, then wipe the mirror: the sidebar can now
    // only be correct if list/restore/delete actually read the history layer.
    const history = createSessionHistory();
    const jsonlA = realJsonl("hist-a", ["甲会话的内容"]);
    const jsonlB = realJsonl("hist-b", ["乙会话的内容"]);
    assert.equal((await history.save({ id: "hist-a", opencodeSessionId: "hist-a", title: "会话 甲", updatedAt: 1_700_000_000_000, jsonl: jsonlA })).stored, true);
    assert.equal((await history.save({ id: "hist-b", opencodeSessionId: "hist-b", title: "会话 乙", updatedAt: 1_700_000_100_000, jsonl: jsonlB })).stored, true);
    dom.win.localStorage.removeItem(SESSION_STORE_KEY);
    dom.win.localStorage.removeItem(ACTIVE_SESSION_KEY);
    assert.equal(dom.win.localStorage.getItem(SESSION_STORE_KEY), null, "precondition: mirror wiped");
    assert.deepEqual(historyKeys(dom.win), [`${HISTORY_KEY_PREFIX}hist-a`, `${HISTORY_KEY_PREFIX}hist-b`]);

    const app = await shell(dom);
    try {
      await app.mount();

      /* 1. list — rows exist although the mirror was empty */
      const listed = recentRows(dom.win);
      assert.deepEqual(durableRows(dom.win).map((row) => row.id), ["hist-b", "hist-a"], "durable sessions listed, newest first");
      assert.equal(dom.win.document.querySelector('[data-testid="recent-empty"]'), null);

      /* 2. restore — click the durable-only row, it really opens */
      assert.ok(dom.win.document.querySelector('[data-testid="empty-state"]'), "fresh shell starts empty");
      const rowA = listed.find((row) => row.id === "hist-a")!;
      await app.click(`[data-testid="recent-task-${rowA.index}"]`);
      const subtitle = dom.win.document.querySelector('[data-testid="active-session-id"]')?.textContent ?? "";
      assert.ok(subtitle.includes("hist-a".slice(0, 8)), `restore opened hist-a, saw "${subtitle}"`);
      assert.equal(dom.win.document.querySelector('[data-testid="empty-state"]'), null, "restored session is not an empty shell");
      const treeTypes = Array.from(dom.win.document.querySelectorAll('[data-testid="tree-node"]') as Element[]).map((node) =>
        node.getAttribute("data-type"),
      );
      assert.ok(treeTypes.includes("custom"), "restored session.created entry is rendered");
      assert.ok(new SessionStore(dom.win.localStorage).get("hist-a"), "restored record mirrored back for sync readers");

      /* 2b. auto-restore of the last active id from the durable layer */
      dom.win.localStorage.removeItem(SESSION_STORE_KEY);
      dom.win.localStorage.setItem(ACTIVE_SESSION_KEY, "hist-a");
      const historyB = createSessionHistory();
      assert.ok(historyB.durable, "history layer is durable in this environment");
      await app.reload();
      const autoSubtitle = dom.win.document.querySelector('[data-testid="active-session-id"]')?.textContent ?? "";
      assert.ok(autoSubtitle.includes("hist-a".slice(0, 8)), "mount reopens the durable last-active session");
      assert.equal(dom.win.document.querySelector('[data-testid="empty-state"]'), null);

      /* 3. delete — row + payload go, and stay gone after reload */
      const victim = recentRows(dom.win).find((row) => row.id === "hist-b")!;
      const victimKey = `${HISTORY_KEY_PREFIX}hist-b`;
      assert.ok(dom.win.localStorage.getItem(victimKey), "precondition: payload exists");
      await app.click(`[data-testid="recent-delete-${victim.index}"]`);
      assert.equal(recentRows(dom.win).some((row) => row.id === "hist-b"), true, "first click asks for confirmation");
      await app.click(`[data-testid="recent-delete-confirm-${victim.index}"]`);
      assert.equal(recentRows(dom.win).some((row) => row.id === "hist-b"), false, "row disappears");
      assert.equal(dom.win.localStorage.getItem(victimKey), null, "payload really deleted");
      const index = JSON.parse(dom.win.localStorage.getItem(HISTORY_INDEX_KEY) ?? "[]") as Array<{ id: string }>;
      assert.equal(index.some((entry) => entry.id === "hist-b"), false, "index no longer references it");

      dom.win.localStorage.removeItem(SESSION_STORE_KEY);
      dom.win.localStorage.removeItem(ACTIVE_SESSION_KEY);
      await app.reload();
      assert.equal(recentRows(dom.win).some((row) => row.id === "hist-b"), false, "deleted session does not resurrect");
      assert.equal(historyKeys(dom.win).includes(victimKey), false);
      assert.deepEqual(durableRows(dom.win).map((row) => row.id), ["hist-a"], "the untouched session survived");
    } finally {
      await app.unmount();
    }
  } finally {
    dom.cleanup();
  }
});

test("real DOM + storage bytes: no plaintext provider/MCP secret in any persistent value", async () => {
  const dom = installDom();
  resetSecretSink();
  const sink = new MemorySecretSink();
  const restoreSink = configureSecretSink(sink);
  const apiKey = "sk-live-7c1e3a5b9d0f2e4a6c8b";
  const mcpHeader = "Bearer mcp-live-2a4c6e8f0b1d3f5a7c9e";
  try {
    sink.put(SETTINGS_CREDENTIAL_KEY, apiKey);
    sink.put(mcpAuthHeaderSecretKey("srvL", "authorization"), mcpHeader);
    assert.ok(activeSecretValues().length >= 2, "sink is the live whitelist");

    // A real transcript that echoes both secrets, persisted through the real
    // history store with the same whitelist the shell passes on every save.
    const manager = SessionManager.inMemory({ systemPrompt: "", header: { opencodeSessionId: "leak-session" } });
    manager.append({
      type: "custom",
      id: "leak-c0",
      parentId: null,
      customType: "session.created",
      data: { sessionId: "leak-session" },
      timestamp: "2026-12-03T00:00:00.000Z",
    } as never);
    [`provider key ${apiKey}`, `mcp auth ${mcpHeader}`].forEach((text, index) => {
      manager.append({
        type: "message",
        id: `leak-m${index}`,
        parentId: null,
        timestamp: "2026-12-03T00:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text }] },
      } as never);
    });
    const saved = await createSessionHistory().save(
      { id: "leak-session", opencodeSessionId: "leak-session", title: "带密钥的会话", updatedAt: Date.now(), jsonl: manager.toJsonl() },
      { secrets: activeSecretValues() },
    );
    assert.equal(saved.stored, true);
    assert.equal(saved.redacted, true, "the save really had to redact something");
    assert.equal(dom.win.localStorage.getItem(`${HISTORY_KEY_PREFIX}leak-session`)?.includes(apiKey), false);

    const app = await shell(dom);
    try {
      await app.mount();
      assert.ok(
        recentRows(dom.win).some((row) => row.id === "leak-session"),
        "the redacted session is still a real, listable session",
      );
      await app.click('[data-testid="recent-task-0"]');
      const surfaces: string[] = [];
      for (let index = 0; index < dom.win.localStorage.length; index += 1) {
        const key = dom.win.localStorage.key(index);
        if (!key) continue;
        surfaces.push(key, dom.win.localStorage.getItem(key) ?? "");
      }
      surfaces.push(dom.win.document.body.textContent ?? "");
      const raw = surfaces.join("\n");
      assert.ok(raw.includes(HISTORY_KEY_PREFIX), "history payloads are present in storage");
      for (const secret of [apiKey, mcpHeader]) {
        assert.equal(raw.includes(secret), false, "plaintext secret found in persistent storage / DOM after restore");
      }
    } finally {
      await app.unmount();
    }
  } finally {
    restoreSink();
    resetSecretSink();
    dom.cleanup();
  }
});
