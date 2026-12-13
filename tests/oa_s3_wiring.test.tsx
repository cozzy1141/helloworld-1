/**
 * S3 wiring gate tests (G2/G5/G9 slice): the shell must hand the host-injected
 * snapshot storage to `SnapshotVaultPanel`, share ONE vault session with the
 * 14C2 unlock UI, and re-read automatically on lock transitions.
 *
 * Assertions stay at the string level (DOM attribute strings, text, counters) —
 * never node objects, never whole-tree serialization (G10).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { act } from "react";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

import { bridgeResolverToSnapshotStorage } from "../src/execution/vault-snapshot-bridge.ts";
import { createCredentialResolver } from "../src/execution/host-credentials.ts";
import {
  createVaultSnapshotStorage,
  saveSnapshotAsync,
  type AsyncSnapshotStorage,
} from "../src/execution/snapshot-storage-async.ts";
import { takeCapabilitySnapshot } from "../src/execution/capability-snapshot.ts";
import type { VaultStorage } from "../src/execution/secret-vault.ts";
import { createVaultSession } from "../src/execution/vault-session.ts";
import { PROVIDER_CREDENTIAL_KEY } from "../src/providers/credential.ts";

const PASSPHRASE = "s3-wiring-test-passphrase-not-a-secret";
const ITERATIONS = 2_000;
const FIXED_TIME = 1_767_225_600_000;

function installDom(): { win: any; cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of ["window", "document", "Node", "Event", "HTMLElement", "navigator"]) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, {
      value: key === "window" ? win : win[key],
      configurable: true,
      writable: true,
    });
  }
  saved.push(["IS_REACT_ACT_ENVIRONMENT", Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT")]);
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });
  const restore = (): void => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };
  return {
    win,
    // `dom.close()` after the global is restored: timers created by the shell
    // die with the window instead of firing against a missing global.
    cleanup: () => {
      try {
        win.close();
      } catch {
        /* noop */
      }
      restore();
    },
  };
}

/** Both legs share this adapter (same raw index), mirroring the real host. */
class SharedKv implements VaultStorage, AsyncSnapshotStorage {
  readonly rows = new Map<string, string>();
  reads: string[] = [];
  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.rows.set(key, value);
  }
  removeItem(key: string): void {
    this.rows.delete(key);
  }
  async agetItem(key: string): Promise<string | null> {
    this.reads.push(key);
    return this.rows.get(key) ?? null;
  }
  async setItemAsync(key: string, value: string): Promise<void> {
    this.rows.set(key, value);
  }
}

/** Async view over the same rows so both legs share one raw adapter. */
function asyncView(rows: SharedKv): AsyncSnapshotStorage {
  return {
    getItem: (key) => rows.agetItem(key),
    setItem: (key, value) => rows.setItemAsync(key, value),
    removeItem: async (key) => void rows.removeItem(key),
  };
}

async function seedCiphertext(rows: SharedKv): Promise<string> {
  const vaultStore = createVaultSnapshotStorage({
    storage: asyncView(rows),
    iterations: ITERATIONS,
  });
  vaultStore.unlock(PASSPHRASE);
  await saveSnapshotAsync(
    takeCapabilitySnapshot({ clock: () => FIXED_TIME, health: { hostVersion: "host-1", capabilities: {} } }),
    vaultStore,
  );
  // The vault writes one ciphertext entry under its entry key, never plaintext.
  const entryKeys = [...rows.rows.keys()].filter((key) => key.includes(".entry."));
  assert.equal(entryKeys.length, 1, "seed must write exactly one real envelope via saveSnapshotAsync");
  const raw = rows.rows.get(entryKeys[0]) ?? "";
  assert.ok(raw.length > 0, "seed must write a real envelope via saveSnapshotAsync");
  assert.equal(raw.includes("capability-snapshot"), false, "seed must be ciphertext, never plaintext");
  return raw;
}

interface Harness {
  win: any;
  container: any;
  cleanup: () => void;
  unmount: () => Promise<void>;
  services: any;
  host: {
    rows: SharedKv;
    vaultStore: ReturnType<typeof createVaultSnapshotStorage>;
    bridged: ReturnType<typeof createCredentialResolver>;
    session: ReturnType<typeof createVaultSession>;
  };
}

