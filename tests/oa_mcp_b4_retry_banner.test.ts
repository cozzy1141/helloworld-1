/**
 * OA MCP B4 — write-failure banner must clear on a successful retry
 * (red-first regression, 2026-12-03).
 *
 * Source of record: `reports/oa-rebuild-verify-20261203.md` §B4 on
 * `verify/oa-rebuild-20261203` @487fb2e (OA-REBUILD-VERIFY-FAIL):
 *
 *   save → `mcp-config-write-error` appears (data-code=STORAGE_WRITE_FAILED,
 *   role=alert, retry button) → storage recovers → click “重试保存” → the bytes
 *   DO land (`oa.mcp.servers.v1` written, `getWriteState()` = undefined) but
 *   the banner stays in the DOM until some unrelated re-render. Root cause:
 *   `McpToolRegistry.retryWriteConfig()` returned the store verdict without
 *   notifying the registry's own subscribers, and `McpServerConfig` renders via
 *   `useSyncExternalStore(registry.subscribe, registry.getSnapshot)`.
 *
 * Both cases run the REAL component against REAL stores in a live jsdom React
 * root — a static re-render would silently "fix" the stale banner and could not
 * see this bug. Assertions use scalars / node presence only (never deep node
 * identity dumps) to stay inside the cgroup budget.
 *
 * Case 1 (fix proof)  : fail → banner → recover → retry lands → banner gone,
 *                       with `autoConnect` left at its default (true), checked
 *                       again after 1.2s (verify observed “still there at 1s/4s”).
 * Case 2 (A4 no-regression): a retry that fails again keeps the alert with its
 *                       code and retry affordance, and never writes a payload.
 *
 * FAKE placeholders only; no real credential anywhere.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { ReactElement } from "react";

import { McpServerConfig } from "../src/ui/McpServerConfig.tsx";
import { McpToolRegistry } from "../src/app/mcp-registry.ts";
import { MCP_CONFIG_STORAGE_KEY, MCP_WRITE_FAILED_MESSAGE, type McpStorageLike } from "../src/mcp/serverConfig.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

const SERVER_NAME = "b4-probe";
const SERVER_URL = "https://b4.example.test/mcp";

/** Storage that behaves like private mode / a full quota until `throwing=false`. */
class SwitchableStorage implements McpStorageLike {
  throwing = true;
  setItemCalls = 0;
  readonly rows = new Map<string, string>();

  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.setItemCalls += 1;
    if (this.throwing) {
      const error = new Error("QuotaExceededError");
      error.name = "QuotaExceededError";
      throw error;
    }
    this.rows.set(key, value);
  }
  removeItem(key: string): void {
    this.rows.delete(key);
  }
  raw(key = MCP_CONFIG_STORAGE_KEY): string {
    return this.rows.get(key) ?? "";
  }
}

/** Minimal browser-ish environment, same shape as the existing DOM harnesses. */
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

function banner(win: any): Element | null {
  return win.document.querySelector('[data-testid="mcp-config-write-error"]');
}

function retryButton(win: any): HTMLButtonElement | null {
  return win.document.querySelector('[data-testid="mcp-config-write-retry"]');
}

/** No downstream proxy in these tests; autoConnect attempts must fail fast. */
function unreachableFetch(): typeof fetch {
  return async () => {
    throw new Error("worker proxy unreachable (test stub)");
  };
}

test("B4: a successful config-write retry clears the visible banner (autoConnect default)", async () => {
  const dom = installDom();
  const react = await import("react");
  const reactDomClient = await import("react-dom/client");
  const storage = new SwitchableStorage();
  const registry = new McpToolRegistry({
    storage,
    fetchImpl: unreachableFetch(),
    timeoutMs: 50,
    // autoConnect intentionally omitted: exercise the default (true) path.
  });
  const win = dom.win;
  let root: { render: (node: ReactElement) => void; unmount: () => void } | undefined;
  try {
    root = reactDomClient.createRoot(win.document.getElementById("root"));
    await react.act(async () => {
      root!.render(react.createElement(McpServerConfig, { registry }));
    });

    // 1) Save while storage is broken → the alert is visible and retryable.
    await react.act(async () => {
      registry.addConfig({ name: SERVER_NAME, url: SERVER_URL });
    });
    const failing = banner(win);
    assert.equal(failing !== null, true, "precondition: the write failure must be visible");
    assert.equal(failing?.getAttribute("data-code"), "STORAGE_WRITE_FAILED");
    assert.equal(failing?.getAttribute("role"), "alert");
    assert.equal(storage.raw().includes(SERVER_NAME), false, "precondition: nothing landed yet");
    const retry = retryButton(win);
    assert.equal(retry !== null, true, "precondition: the failure must offer a retry control");

    // 2) Storage recovers; the operator clicks retry.
    storage.throwing = false;
    await react.act(async () => {
      retry!.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });

    // 3) Write state is clean and the bytes really landed …
    assert.equal(registry.getWriteState(), undefined, "success must clear the store's write state");
    assert.equal(storage.raw().includes(SERVER_NAME), true, "the retried write must reach storage");
    // … and, the B4 defect, the banner must be gone without any unrelated re-render.
    assert.equal(banner(win) === null, true, "the banner must disappear immediately after a successful retry");
    assert.equal(win.document.body.textContent.includes(MCP_WRITE_FAILED_MESSAGE), false, "alert text must be gone");

    // 4) Stay gone across the verify lane's observation window (1s / 4s).
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await react.act(async () => undefined);
    assert.equal(banner(win) === null, true, "the banner must not come back after the connect attempt settles");
    assert.equal(registry.getWriteState(), undefined);
  } finally {
    if (root) await react.act(async () => root!.unmount());
    dom.cleanup();
  }
});

test("B4: a retry that fails again keeps the alert visible (A4 must not regress)", async () => {
  const dom = installDom();
  const react = await import("react");
  const reactDomClient = await import("react-dom/client");
  const storage = new SwitchableStorage();
  const registry = new McpToolRegistry({ storage, autoConnect: false, fetchImpl: unreachableFetch(), timeoutMs: 50 });
  const win = dom.win;
  let root: { render: (node: ReactElement) => void; unmount: () => void } | undefined;
  try {
    root = reactDomClient.createRoot(win.document.getElementById("root"));
    await react.act(async () => {
      root!.render(react.createElement(McpServerConfig, { registry }));
    });
    await react.act(async () => {
      registry.addConfig({ name: SERVER_NAME, url: SERVER_URL });
    });
    assert.equal(banner(win) !== null, true, "precondition: the write failure must be visible");

    // Storage is still unwritable: the retry must fail the same visible way.
    const landed = registry.retryWriteConfig();
    await react.act(async () => undefined);
    assert.equal(landed, false, "the retry must report that it did not land");
    const still = banner(win);
    assert.equal(still !== null, true, "a failed retry must keep the alert on screen");
    assert.equal(still?.getAttribute("data-code"), "STORAGE_WRITE_FAILED");
    assert.equal(still?.getAttribute("role"), "alert");
    assert.equal(retryButton(win) !== null, true, "the retry affordance must remain available");
    assert.equal(registry.getWriteState()?.code, "STORAGE_WRITE_FAILED");
    assert.equal(storage.raw().includes(SERVER_NAME), false, "a failed retry must not half-write");
    assert.equal(storage.setItemCalls, 2, "the retry really attempted one more write");
  } finally {
    if (root) await react.act(async () => root!.unmount());
    dom.cleanup();
  }
});
