/**
 * OA 14C2 — vault unlock UI (memory passphrase + idle lock + no-recovery copy).
 *
 * New, independent test file (2026-12-02 lane `oa-14c2-vault-ui-20261202`).
 * It exercises the two new modules only:
 *
 *   - `src/execution/vault-session.ts` — unlock/lock/timeout/zeroization and
 *     the fail-closed credential read (0 network, 0 storage write on failure).
 *   - `src/ui/VaultUnlockPanel.tsx` — render, visible errors, `VAULT-UNAVAILABLE`,
 *     and the "no remember / no persist" surface.
 *
 * Only FAKE credentials are used (`sk-FAKE-...`), PBKDF2 iterations are lowered
 * for test runtime, and `fetch`/`localStorage` are spied on so "0 requests" and
 * "nothing persisted" are asserted rather than assumed.
 *
 * Scope note: this runs under Node + jsdom (the repo's existing DOM harness).
 * Real-browser timing/throttling (hidden tab timer coalescing) is NOT observed
 * here → that specific behaviour stays CANNOT-TELL in the report; the session
 * test asserts the wall-clock deadline re-check that covers it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { renderToStaticMarkup } from "react-dom/server";

import { CredentialResolutionError, createCredentialResolver, type CredentialResolver } from "../src/execution/host-credentials.ts";
import { createVault, type VaultStorage } from "../src/execution/secret-vault.ts";
import {
  DEFAULT_VAULT_IDLE_TIMEOUT_MS,
  MIN_VAULT_PASSPHRASE_LENGTH,
  VAULT_UNAVAILABLE_CODE,
  VaultUnlockError,
  createVaultSession,
  type VaultSession,
  type VaultVisibilitySource,
} from "../src/execution/vault-session.ts";
import { VAULT_PANEL_NOTICE, VaultUnlockPanel, describeUnlockFailure } from "../src/ui/VaultUnlockPanel.tsx";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

/** FAKE values only — never a real credential or passphrase. */
const PASSPHRASE = "test-passphrase-not-a-secret";
const OTHER_PASSPHRASE = "another-fake-passphrase-42";
const KEY = "OA_PROVIDER_API_KEY";
const SECRET = "sk-FAKE-14C2-UI-PLACEHOLDER";
/** PBKDF2 rounds are lowered so the suite stays fast; the format is unchanged. */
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
  /** Moves the wall clock without firing timers (simulates hidden-tab throttling). */
  advanceNoFire(ms: number): void;
  pending(): number;
}