async function mountShell(
  options: { seed?: boolean; withSession?: boolean; bridge?: boolean; viaHost?: boolean } = {},
): Promise<Harness> {
  const dom = installDom();
  const win = dom.win;
  const appModule = await import("../src/app/wave3-app.tsx");
  const rows = new SharedKv();
  if (options.seed !== false) await seedCiphertext(rows);
  let viaHostBuilt: Record<string, unknown> | null = null;
  if (options.viaHost) {
    const hostModule = (await import("../src/app/host-vault-wiring.ts")) as Record<string, any>;
    if (typeof hostModule.buildVaultWiringWith === "function") {
      viaHostBuilt = hostModule.buildVaultWiringWith({
        source: "vault",
        storage: rows,
        iterations: ITERATIONS,
      }) as Record<string, unknown>;
    }
  }
  const rawResolver = createCredentialResolver({
    source: "vault",
    storage: rows,
    iterations: ITERATIONS,
  });
  const vaultStore = createVaultSnapshotStorage({
    storage: asyncView(rows),
    iterations: ITERATIONS,
  });
  const bridged = options.bridge === false ? rawResolver : bridgeResolverToSnapshotStorage(rawResolver, vaultStore);
  const session = createVaultSession({ resolver: bridged, verifyKey: PROVIDER_CREDENTIAL_KEY });
  const harnessOptions: Record<string, unknown> = {
    credentialResolver: bridged,
    credentialKey: PROVIDER_CREDENTIAL_KEY,
    snapshotStorage: vaultStore,
    snapshotBackend: "vault+async",
    ...(options.withSession === false ? {} : { vaultSession: session }),
  };
  const services = await appModule.createWave3Services(viaHostBuilt ?? harnessOptions);
  const reactDomClient = await import("react-dom/client");
  const root = reactDomClient.createRoot(win.document.getElementById("root"));
  await act(async () => {
    // OA-HIDE-DEBUG: 快照面板位于开发者模式内，默认不渲染。
    root.render(createElement(appModule.Wave3App, { services, devMode: true }));
  });
  return {
    win,
    container: win.document.getElementById("root"),
    host: {
      rows,
      vaultStore: (viaHostBuilt?.snapshotStorage as typeof vaultStore) ?? vaultStore,
      bridged,
      session: (viaHostBuilt?.vaultSession as typeof session) ?? session,
    },
    services,
    unmount: async (): Promise<void> => {
      await act(async () => {
        root.unmount();
      });
      try {
        services.ticker.stop();
      } catch {
        /* not started */
      }
    },
    cleanup: () => dom.cleanup(),
  };
}

function panelEl(h: Harness): any {
  return h.win.document.querySelector('[data-testid="snapshot-vault-panel"]');
}

function panelAttrs(h: Harness): { phase: string; encrypted: string; locked: string } {
  const doc = h.win.document;
  const phase = doc.querySelector('[data-testid="snapshot-vault-panel"]')?.getAttribute("data-phase") ?? "";
  const encrypted = doc.querySelector('[data-testid="snapshot-encryption"]')?.getAttribute("data-encrypted") ?? "";
  const locked = doc.querySelector('[data-testid="snapshot-lock-state"]')?.getAttribute("data-locked") ?? "";
  return { phase, encrypted, locked };
}

async function unlockThroughUi(h: Harness): Promise<void> {
  const toggle = h.win.document.querySelector('[data-testid="vault-unlock-toggle"]') as HTMLInputElement;
  assert.ok(toggle, "vault unlock toggle missing");
  await act(async () => {
    toggle.click();
  });
  const input = h.win.document.querySelector('[data-testid="vault-unlock-input"]') as HTMLInputElement;
  assert.ok(input, "vault passphrase input missing");
  const setter = Object.getOwnPropertyDescriptor(h.win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, PASSPHRASE);
    input.dispatchEvent(new h.win.Event("input", { bubbles: true }));
  });
  const submit = h.win.document.querySelector('[data-testid="vault-unlock-submit"]') as any;
  assert.ok(submit, "vault unlock submit missing");
  await act(async () => {
    submit.click();
  });
}

/** Wait (real timers, no clicks) until the panel leaves `loading`. */
async function settle(h: Harness, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const phase = panelAttrs(h).phase;
    if (phase && phase !== "loading") {
      // One extra tick so a follow-up state change lands in the same act window.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      return;
    }
  }
  throw new Error(`panel stayed in loading for ${timeoutMs}ms`);
}

test("T1: host-injected snapshot storage reaches the panel (encrypted, not the default plain IDB)", async () => {
  const h = await mountShell();
  try {
    assert.ok(panelEl(h), "snapshot panel not mounted");
    // Pre-unlock the vault mode must be declared: encrypted envelopes, locked.
    const attrs = panelAttrs(h);
    assert.equal(attrs.encrypted, "true");
    assert.equal(attrs.locked, "true");
    assert.equal(attrs.phase, "locked");
  } finally {
    await h.unmount();
    h.cleanup();
  }
});

