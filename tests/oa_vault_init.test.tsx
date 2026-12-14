/**
 * OA vault first-time initialization (接力 audit 3445 / 0a6b052).
 *
 * Covers the gap the audit left: an empty vault had no product path to set an
 * initial passphrase. Cases:
 *   I1 initialize on empty storage creates the verifier entry + unlocked state
 *   I2 refresh (fresh session/resolver) starts locked; wrong passphrase is
 *      rejected; correct passphrase unlocks via the verifier canary even
 *      with the production verifyKey (provider key) configured
 *   I3 refusals (weak/empty/over-long/already-initialized/corrupt/env) write
 *      nothing and never overwrite an existing vault
 *   I4 panel: 首次设置 entry only on a provably empty vault, local mismatch /
 *      weak validation with zero writes, create -> unlocked, then a refreshed
 *      panel starts locked, hides setup, rejects a wrong passphrase, accepts
 *      the correct one
 *   I5 the snapshot bridge delegates put/probe to the credential leg
 *
 * FAKE passphrases only; fetch is spied to prove 0 network requests.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { CredentialResolutionError, createCredentialResolver, type CredentialResolver } from "../src/execution/host-credentials.ts";
import { createVault, INDEX_STORAGE_KEY, type VaultStorage } from "../src/execution/secret-vault.ts";
import {
  MIN_VAULT_PASSPHRASE_LENGTH,
  VAULT_VERIFIER_KEY,
  VAULT_VERIFIER_PLAINTEXT,
  VaultUnlockError,
  createVaultSession,
  type VaultSession,
} from "../src/execution/vault-session.ts";
import { bridgeResolverToSnapshotStorage } from "../src/execution/vault-snapshot-bridge.ts";
import { VaultUnlockPanel, describeInitFailure } from "../src/ui/VaultUnlockPanel.tsx";
import { PROVIDER_CREDENTIAL_KEY } from "../src/providers/credential.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

const PASS = "test-passphrase-not-a-secret";
const OTHER_PASS = "another-fake-passphrase-42";
const ITERATIONS = 2_000;

class FakeStorage implements VaultStorage {
  readonly rows = new Map<string, string>();
  readonly writes: string[] = [];
  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.writes.push(key);
    this.rows.set(key, value);
  }
  removeItem(key: string): void {
    this.rows.delete(key);
  }
}

interface FakeClock {
  timers: { now: () => number; setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (handle: unknown) => void };
  advance(ms: number): void;
}

function fakeClock(start = 1_700_000_000_000): FakeClock {
  let now = start;
  let seq = 0;
  const armed = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      now: () => now,
      setTimer: (fn: () => void, ms: number) => {
        const id = ++seq;
        armed.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimer: (handle: unknown) => {
        if (typeof handle === "number") armed.delete(handle);
      },
    },
    advance(ms: number): void {
      now += ms;
      const due = [...armed.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) {
        if (timer.at <= now && armed.delete(id)) timer.fn();
      }
    },
  };
}

function vaultResolver(storage: VaultStorage): CredentialResolver {
  return createCredentialResolver({ source: "vault", storage, iterations: ITERATIONS });
}

function sessionFor(resolver: CredentialResolver, verifyKey?: string): VaultSession {
  return createVaultSession({
    resolver,
    idleTimeoutMs: 60_000,
    timers: fakeClock().timers,
    visibility: null,
    ...(verifyKey === undefined ? {} : { verifyKey }),
  });
}

function spyFetch(): { calls: string[]; restore(): void } {
  const calls: string[] = [];
  const original = (globalThis as { fetch?: unknown }).fetch;
  (globalThis as { fetch?: unknown }).fetch = async (input: unknown): Promise<never> => {
    calls.push(typeof input === "string" ? input : String(input));
    throw new Error("network disabled in the vault init test");
  };
  return { calls, restore: () => { (globalThis as { fetch?: unknown }).fetch = original; } };
}

test("I1 initialize on an empty vault creates the verifier entry and enters unlocked state", async () => {
  const storage = new FakeStorage();
  const net = spyFetch();
  const session = sessionFor(vaultResolver(storage));
  try {
    assert.equal(session.snapshot().status, "locked");
    assert.equal(await session.probeInitialization(), "empty", "absent index must probe empty");

    await session.initialize(PASS);

    assert.equal(session.snapshot().status, "unlocked");
    assert.equal(session.snapshot().passphraseResident, true);
    assert.equal(session.snapshot().lastFailure, null);
    assert.equal(await session.probeInitialization(), "ready");
    // The first entry is the dedicated verifier, not a credential key.
    const vault = createVault({ storage, kdf: { passphrase: PASS, iterations: ITERATIONS } });
    assert.deepEqual((await vault.listKeys()).map((e) => e.name), [VAULT_VERIFIER_KEY]);
    assert.equal(await vault.get(VAULT_VERIFIER_KEY), VAULT_VERIFIER_PLAINTEXT);
    assert.equal(await session.resolveCredential(VAULT_VERIFIER_KEY), VAULT_VERIFIER_PLAINTEXT);
    assert.equal(net.calls.length, 0);
  } finally {
    session.dispose();
    net.restore();
  }

  // Present-but-empty index is likewise provably empty and initializable.
  const emptyIndexStorage = new FakeStorage();
  emptyIndexStorage.rows.set(
    INDEX_STORAGE_KEY,
    JSON.stringify({ v: "oa-secret-vault-index/1", epoch: 1, keys: [] }),
  );
  const second = sessionFor(vaultResolver(emptyIndexStorage));
  try {
    assert.equal(await second.probeInitialization(), "empty");
    await second.initialize(PASS);
    assert.equal(second.snapshot().status, "unlocked");
  } finally {
    second.dispose();
  }
});

test("I2 refresh starts locked: setup hidden by probe, wrong passphrase rejected, correct unlocks via verifier canary", async () => {
  const storage = new FakeStorage();
  const net = spyFetch();
  const first = sessionFor(vaultResolver(storage));
  await first.initialize(PASS);
  first.dispose();

  // Refresh = brand-new resolver + session; production wiring passes the
  // provider credential key as verifyKey, which is absent from this vault.
  const resolver = vaultResolver(storage);
  const session = sessionFor(resolver, PROVIDER_CREDENTIAL_KEY);
  try {
    assert.equal(session.snapshot().status, "locked");
    assert.equal(session.snapshot().passphraseResident, false);
    assert.equal(await session.probeInitialization(), "ready", "initialized vault must not probe empty");
    await assert.rejects(session.resolveCredential(VAULT_VERIFIER_KEY), (e: unknown) => {
      assert.ok(e instanceof CredentialResolutionError);
      assert.equal(e.code, "VAULT_LOCKED");
      return true;
    });

    // Re-initialization must refuse without touching storage.
    storage.writes.length = 0;
    await assert.rejects(session.initialize(OTHER_PASS), (e: unknown) => {
      assert.ok(e instanceof VaultUnlockError);
      assert.equal(e.code, "ALREADY_INITIALIZED");
      return true;
    });
    assert.equal(session.snapshot().status, "locked");
    assert.deepEqual(storage.writes, [], "refused re-init must not write");

    await assert.rejects(session.unlock(OTHER_PASS), (e: unknown) => {
      assert.ok(e instanceof VaultUnlockError);
      assert.equal(e.code, "UNLOCK_FAILED");
      assert.equal(e.resolverCode, "DECRYPT_FAILED");
      return true;
    });
    assert.equal(session.snapshot().status, "locked", "wrong passphrase never reports unlocked");
    assert.equal(resolver.locked, true);

    await session.unlock(PASS);
    assert.equal(session.snapshot().status, "unlocked");
    assert.equal(await session.resolveCredential(VAULT_VERIFIER_KEY), VAULT_VERIFIER_PLAINTEXT);
    assert.equal(net.calls.length, 0);
  } finally {
    session.dispose();
    net.restore();
  }

  // Empty vault still fail-closes unlock with NO_VERIFIER (audit invariant).
  const empty = new FakeStorage();
  const emptySession = sessionFor(vaultResolver(empty));
  try {
    await assert.rejects(emptySession.unlock(PASS), (e: unknown) => {
      assert.ok(e instanceof VaultUnlockError);
      assert.equal(e.code, "NO_VERIFIER");
      return true;
    });
    assert.equal(emptySession.snapshot().status, "locked");
    assert.deepEqual(empty.writes, []);
  } finally {
    emptySession.dispose();
  }
});

test("I3 initialize refusals are local, secret-free, and write nothing", async () => {
  const net = spyFetch();
  try {
    // Weak / empty / over-long: rejected before any write.
    const storage = new FakeStorage();
    const session = sessionFor(vaultResolver(storage));
    try {
      await assert.rejects(session.initialize(""), (e: unknown) => e instanceof VaultUnlockError && e.code === "EMPTY_PASSPHRASE");
      await assert.rejects(
        session.initialize("a".repeat(MIN_VAULT_PASSPHRASE_LENGTH - 1)),
        (e: unknown) => e instanceof VaultUnlockError && e.code === "WEAK_PASSPHRASE",
      );
      await assert.rejects(
        session.initialize("a".repeat(1025)),
        (e: unknown) => e instanceof VaultUnlockError && e.code === "PASSPHRASE_TOO_LONG",
      );
      assert.equal(session.snapshot().status, "locked");
      assert.deepEqual(storage.writes, [], "local validation must not write storage");
      assert.equal(await session.probeInitialization(), "empty", "refusals must not create a vault");
    } finally {
      session.dispose();
    }

    // Copy mapping stays secret-free for every code.
    assert.equal(describeInitFailure(new VaultUnlockError("ALREADY_INITIALIZED")), "金库已存在，请直接用「解锁」。");
    assert.equal(describeInitFailure(new VaultUnlockError("INIT_FAILED")), "初始化失败");
    // Visible copy is human-only; the machine code lives in the panel's
    // <details> / data-code, never in the sentence a user reads.
    assert.equal(describeInitFailure(new VaultUnlockError("VAULT-UNAVAILABLE" as never)), "本部署未接入金库");
    assert.equal(describeInitFailure(new VaultUnlockError("VAULT-UNAVAILABLE" as never)).includes("VAULT-UNAVAILABLE"), false);
    assert.equal(describeInitFailure(new Error(PASS)).includes(PASS), false);
    assert.equal(describeInitFailure(new VaultUnlockError("INIT_FAILED", "STORAGE_FAILURE")).includes("STORAGE_FAILURE"), false);

    // Corrupt index: probe is unavailable (never empty), initialize refuses,
    // and the corrupt bytes are left untouched.
    const corrupt = new FakeStorage();
    corrupt.rows.set(INDEX_STORAGE_KEY, "{not-json");
    const corruptSession = sessionFor(vaultResolver(corrupt));
    try {
      assert.equal(await corruptSession.probeInitialization(), "unavailable");
      await assert.rejects(corruptSession.initialize(PASS), (e: unknown) => e instanceof VaultUnlockError && e.code === "INIT_FAILED");
      assert.equal(corrupt.rows.get(INDEX_STORAGE_KEY), "{not-json");
      assert.equal(corrupt.rows.size, 1, "no entry may be written over a corrupt index");
    } finally {
      corruptSession.dispose();
    }

    // Env source: no vault seam at all.
    const envSession = sessionFor(createCredentialResolver({ source: "env", env: {} }));
    try {
      assert.equal(await envSession.probeInitialization(), "unavailable");
      await assert.rejects(envSession.initialize(PASS), (e: unknown) => e instanceof VaultUnlockError && e.code === "VAULT-UNAVAILABLE");
    } finally {
      envSession.dispose();
    }
    assert.equal(net.calls.length, 0);
  } finally {
    net.restore();
  }
});

/* ------------------------------ panel (I4) ------------------------------ */