function fakeClock(start = 1_700_000_000_000): FakeClock {
  let now = start;
  let seq = 0;
  let armed = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      now: () => now,
      setTimer: (fn: () => void, ms: number): unknown => {
        const id = ++seq;
        armed.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimer: (handle: unknown): void => {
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
    advanceNoFire(ms: number): void {
      now += ms;
    },
    pending: (): number => armed.size,
  };
}

interface FetchSpy {
  calls: string[];
  restore(): void;
}

function spyFetch(): FetchSpy {
  const calls: string[] = [];
  const original = (globalThis as { fetch?: unknown }).fetch;
  (globalThis as { fetch?: unknown }).fetch = async (input: unknown): Promise<never> => {
    calls.push(typeof input === "string" ? input : String(input));
    throw new Error("network disabled in the vault UI test");
  };
  return {
    calls,
    restore(): void {
      (globalThis as { fetch?: unknown }).fetch = original;
    },
  };
}

function vaultResolver(storage: VaultStorage): CredentialResolver {
  return createCredentialResolver({ source: "vault", storage, iterations: ITERATIONS });
}

async function seed(storage: VaultStorage, passphrase: string, key: string, value: string): Promise<void> {
  const vault = createVault({ storage, kdf: { passphrase, iterations: ITERATIONS } });
  await vault.put(key, value);
}

function sessionFor(options: { resolver: CredentialResolver; clock: FakeClock; idleTimeoutMs?: number }): VaultSession {
  return createVaultSession({
    resolver: options.resolver,
    idleTimeoutMs: options.idleTimeoutMs ?? 60_000,
    timers: options.clock.timers,
    visibility: null,
  });
}

/** Records visibilitychange listeners so the hidden-tab policy is observable. */
function fakeVisibility(initial: "visible" | "hidden" = "visible"): VaultVisibilitySource & {
  set(state: "visible" | "hidden"): void;
  listenerCount(): number;
} {
  let state: "visible" | "hidden" = initial;
  const listeners = new Set<() => void>();
  return {
    get visibilityState(): string {
      return state;
    },
    addEventListener(_type: "visibilitychange", listener: () => void): void {
      listeners.add(listener);
    },
    removeEventListener(_type: "visibilitychange", listener: () => void): void {
      listeners.delete(listener);
    },
    set(next: "visible" | "hidden"): void {
      state = next;
      for (const listener of [...listeners]) listener();
    },
    listenerCount(): number {
      return listeners.size;
    },
  };
}

test("V1 empty passphrase is refused with visible code, 0 network and 0 storage writes", async () => {
  const storage = new FakeStorage();
  const clock = fakeClock();
  const net = spyFetch();
  const session = sessionFor({ resolver: vaultResolver(storage), clock });
  try {
    await assert.rejects(session.unlock(""), (error: unknown) => {
      assert.ok(error instanceof VaultUnlockError);
      assert.equal(error.code, "EMPTY_PASSPHRASE");
      return true;
    });
    // Whitespace-only is the same failure, not a "valid" passphrase.
    await assert.rejects(session.unlock("   "), (error: unknown) => {
      assert.ok(error instanceof VaultUnlockError);
      assert.equal(error.code, "EMPTY_PASSPHRASE");
      return true;
    });
    assert.equal(net.calls.length, 0, "empty passphrase must not touch the network");
    assert.equal(storage.writes.length, 0, "empty passphrase must not write storage");
    assert.equal(session.snapshot().status, "locked");
    assert.equal(session.snapshot().lastFailure, "EMPTY_PASSPHRASE");
  } finally {
    session.dispose();
    net.restore();
  }
});

test("V2 weak passphrase is refused locally (0 network, 0 writes)", async () => {
  const storage = new FakeStorage();
  const clock = fakeClock();
  const net = spyFetch();
  const session = sessionFor({ resolver: vaultResolver(storage), clock });
  try {
    const weak = "a".repeat(MIN_VAULT_PASSPHRASE_LENGTH - 1);
    await assert.rejects(session.unlock(weak), (error: unknown) => {
      assert.ok(error instanceof VaultUnlockError);
      assert.equal(error.code, "WEAK_PASSPHRASE");
      return true;
    });
    assert.equal(net.calls.length, 0);
    assert.equal(storage.writes.length, 0);
    assert.equal(session.snapshot().status, "locked");
  } finally {
    session.dispose();
    net.restore();
  }
});

test("V3 a successful unlock yields the credential from the (fake) vault backend", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  storage.writes.length = 0;
  const clock = fakeClock();
  const net = spyFetch();
  const session = sessionFor({ resolver: vaultResolver(storage), clock });
  try {
    await session.unlock(PASSPHRASE);
    assert.equal(session.snapshot().status, "unlocked");
    assert.equal(await session.resolveCredential(KEY), SECRET);
    assert.equal(net.calls.length, 0, "an unlock + read must not issue network requests");
    assert.deepEqual(storage.writes, [], "an unlock + read must not write storage");
    assert.equal(session.snapshot().passphraseResident, true);
  } finally {
    session.dispose();
    net.restore();
  }
});

test("V4 idle timeout locks the session and later credential calls are refused (0 network)", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const clock = fakeClock();
  const net = spyFetch();
  const resolver = vaultResolver(storage);
  const session = sessionFor({ resolver, clock, idleTimeoutMs: 30_000 });
  try {
    await session.unlock(PASSPHRASE);
    assert.equal(await session.resolveCredential(KEY), SECRET);
    const readsBefore = net.calls.length;

    clock.advance(30_000); // idle deadline reached → timer fires

    assert.equal(session.snapshot().status, "timed-out");
    assert.equal(session.snapshot().passphraseResident, false);
    assert.equal(resolver.locked, true, "the resolver handle must be dropped on lock");
    await assert.rejects(session.resolveCredential(KEY), (error: unknown) => {
      assert.ok(error instanceof CredentialResolutionError);
      assert.equal(error.code, "VAULT_LOCKED");
      return true;
    });
    assert.equal(net.calls.length, readsBefore, "a locked read must stay local");
    assert.equal(clock.pending(), 0, "no timer may stay armed after the lock");
  } finally {
    session.dispose();
    net.restore();
  }
});