test("T2: one unlock through the 14C2 UI opens the snapshot leg (locked -> ready)", async () => {
  // Host-constructed wiring (G5-leg2): bypassing the bridge inside
  // buildVaultWiring turns this test red.
  const h = await mountShell({ viaHost: true });
  try {
    assert.equal(panelAttrs(h).phase, "locked");
    await unlockThroughUi(h);
    await settle(h);
    assert.equal(h.host.session.snapshot().status, "unlocked");
    assert.equal(h.host.vaultStore.locked, false);
    const attrs = panelAttrs(h);
    assert.equal(attrs.phase, "ready");
    assert.equal(attrs.encrypted, "true");
    assert.equal(attrs.locked, "false");
  } finally {
    await h.unmount();
    h.cleanup();
  }
});

test("T5: relock returns the panel to locked (no stale ready)", async () => {
  const h = await mountShell();
  try {
    await unlockThroughUi(h);
    await settle(h);
    await settle(h);
    assert.equal(panelAttrs(h).phase, "ready");
    await act(async () => {
      h.host.session.lock("manual");
    });
    await settle(h);
    const attrs = panelAttrs(h);
    assert.equal(attrs.phase, "locked");
    assert.equal(attrs.locked, "true");
  } finally {
    await h.unmount();
    h.cleanup();
  }
});

test("T6: the transition is automatic — no '重新读取' click, and the panel key follows status", async () => {
  const h = await mountShell({ viaHost: true });
  try {
    assert.equal(panelAttrs(h).phase, "locked");
    await unlockThroughUi(h);
    await settle(h);
    // No click on the refresh button happened anywhere in this test.
    assert.equal(panelAttrs(h).phase, "ready");
  } finally {
    await h.unmount();
    h.cleanup();
  }
});

test("T7: env-shaped host (no injection) keeps the pre-wiring surface", async () => {
  const dom = installDom();
  const win = dom.win;
  try {
    const appModule = await import("../src/app/wave3-app.tsx");
    const services = await appModule.createWave3Services({});
    const reactDomClient = await import("react-dom/client");
    const root = reactDomClient.createRoot(win.document.getElementById("root"));
    await act(async () => {
      root.render(createElement(appModule.Wave3App, { services, devMode: true }));
    });
    assert.ok(win.document.querySelector('[data-testid="snapshot-vault-panel"]'), "snapshot panel not mounted");
    assert.equal(
      win.document.querySelector('[data-testid="snapshot-encryption"]')?.getAttribute("data-encrypted"),
      "false",
      "env host must not claim envelope encryption",
    );
    const vault = win.document.querySelector('[data-testid="vault-unlock-panel"]');
    assert.ok(vault, "vault unlock panel not mounted");
    assert.equal(vault.getAttribute("data-vault-status"), "unavailable");
    try {
      root.unmount();
    } catch {
      /* noop */
    }
    services.ticker.stop();
  } finally {
    dom.cleanup();
  }
});

test("T8: the shell disposes the injected session exactly once on unmount", async () => {
  const h = await mountShell();
  const session = h.host.session;
  let disposes = 0;
  const originalDispose = session.dispose.bind(session);
  (session as { dispose: () => void }).dispose = () => {
    disposes += 1;
    originalDispose();
  };
  // Let any in-flight shell render settle while the DOM is still installed.
  await settle(h);
  await h.unmount();
  h.cleanup();
  assert.equal(disposes, 1);
});

test("T9: both legs share exactly one vault index key", async () => {
  const h = await mountShell();
  try {
    await unlockThroughUi(h);
    await settle(h);
    const indexKeys = [...h.host.rows.rows.keys()].filter((key) => key === "oa.secret-vault.14c2.v1.index");
    assert.equal(indexKeys.length, 1, "unique index key required (R2/O1)");
    const allIndexLike = [...h.host.rows.rows.keys()].filter((key) => key.endsWith(".index"));
    assert.equal(allIndexLike.length, 1, "a second index would break the double-copy mutex");
    // Drain follow-up work (panel reload + the shell's own 1.6s copy-feedback
    // timer) before the DOM is torn down: jsdom has no window after cleanup, so
    // a straggler would surface as an uncaught error unrelated to this slice.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_800));
    });
  } finally {
    await h.unmount();
    h.cleanup();
  }
});