function installDom(): { win: any; cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of ["window", "document", "Node", "Event", "MouseEvent", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLButtonElement", "navigator", "localStorage"]) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value: key === "window" ? win : win[key], configurable: true, writable: true });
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

test("I4 panel: first-time setup only when empty; mismatch/weak write nothing; create unlocks; refresh locks again", async () => {
  const { win, cleanup } = installDom();
  const net = spyFetch();
  const storage = new FakeStorage();
  const clock = fakeClock();
  const react = await import("react");
  const { createRoot } = await import("react-dom/client");
  const container = win.document.getElementById("root");
  const root = createRoot(container);

  const q = (testId: string) => win.document.querySelector(`[data-testid="${testId}"]`);
  const textOf = (testId: string): string => {
    const node = q(testId);
    return node ? String(node.textContent ?? "") : "";
  };
  const click = (testId: string) =>
    react.act(async () => {
      const node = q(testId);
      assert.ok(node, `missing ${testId}`);
      node.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });
  const typeInto = (testId: string, value: string) =>
    react.act(async () => {
      const input = q(testId) as HTMLInputElement;
      assert.ok(input, `missing ${testId}`);
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
  const submitForm = (testId: string) =>
    react.act(async () => {
      const form = q(testId);
      assert.ok(form, `missing ${testId}`);
      form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    });
  const settleUntil = async (done: () => boolean, label: string) => {
    // Poll across separate short act scopes: a single long act can defer the
    // panel's own state flush (error text, busy) until exit, which would
    // deadlock a DOM-text condition checked from inside that same act.
    for (let i = 0; i < 200 && !done(); i += 1) {
      await react.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    }
    const unlockInput = win.document.querySelector('[data-testid="vault-unlock-input"]') as HTMLInputElement | null;
    assert.ok(done(), `timed out waiting for: ${label}; panel=${JSON.stringify(textOf("vault-unlock-panel"))} unlockDisabled=${String(unlockInput?.disabled)}`);
  };

  const resolver = vaultResolver(storage);
  const session = createVaultSession({
    resolver,
    idleTimeoutMs: 60_000,
    timers: clock.timers,
    visibility: null,
    verifyKey: PROVIDER_CREDENTIAL_KEY,
  });

  try {
    await react.act(async () => {
      root.render(<VaultUnlockPanel resolver={resolver} session={session} />);
    });
    // Right after mount the probe may still be pending (已锁定) or already
    // resolved to empty (未设置); both are honest, and neither carries a prefix.
    assert.ok(/已锁定|未设置/.test(textOf("vault-unlock-status")), textOf("vault-unlock-status"));
    assert.equal(/vault\s*[:：]/.test(textOf("vault-unlock-status")), false, "no debug prefix in status");
    await settleUntil(() => q("vault-init-toggle") !== null, "首次设置 entry on empty vault");
    assert.ok(textOf("vault-init-toggle").includes("首次设置"));
    // OA-VAULT-ACTIONS: an empty vault offers setup only, and the status line
    // is plain human copy without the old `vault:` debug prefix.
    assert.equal(q("vault-unlock-toggle"), null, "empty vault must not offer 解锁");
    assert.ok(textOf("vault-unlock-status").includes("未设置"), textOf("vault-unlock-status"));
    assert.equal(/vault:/.test(textOf("vault-unlock-status")), false, "no debug prefix in status");

    await click("vault-init-toggle");
    const initInput = q("vault-init-input") as HTMLInputElement;
    const confirmInput = q("vault-init-confirm-input") as HTMLInputElement;
    assert.ok(initInput && confirmInput, "set + confirm inputs must render");
    assert.equal(initInput.getAttribute("type"), "password");
    assert.equal(confirmInput.getAttribute("type"), "password");
    assert.ok(textOf("vault-init-notice").includes("不可恢复"));
    assert.equal(/记住口令|保存到浏览器|记住我/.test(textOf("vault-unlock-panel")), false);

    storage.writes.length = 0;
    // Mismatch: visible error, zero writes, still locked.
    await typeInto("vault-init-input", PASS);
    await typeInto("vault-init-confirm-input", OTHER_PASS);
    await submitForm("vault-init-form");
    assert.equal(textOf("vault-init-error"), "两次口令不一致");
    assert.deepEqual(storage.writes, [], "mismatch must not write storage");
    assert.equal(session.snapshot().status, "locked");

    // Weak: visible error, zero writes.
    await typeInto("vault-init-input", "abc");
    await typeInto("vault-init-confirm-input", "abc");
    await submitForm("vault-init-form");
    assert.ok(textOf("vault-init-error").includes("口令太短"));
    assert.deepEqual(storage.writes, []);

    // Empty: visible error.
    await submitForm("vault-init-form");
    assert.equal(textOf("vault-init-error"), "口令不能为空");
    assert.deepEqual(storage.writes, []);

    // Create: enters unlocked state through the existing session chain.
    await typeInto("vault-init-input", PASS);
    await typeInto("vault-init-confirm-input", PASS);
    await submitForm("vault-init-form");
    await settleUntil(() => session.snapshot().status === "unlocked", "unlocked after create");
    assert.ok(textOf("vault-unlock-status").includes("已解锁"));
    assert.equal(q("vault-init-toggle"), null, "setup entry must disappear once initialized");
    assert.equal(String(win.document.documentElement.outerHTML).includes(PASS), false, "passphrase leaked into DOM");
    assert.equal(net.calls.length, 0);

    // Refresh: fresh session over same storage starts locked, no setup entry.
    session.dispose();
    const resolver2 = vaultResolver(storage);
    const session2 = createVaultSession({
      resolver: resolver2,
      idleTimeoutMs: 60_000,
      timers: clock.timers,
      visibility: null,
      verifyKey: PROVIDER_CREDENTIAL_KEY,
    });
    try {
      await react.act(async () => {
        root.render(<VaultUnlockPanel resolver={resolver2} session={session2} />);
      });
      assert.equal(session2.snapshot().status, "locked");
      assert.ok(textOf("vault-unlock-status").includes("已锁定"));
      await settleUntil(() => session2.snapshot().status === "locked", "refreshed panel locked");
      // Give the probe a beat, then assert setup stays hidden on a ready vault.
      await react.act(async () => { await new Promise((r) => setTimeout(r, 25)); });
      assert.equal(q("vault-init-toggle"), null, "initialized vault must not offer first-time setup");

      // Wrong passphrase through the existing unlock form: 口令错误, locked.
      await click("vault-unlock-toggle");
      await typeInto("vault-unlock-input", OTHER_PASS);
      await submitForm("vault-unlock-form");
      await settleUntil(() => textOf("vault-unlock-error").includes("口令错误"), "wrong-passphrase copy");
      assert.equal(session2.snapshot().status, "locked");

      // Correct passphrase unlocks (verifier canary).
      await typeInto("vault-unlock-input", PASS);
      await submitForm("vault-unlock-form");
      await settleUntil(() => session2.snapshot().status === "unlocked", "unlocked after refresh");
      assert.ok(textOf("vault-unlock-status").includes("已解锁"));
      assert.equal(net.calls.length, 0);
    } finally {
      session2.dispose();
    }
  } finally {
    await react.act(async () => {
      root.unmount();
    });
    try { session.dispose(); } catch { /* already disposed at refresh */ }
    net.restore();
    cleanup();
  }
});

test("I5 bridge delegates put/probe to the credential leg and mirrors unlock", async () => {
  const storage = new FakeStorage();
  const base = vaultResolver(storage);
  const snapshotCalls: string[] = [];
  const bridged = bridgeResolverToSnapshotStorage(base, {
    unlock: (passphrase: string) => { snapshotCalls.push(passphrase === PASS ? "unlock:match" : "unlock:other"); },
    lock: () => { snapshotCalls.push("lock"); },
  });
  const session = sessionFor(bridged, PROVIDER_CREDENTIAL_KEY);
  try {
    assert.equal(await bridged.probeIndexState?.(), "empty");
    await session.initialize(PASS);
    assert.equal(session.snapshot().status, "unlocked");
    assert.equal(await bridged.probeIndexState?.(), "ready");
    assert.deepEqual(snapshotCalls, ["lock", "unlock:match"], "initialize locks any prior handle before mirroring the new unlock");
    const vault = createVault({ storage, kdf: { passphrase: PASS, iterations: ITERATIONS } });
    assert.equal(await vault.get(VAULT_VERIFIER_KEY), VAULT_VERIFIER_PLAINTEXT);
  } finally {
    session.dispose();
  }
});