test("V5 lock zeroizes the resident passphrase buffer and requires a fresh unlock", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const clock = fakeClock();
  let buffer: Uint8Array | null = null;
  const session = createVaultSession({
    resolver: vaultResolver(storage),
    idleTimeoutMs: 60_000,
    timers: clock.timers,
    visibility: null,
    onSecretBuffer: (bytes: Uint8Array) => {
      buffer = bytes;
    },
  });
  try {
    await session.unlock(PASSPHRASE);
    assert.ok(buffer !== null, "the session must expose the buffer it owns");
    const resident = buffer as Uint8Array;
    assert.ok(resident.length > 0);
    assert.ok(resident.some((byte: number) => byte !== 0), "the passphrase bytes are resident while unlocked");

    session.lock("manual");

    assert.equal(session.snapshot().status, "locked");
    assert.equal(session.snapshot().passphraseResident, false);
    assert.ok(
      resident.every((byte: number) => byte === 0),
      "lock() must fill(0) the resident passphrase buffer",
    );
    await assert.rejects(session.resolveCredential(KEY), (error: unknown) => {
      assert.ok(error instanceof CredentialResolutionError);
      assert.equal(error.code, "VAULT_LOCKED");
      return true;
    });

    // The old handle is not reused: unlocking again is the only way back.
    await session.unlock(PASSPHRASE);
    assert.equal(await session.resolveCredential(KEY), SECRET);
    assert.notEqual(buffer, resident, "a fresh unlock allocates a fresh buffer");
  } finally {
    session.dispose();
  }
});

test("V6 a wrong passphrase is rejected at unlock time when the verify key exists", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const clock = fakeClock();
  const net = spyFetch();
  const resolver = vaultResolver(storage);
  const session = createVaultSession({
    resolver,
    idleTimeoutMs: 60_000,
    timers: clock.timers,
    visibility: null,
    verifyKey: KEY,
  });
  try {
    await assert.rejects(session.unlock(OTHER_PASSPHRASE), (error: unknown) => {
      assert.ok(error instanceof VaultUnlockError);
      assert.equal(error.code, "UNLOCK_FAILED");
      assert.equal(error.resolverCode, "DECRYPT_FAILED");
      return true;
    });
    assert.equal(session.snapshot().status, "locked", "a failed unlock never reports unlocked");
    assert.equal(resolver.locked, true);
    assert.equal(net.calls.length, 0);
  } finally {
    session.dispose();
    net.restore();
  }
});

test("V7 hidden time counts toward the deadline (deadline re-checked on visibilitychange)", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const clock = fakeClock();
  const visibility = fakeVisibility("visible");
  const session = createVaultSession({
    resolver: vaultResolver(storage),
    idleTimeoutMs: 60_000,
    timers: clock.timers,
    visibility,
  });
  try {
    await session.unlock(PASSPHRASE);
    visibility.set("hidden");
    clock.advanceNoFire(40_000); // still inside the deadline → stays unlocked
    visibility.set("visible");
    assert.equal(session.snapshot().status, "unlocked");

    visibility.set("hidden");
    clock.advanceNoFire(25_000); // timer throttled: no callback fired
    assert.equal(session.snapshot().status, "unlocked");
    visibility.set("visible"); // enforcing the wall clock here
    assert.equal(session.snapshot().status, "timed-out");
    assert.equal(clock.pending(), 0);
  } finally {
    session.dispose();
    assert.equal(visibility.listenerCount(), 0, "dispose must detach the visibility listener");
  }
});

test("V8 panel renders without a resolver as VAULT-UNAVAILABLE (fail-closed, no throw; copy follows the actual source)", () => {
  // `vault` source: the banner/hint keep the fail-closed posture and never
  // claim an env rollback. This is the deployment default.
  const vaultHtml = renderToStaticMarkup(<VaultUnlockPanel resolver={null} secretSource="vault" />);
  // OA-UI-RESIDUAL: the raw code is a detail, not the sentence a user reads.
  assert.ok(vaultHtml.includes("本部署未接入金库"), "visible banner must be human-only");
  assert.ok(vaultHtml.includes(VAULT_UNAVAILABLE_CODE), `the raw code stays reachable in <details>: ${vaultHtml}`);
  assert.ok(vaultHtml.includes("未拿到 vault 句柄"), "vault banner must say the handle is missing");
  assert.ok(vaultHtml.includes("凭据路径保持 vault 默认"), "vault hint must state the vault default");
  assert.ok(vaultHtml.includes("fail-closed"), "vault hint must keep the fail-closed posture");
  assert.ok(vaultHtml.includes("不回退 env"), "vault hint must state no env fallback");
  assert.equal(vaultHtml.includes("env 回滚态"), false, "vault state must not claim the env rollback");
  assert.equal(vaultHtml.includes("env 默认"), false, "stale env-default copy must not come back");
  assert.equal(vaultHtml.includes('type="password"'), false, "no passphrase input without a vault handle");

  // Explicit `env` rollback: banner/hint must say the current source is env and
  // must NOT show the vault no-fallback copy (that was the self-contradiction).
  const envHtml = renderToStaticMarkup(<VaultUnlockPanel resolver={null} secretSource="env" />);
  assert.ok(envHtml.includes("本部署未接入金库"), "visible env banner must be human-only");
  assert.ok(envHtml.includes(VAULT_UNAVAILABLE_CODE), `the raw code stays reachable in <details>: ${envHtml}`);
  assert.ok(envHtml.includes("未启用 vault"), "env banner must say the vault source is not enabled");
  assert.ok(envHtml.includes("env 回滚态"), "env hint must name the rollback state");
  assert.ok(envHtml.includes("凭据走环境变量读取"), "env hint must name the env source");
  assert.equal(envHtml.includes("不回退 env"), false, "env state must not show the vault no-fallback copy");
  assert.equal(envHtml.includes("凭据路径保持 vault 默认"), false, "env state must not claim the vault default");
  assert.equal(envHtml.includes("env 默认"), false, "env is an explicit rollback, never the default");
  assert.equal(envHtml.includes('type="password"'), false, "no passphrase input without a vault handle");

  // Resolver still wins (it is vault-only) and keeps the locked state.
  const withResolver = renderToStaticMarkup(<VaultUnlockPanel resolver={vaultResolver(new FakeStorage())} secretSource="env" />);
  assert.ok(withResolver.includes("已锁定"));
  assert.equal(DEFAULT_VAULT_IDLE_TIMEOUT_MS, 15 * 60 * 1000, "default idle timeout stays 15 minutes");
});

/** Minimal browser-ish environment, same shape as the existing DOM harness. */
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

function textOf(win: any, testId: string): string {
  const node = win.document.querySelector(`[data-testid="${testId}"]`);
  return node ? String(node.textContent ?? "") : "";
}

test("V9 panel: password input, no-recovery copy, visible errors, 0 network, nothing persisted", async () => {
  const { win, cleanup } = installDom();
  const net = spyFetch();
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  storage.writes.length = 0;
  const clock = fakeClock();
  const resolver = vaultResolver(storage);
  const session = sessionFor({ resolver, clock, idleTimeoutMs: 30_000 });

  const localWrites: Array<[string, string]> = [];
  const localSpy = {
    getItem: (): string | null => null,
    setItem: (key: string, value: string): void => {
      localWrites.push([key, value]);
    },
    removeItem: (): void => undefined,
  };
  Object.defineProperty(globalThis, "localStorage", { value: localSpy, configurable: true, writable: true });

  const react = await import("react");
  const { createRoot } = await import("react-dom/client");
  const container = win.document.getElementById("root");
  const root = createRoot(container);

  const click = (testId: string) =>
    react.act(async () => {
      const node = win.document.querySelector(`[data-testid="${testId}"]`);
      assert.ok(node, `missing ${testId}`);
      node.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });

  const type = (value: string) =>
    react.act(async () => {
      const input = win.document.querySelector('[data-testid="vault-unlock-input"]') as HTMLInputElement;
      assert.ok(input, "missing vault-unlock-input");
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });

  const submit = () =>
    react.act(async () => {
      const form = win.document.querySelector('[data-testid="vault-unlock-form"]');
      assert.ok(form, "missing vault-unlock-form");
      form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    });

  try {
    await react.act(async () => {
      root.render(<VaultUnlockPanel resolver={resolver} session={session} />);
    });

    assert.ok(textOf(win, "vault-unlock-status").includes("已锁定"));
    await click("vault-unlock-toggle");

    const input = win.document.querySelector('[data-testid="vault-unlock-input"]') as HTMLInputElement;
    assert.equal(input.getAttribute("type"), "password");
    assert.equal(input.getAttribute("autocomplete"), "off");
    assert.ok(textOf(win, "vault-unlock-notice").includes("丢失不可恢复"));
    const panelText = textOf(win, "vault-unlock-panel");
    assert.equal(/记住口令|保存到浏览器|记住我/.test(panelText), false, "no remember/save control is allowed");

    // ① empty passphrase: visible error, 0 network, 0 storage writes.
    await submit();
    assert.ok(textOf(win, "vault-unlock-error").includes("口令不能为空"));
    assert.equal(net.calls.length, 0);
    assert.equal(storage.writes.length, 0);

    // weak passphrase
    await type("abc");
    await submit();
    assert.ok(textOf(win, "vault-unlock-error").includes("口令太短"));

    // correct passphrase → unlocked (verification decrypts real ciphertext, so
    // the panel's async submit settles after `act` returns; wait for it).
    await type(PASSPHRASE);
    await submit();
    await react.act(async () => {
      for (let i = 0; i < 200 && session.snapshot().status !== "unlocked"; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    });
    assert.ok(textOf(win, "vault-unlock-status").includes("已解锁"), textOf(win, "vault-unlock-status"));
    assert.equal(net.calls.length, 0, "unlock through the panel must not issue network requests");
    assert.equal(localWrites.length, 0, "the panel must never write localStorage");

    // The passphrase never reaches the serializable DOM surface.
    const outer = String(win.document.documentElement.outerHTML);
    assert.equal(outer.includes(PASSPHRASE), false, "passphrase leaked into serialized DOM");

    // Lock immediately → back to locked and refused.
    await click("vault-unlock-lock");
    assert.ok(textOf(win, "vault-unlock-status").includes("已锁定"));
    assert.equal(session.snapshot().passphraseResident, false);
    await assert.rejects(session.resolveCredential(KEY), (error: unknown) => {
      assert.ok(error instanceof CredentialResolutionError);
      assert.equal(error.code, "VAULT_LOCKED");
      return true;
    });
    assert.equal(net.calls.length, 0);
    assert.equal(localWrites.length, 0);
  } finally {
    await react.act(async () => {
      root.unmount();
    });
    session.dispose();
    net.restore();
    cleanup();
  }
});

test("V10 idle timeout through the panel surface flips the visible status to 已超时锁定", async () => {
  const { win, cleanup } = installDom();
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const clock = fakeClock();
  const resolver = vaultResolver(storage);
  const session = sessionFor({ resolver, clock, idleTimeoutMs: 30_000 });

  const react = await import("react");
  const { createRoot } = await import("react-dom/client");
  const container = win.document.getElementById("root");
  const root = createRoot(container);

  try {
    await react.act(async () => {
      root.render(<VaultUnlockPanel resolver={resolver} session={session} />);
    });
    await react.act(async () => {
      await session.unlock(PASSPHRASE);
    });
    assert.ok(textOf(win, "vault-unlock-status").includes("已解锁"));

    await react.act(async () => {
      clock.advance(30_000);
    });
    assert.ok(
      textOf(win, "vault-unlock-status").includes("已超时锁定"),
      textOf(win, "vault-unlock-status"),
    );
    assert.equal(resolver.locked, true);
  } finally {
    await react.act(async () => {
      root.unmount();
    });
    session.dispose();
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * V4 conditional-gap regression (V11–V17, lane oa-14c2-vault-fix-r1).
 *
 * 2005 复验 §4.4 实测：只注入 `credentialResolver`（`verifyKey == null`）时，
 * 错口令 ACCEPTED、`status=unlocked`、`resolverLocked=false`；首次真实读取
 * `DECRYPT_FAILED` 后 `status` 仍为 `unlocked`（不回锁）。下列用例先红后绿。
 * ------------------------------------------------------------------ */

/** Same vault storage, but with a *different* passphrase re-sealing one key. */
async function reseal(storage: VaultStorage, passphrase: string, key: string, value: string): Promise<void> {
  const vault = createVault({ storage, kdf: { passphrase, iterations: ITERATIONS } });
  await vault.put(key, value);
}

test("V11 verifyKey null / not-in-index: a wrong passphrase is rejected and never reports unlocked", async () => {
  for (const verifyKey of [null, "OA_KEY_NOT_IN_INDEX"] as const) {
    const storage = new FakeStorage();
    await seed(storage, PASSPHRASE, KEY, SECRET);
    const clock = fakeClock();
    const resolver = vaultResolver(storage);
    const session = createVaultSession({
      resolver,
      idleTimeoutMs: 60_000,
      timers: clock.timers,
      visibility: null,
      ...(verifyKey === null ? {} : { verifyKey }),
    });
    try {
      await assert.rejects(session.unlock(OTHER_PASSPHRASE), (error: unknown) => {
        assert.ok(error instanceof VaultUnlockError);
        assert.equal(error.code, "UNLOCK_FAILED");
        assert.equal(error.resolverCode, "DECRYPT_FAILED");
        return true;
      });
      assert.equal(session.snapshot().status, "locked", "wrong passphrase must never report unlocked");
      assert.equal(session.snapshot().passphraseResident, false);
      assert.equal(resolver.locked, true, "the resolver handle must be dropped on a rejected unlock");
    } finally {
      session.dispose();
    }
  }
});

test("V12 verifyKey null: correct passphrase unlocks via a vault canary; an empty vault has no verifier", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const clock = fakeClock();
  const resolver = vaultResolver(storage);
  const session = sessionFor({ resolver, clock });
  try {
    await session.unlock(PASSPHRASE);
    assert.equal(session.snapshot().status, "unlocked");
    assert.equal(await session.resolveCredential(KEY), SECRET);
  } finally {
    session.dispose();
  }

  // No envelope anywhere → nothing can verify the passphrase → fail closed.
  const emptyStorage = new FakeStorage();
  const emptyResolver = vaultResolver(emptyStorage);
  const emptySession = sessionFor({ resolver: emptyResolver, clock: fakeClock() });
  try {
    await assert.rejects(emptySession.unlock(PASSPHRASE), (error: unknown) => {
      assert.ok(error instanceof VaultUnlockError);
      assert.equal(error.code, "NO_VERIFIER");
      return true;
    });
    assert.equal(emptySession.snapshot().status, "locked");
    assert.equal(emptyResolver.locked, true);
    assert.equal(emptyStorage.writes.length, 0, "a refused unlock must not write storage");
  } finally {
    emptySession.dispose();
  }
});

test("V13 a DECRYPT_FAILED credential read relocks the session and zeroizes the passphrase", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const clock = fakeClock();
  let buffer: Uint8Array | null = null;
  const resolver = vaultResolver(storage);
  const session = createVaultSession({
    resolver,
    idleTimeoutMs: 60_000,
    timers: clock.timers,
    visibility: null,
    onSecretBuffer: (bytes: Uint8Array) => {
      buffer = bytes;
    },
  });
  try {
    await session.unlock(PASSPHRASE);
    assert.equal(session.snapshot().status, "unlocked");
    const resident = buffer as Uint8Array | null;
    assert.ok(resident && resident.length > 0);

    // The envelope is now sealed with another passphrase (corrupt/rotated vault):
    // decrypting it with the resident passphrase must fail closed AND relock.
    await reseal(storage, OTHER_PASSPHRASE, KEY, SECRET);

    await assert.rejects(session.resolveCredential(KEY), (error: unknown) => {
      assert.ok(error instanceof CredentialResolutionError);
      assert.equal(error.code, "DECRYPT_FAILED");
      return true;
    });
    const snapshot = session.snapshot();
    assert.equal(snapshot.status, "locked", "a decrypt failure must relock the session");
    assert.equal(snapshot.passphraseResident, false);
    assert.equal(resolver.locked, true, "the resolver handle must be dropped after a decrypt failure");
    assert.ok(
      resident?.every((byte: number) => byte === 0),
      "the resident passphrase buffer must be zeroized on relock",
    );
    assert.equal(clock.pending(), 0, "no idle timer may stay armed after the relock");
    await assert.rejects(session.resolveCredential(KEY), (error: unknown) => {
      assert.ok(error instanceof CredentialResolutionError);
      assert.equal(error.code, "VAULT_LOCKED");
      return true;
    });
  } finally {
    session.dispose();
  }
});

test("V14 wrong-passphrase copy is identical for three different lengths and leaks nothing", async () => {
  const wrong = ["abcdefgh", "wrong-passphrase-42", "z".repeat(300)];
  const messages: string[] = [];
  for (const candidate of wrong) {
    const storage = new FakeStorage();
    await seed(storage, PASSPHRASE, KEY, SECRET);
    const resolver = vaultResolver(storage);
    const clock = fakeClock();
    const session = createVaultSession({
      resolver,
      idleTimeoutMs: 60_000,
      timers: clock.timers,
      visibility: null,
      verifyKey: KEY,
    });
    try {
      let text = "";
      await assert.rejects(session.unlock(candidate), (error: unknown) => {
        text = describeUnlockFailure(error);
        return true;
      });
      messages.push(text);
    } finally {
      session.dispose();
    }
  }
  assert.equal(messages[0], messages[1], "copy must not vary with passphrase length");
  assert.equal(messages[1], messages[2], "copy must not vary with passphrase length");
  assert.ok(messages[0].includes("口令错误"), messages[0]);
  for (const text of messages) {
    assert.equal(/DECRYPT_FAILED|UNLOCK_FAILED|NO_VERIFIER/.test(text), false, `internal code leaked: ${text}`);
    assert.equal(/300|11|1 个字符|长度/.test(text), false, `length detail leaked: ${text}`);
    for (const candidate of wrong) assert.equal(text.includes(candidate), false);
  }
});

test("V15 a refresh (fresh session) starts locked and needs a new unlock; nothing was persisted", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  storage.writes.length = 0;
  const first = sessionFor({ resolver: vaultResolver(storage), clock: fakeClock() });
  try {
    await first.unlock(PASSPHRASE);
    assert.equal(first.snapshot().status, "unlocked");
  } finally {
    first.dispose();
  }

  // Refresh = a brand-new session + resolver over the same storage.
  const secondResolver = vaultResolver(storage);
  const second = sessionFor({ resolver: secondResolver, clock: fakeClock() });
  try {
    assert.equal(second.snapshot().status, "locked");
    await assert.rejects(second.resolveCredential(KEY), (error: unknown) => {
      assert.ok(error instanceof CredentialResolutionError);
      assert.equal(error.code, "VAULT_LOCKED");
      return true;
    });
    await second.unlock(PASSPHRASE);
    assert.equal(await second.resolveCredential(KEY), SECRET);
  } finally {
    second.dispose();
  }
  assert.deepEqual(storage.writes, [], "unlocking must never persist a passphrase or state");
});

test("V16 an over-long passphrase is refused before the KDF; the copy names the limit only", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  let unlockCalls = 0;
  const base = vaultResolver(storage);
  const counting: CredentialResolver = {
    source: base.source,
    get locked() {
      return base.locked;
    },
    resolve: (key: string) => base.resolve(key),
    unlock: (passphrase: string) => {
      unlockCalls += 1;
      base.unlock(passphrase);
    },
    lock: () => base.lock(),
    rotate: (options) => base.rotate(options),
    listKeys: () => base.listKeys(),
  };
  const session = createVaultSession({
    resolver: counting,
    idleTimeoutMs: 60_000,
    timers: fakeClock().timers,
    visibility: null,
  });
  try {
    const tooLong = "a".repeat(1025);
    let shown = "";
    await assert.rejects(session.unlock(tooLong), (error: unknown) => {
      shown = describeUnlockFailure(error);
      return true;
    });
    assert.equal(unlockCalls, 0, "an over-long passphrase must not reach the KDF");
    assert.equal(session.snapshot().status, "locked");
    assert.ok(shown.includes("1024"), shown);
    assert.equal(shown.includes("1025"), false, "the input length must not be echoed");
  } finally {
    session.dispose();
  }
});

test("V17 panel flips back to 已锁定 and shows the failure after a DECRYPT_FAILED read", async () => {
  const { win, cleanup } = installDom();
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const clock = fakeClock();
  const resolver = vaultResolver(storage);
  const session = sessionFor({ resolver, clock, idleTimeoutMs: 30_000 });

  const react = await import("react");
  const { createRoot } = await import("react-dom/client");
  const container = win.document.getElementById("root");
  const root = createRoot(container);

  try {
    await react.act(async () => {
      root.render(<VaultUnlockPanel resolver={resolver} session={session} />);
    });
    await react.act(async () => {
      await session.unlock(PASSPHRASE);
    });
    assert.ok(textOf(win, "vault-unlock-status").includes("已解锁"));

    await reseal(storage, OTHER_PASSPHRASE, KEY, SECRET);
    await react.act(async () => {
      await session.resolveCredential(KEY).catch(() => undefined);
    });

    const status = textOf(win, "vault-unlock-status");
    assert.ok(status.includes("已锁定"), status);
    assert.equal(status.includes("已解锁"), false, "the panel must not keep claiming unlocked");
    assert.ok(textOf(win, "vault-unlock-session-error").length > 0, "the panel must show the relock failure");
  } finally {
    await react.act(async () => {
      root.unmount();
    });
    session.dispose();
    cleanup();
  }
});

/* ------------------------------------------------------------------------- *
 * O1 (P3 文案) — 「解锁时口令错」与「解锁后读失败」两句话必须互斥出现.
 *
 * Before the fix the panel derived the relock notice from
 * `lastFailure === UNLOCK_FAILED && resolverCode ∈ {DECRYPT_FAILED,
 * INVALID_ENVELOPE}`, which is exactly the state a *wrong passphrase* leaves
 * behind at unlock time → the first wrong attempt showed 「口令错误」 **and**
 * 「凭据解密失败，会话已回锁」. The session now records `lastLockReason`
 * (`manual` for a failed unlock attempt, `read-failed` for a post-unlock read
 * failure) and the panel reads it, so the two copies are mutually exclusive.
 * ------------------------------------------------------------------------- */

/**
 * Reads the O1 lock-reason through a cast so the same test file compiles on the
 * pre-fix tree too (where the field does not exist yet) — the red run must be a
 * behavioural failure, not a type error.
 */
const lockReasonOf = (session: VaultSession): unknown =>
  (session.snapshot() as unknown as { lastLockReason?: unknown }).lastLockReason;

async function mountPanel(options: { resolver: CredentialResolver; session: VaultSession }) {
  const { win, cleanup } = installDom();
  const react = await import("react");
  const { createRoot } = await import("react-dom/client");
  const container = win.document.getElementById("root");
  const root = createRoot(container);
  const click = (testId: string) =>
    react.act(async () => {
      const node = win.document.querySelector(`[data-testid="${testId}"]`);
      assert.ok(node, `missing ${testId}`);
      node.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });
  const type = (value: string) =>
    react.act(async () => {
      const input = win.document.querySelector('[data-testid="vault-unlock-input"]') as HTMLInputElement;
      assert.ok(input, "missing vault-unlock-input");
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
  const submit = () =>
    react.act(async () => {
      const form = win.document.querySelector('[data-testid="vault-unlock-form"]');
      assert.ok(form, "missing vault-unlock-form");
      form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    });
  const settle = () =>
    react.act(async () => {
      for (let i = 0; i < 200; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const node = win.document.querySelector('[data-testid="vault-unlock-input"]');
        if (node && !(node as HTMLInputElement).disabled) break;
      }
    });
  await react.act(async () => {
    root.render(<VaultUnlockPanel resolver={options.resolver} session={options.session} />);
  });
  return {
    win,
    click,
    type,
    submit,
    settle,
    async unmount() {
      await react.act(async () => {
        root.unmount();
      });
      options.session.dispose();
      cleanup();
    },
  };
}

test("O1-a a wrong passphrase at unlock shows 口令错误 only — no relock sentence", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const session = sessionFor({ resolver: vaultResolver(storage), clock: fakeClock(), idleTimeoutMs: 60_000 });
  const panel = await mountPanel({ resolver: vaultResolver(storage), session });
  try {
    await panel.click("vault-unlock-toggle");
    await panel.type("wrong-passphrase-42");
    await panel.submit();
    await panel.settle();

    const error = textOf(panel.win, "vault-unlock-error");
    assert.ok(error.includes("口令错误"), error);
    assert.equal(
      panel.win.document.querySelector('[data-testid="vault-unlock-session-error"]') === null,
      true,
      "a wrong passphrase must not be reported as a post-unlock read failure",
    );
    assert.equal(/会话已回锁/.test(textOf(panel.win, "vault-unlock-panel")), false);
    const snapshot = session.snapshot();
    assert.equal(snapshot.status, "locked");
    assert.equal(snapshot.lastFailure, "UNLOCK_FAILED");
    assert.equal(snapshot.lastFailureResolverCode, "DECRYPT_FAILED");
    assert.equal(lockReasonOf(session), "manual", "a failed unlock attempt locks for `manual`, not `read-failed`");
  } finally {
    await panel.unmount();
  }
});

test("O1-b a read failure after unlock shows the relock sentence only — no 口令错误", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const session = sessionFor({ resolver: vaultResolver(storage), clock: fakeClock(), idleTimeoutMs: 60_000 });
  const panel = await mountPanel({ resolver: vaultResolver(storage), session });
  try {
    await panel.click("vault-unlock-toggle");
    await panel.type(PASSPHRASE);
    await panel.submit();
    await panel.settle();
    assert.ok(textOf(panel.win, "vault-unlock-status").includes("已解锁"));

    await reseal(storage, OTHER_PASSPHRASE, KEY, SECRET);
    await (await import("react")).act(async () => {
      await session.resolveCredential(KEY).catch(() => undefined);
    });

    const relock = textOf(panel.win, "vault-unlock-session-error");
    assert.ok(relock.includes("会话已回锁"), relock);
    assert.ok(textOf(panel.win, "vault-unlock-status").includes("已锁定"));
    assert.equal(textOf(panel.win, "vault-unlock-error").includes("口令错误"), false);
    const snapshot = session.snapshot();
    assert.equal(snapshot.lastFailure, "UNLOCK_FAILED");
    assert.equal(snapshot.lastFailureResolverCode, "DECRYPT_FAILED");
    assert.equal(lockReasonOf(session), "read-failed");
  } finally {
    await panel.unmount();
  }
});

test("O1-c the two sentences are mutually exclusive across the read-failure → retry transition", async () => {
  const storage = new FakeStorage();
  await seed(storage, PASSPHRASE, KEY, SECRET);
  const session = sessionFor({ resolver: vaultResolver(storage), clock: fakeClock(), idleTimeoutMs: 60_000 });
  const panel = await mountPanel({ resolver: vaultResolver(storage), session });
  const both = () =>
    textOf(panel.win, "vault-unlock-session-error").includes("会话已回锁") &&
    textOf(panel.win, "vault-unlock-error").includes("口令错误");
  try {
    await panel.click("vault-unlock-toggle");
    await panel.type(PASSPHRASE);
    await panel.submit();
    await panel.settle();
    await reseal(storage, OTHER_PASSPHRASE, KEY, SECRET);
    await (await import("react")).act(async () => {
      await session.resolveCredential(KEY).catch(() => undefined);
    });
    assert.ok(textOf(panel.win, "vault-unlock-session-error").includes("会话已回锁"));
    assert.equal(both(), false, "the relock sentence and 口令错误 must never render together");

    // Retry with a wrong passphrase: the stale relock sentence must be gone.
    await panel.click("vault-unlock-toggle");
    await panel.type("wrong-passphrase-42");
    await panel.submit();
    await panel.settle();

    assert.equal(
      panel.win.document.querySelector('[data-testid="vault-unlock-session-error"]') === null,
      true,
      "the relock sentence must not survive into the next unlock attempt",
    );
    assert.ok(textOf(panel.win, "vault-unlock-error").includes("口令错误"));
    assert.equal(both(), false);
    assert.equal(lockReasonOf(session), "manual");
  } finally {
    await panel.unmount();
  }
});
