/**
 * OA-GAP-Q5 × vault eviction cross-surface (OA-GAPQ5 eviction fix, 2026-12-06).
 *
 * Regression suite for the cross-face found by the Q5 step-6 verify
 * (69bac4a, OA-GAPQ5-PARTIAL): in vault mode a page reload restores
 * `apiKey=""` in settings state (memory-only contract) while the real key
 * lives only in the vault entry. The first settings patch after reload —
 * Q5's thinking-level select is the new high-frequency trigger, but any
 * non-key patch does it — went through the generic `applySettings`, whose
 * vault-write condition (`next.apiKey !== vaultPersistedKeyRef.current`,
 * i.e. `"" !== null`) persisted the carried empty string over the vault
 * entry. The next generation then failed closed with UNKNOWN_KEY and never
 * reached the proxy, until the operator re-typed the key.
 *
 * Pinned behaviour:
 *   E1 reload -> generate OK -> change thinking -> generate still OK, the
 *      proxy envelope carries the new level, and the vault entry still
 *      resolves to the seeded key (no eviction by a non-key patch).
 *   E2 a non-key patch of another field (gateway base URL) likewise never
 *      overwrites the vault entry with the carried empty key.
 *   E3 the explicit-clear contract is preserved: editing the API-key field
 *      itself to empty still overwrites the vault entry, and resolution
 *      fails closed UNKNOWN_KEY instead of resurrecting the old key
 *      (the UI face of oa_vault_providerkey_write K4).
 *
 * Real Wave3App in jsdom, real vault resolver (memory storage, reduced KDF
 * for tests only), real generation turn against a captured mock fetch.
 * Sentinel strings only. No real credential material anywhere in this file.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import {
  createCredentialResolver,
  CredentialResolutionError,
  type CredentialResolver,
} from "../src/execution/host-credentials.ts";
import type { VaultStorage } from "../src/execution/secret-vault.ts";
import { PROVIDER_CREDENTIAL_KEY } from "../src/providers/credential.ts";
import { SETTINGS_KEY } from "../src/providers/settings.ts";
import { resetSecretSink } from "../src/execution/secret-sink.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: any };
};

/** Reduced KDF for tests only; production parameters are untouched. */
const ITERATIONS = 2_000;
const PASS = "gapq5-eviction-passphrase-sentinel";
const SENTINEL = "sentinel-provider-key-gapq5-eviction-001";
const TYPED = "sentinel-typed-key-gapq5-eviction-002";

function memoryVaultStorage(): VaultStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

async function seededVault(): Promise<{ storage: ReturnType<typeof memoryVaultStorage>; resolver: CredentialResolver }> {
  const storage = memoryVaultStorage();
  const resolver = createCredentialResolver({ source: "vault", storage, iterations: ITERATIONS, passphrase: PASS });
  assert.equal(typeof resolver.put, "function");
  await resolver.put!(PROVIDER_CREDENTIAL_KEY, SENTINEL);
  assert.equal(await resolver.resolve(PROVIDER_CREDENTIAL_KEY), SENTINEL, "seed: vault holds the sentinel");
  return { storage, resolver };
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

const STREAM_BODY =
  sse({ id: "chatcmpl-ev", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }) +
  sse({ id: "chatcmpl-ev", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { content: "OK" } }] }) +
  sse({ id: "chatcmpl-ev", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }) +
  "data: [DONE]\n\n";

interface Harness {
  win: any;
  requests: Array<{ url: string; envelope: any }>;
  unmount: () => Promise<void>;
  cleanup: () => void;
  stopTicker: () => void;
}

async function mountVaultApp(resolver: CredentialResolver): Promise<Harness> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://127.0.0.1:8765/" });
  const win = dom.window as any;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of ["window", "document", "Node", "Event", "MouseEvent", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLButtonElement", "navigator", "localStorage"]) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === "window" ? win : win[key] });
  }
  saved.push(["IS_REACT_ACT_ENVIRONMENT", Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT")]);
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });

  // Reload state: non-secret fields persisted, no apiKey anywhere (the
  // session sink starts empty, exactly like a fresh page load).
  resetSecretSink();
  win.localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({ provider: "deepseek", modelId: "deepseek-flash", baseUrl: "https://gateway.example/v1", thinkingLevel: "off" }),
  );

  const requests: Array<{ url: string; envelope: any }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    requests.push({ url, envelope: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(STREAM_BODY, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof globalThis.fetch;

  const react = await import("react");
  const reactDomClient = await import("react-dom/client");
  const appModule = await import("../src/app/wave3-app.tsx");
  const services = await appModule.createWave3Services({
    opencodeSessionId: "11111111-2222-4333-8444-555555555555",
    credentialResolver: resolver,
    credentialKey: PROVIDER_CREDENTIAL_KEY,
  });
  const root = reactDomClient.createRoot(win.document.getElementById("root"));
  await react.act(async () => {
    root.render(react.createElement(appModule.Wave3App, { services }));
  });
  return {
    win,
    requests,
    unmount: async () => {
      await react.act(async () => {
        root.unmount();
      });
    },
    cleanup: () => {
      globalThis.fetch = originalFetch;
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
      resetSecretSink();
    },
    stopTicker: () => services.ticker.stop(),
  };
}

/** Let fire-and-forget vault writes land (reduced-KDF AES-GCM round-trips). */
async function flushVaultWrites(): Promise<void> {
  const react = await import("react");
  await react.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 750));
  });
}

async function sendAndCatch(h: Harness, text: string, expectedCount: number): Promise<void> {
  const react = await import("react");
  const win = h.win;
  const textarea = win.document.querySelector("textarea[aria-label='Message']");
  assert.ok(textarea, "composer textarea present");
  const textSetter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
  await react.act(async () => {
    textSetter?.call(textarea, text);
    textarea.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  const send = (Array.from(win.document.querySelectorAll("button")) as any[]).find((button) => (button.textContent ?? "").trim() === "Send");
  assert.ok(send, "Send button present");
  await react.act(async () => {
    send!.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
  });
  const deadline = Date.now() + 8000;
  while (h.requests.length < expectedCount && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
}

test("E1: reload -> generate OK -> thinking change -> generate OK (no vault eviction)", { timeout: 30000 }, async () => {
  const { resolver } = await seededVault();
  const h = await mountVaultApp(resolver);
  try {
    const react = await import("react");
    // Baseline (the 69bac4a dogfood control): no settings change after
    // reload, generation resolves straight from the vault entry.
    await sendAndCatch(h, "before thinking change", 1);
    assert.ok(h.requests.length >= 1, "control turn reached the mock /api/proxy fetch");

    // The trigger: first settings patch after reload carries apiKey="".
    const select = h.win.document.querySelector('[data-testid="thinking-level-select"]') as HTMLSelectElement;
    assert.ok(select, "thinking-level select rendered in the model panel");
    const setter = Object.getOwnPropertyDescriptor(h.win.HTMLSelectElement.prototype, "value")?.set;
    await react.act(async () => {
      setter?.call(select, "high");
      select.dispatchEvent(new h.win.Event("change", { bubbles: true }));
    });
    await flushVaultWrites();

    assert.equal(
      await resolver.resolve(PROVIDER_CREDENTIAL_KEY),
      SENTINEL,
      "thinking patch must not overwrite the vault entry with the carried empty key",
    );

    await sendAndCatch(h, "after thinking change", 2);
    assert.ok(h.requests.length >= 2, "post-change turn reached the mock /api/proxy fetch (no UNKNOWN_KEY)");
    assert.equal(h.requests[1].url, "/api/proxy");
    assert.equal(
      h.requests[1].envelope.body.reasoning_effort,
      "high",
      `proxy envelope body carries reasoning_effort=high: ${JSON.stringify(h.requests[1].envelope.body).slice(0, 400)}`,
    );
    assert.deepEqual(h.requests[1].envelope.body.thinking, { type: "enabled" });
  } finally {
    await h.unmount();
    h.stopTicker();
    h.cleanup();
  }
});

test("E2: gateway-base patch after reload does not evict the vault entry", { timeout: 30000 }, async () => {
  const { resolver } = await seededVault();
  const h = await mountVaultApp(resolver);
  try {
    const react = await import("react");
    const input = h.win.document.querySelector('[data-testid="gateway-base"]') as HTMLInputElement;
    assert.ok(input, "gateway base input present");
    const setter = Object.getOwnPropertyDescriptor(h.win.HTMLInputElement.prototype, "value")?.set;
    await react.act(async () => {
      setter?.call(input, "https://gateway.example/v2");
      input.dispatchEvent(new h.win.Event("input", { bubbles: true }));
    });
    await flushVaultWrites();
    assert.equal(
      await resolver.resolve(PROVIDER_CREDENTIAL_KEY),
      SENTINEL,
      "baseUrl patch must not overwrite the vault entry with the carried empty key",
    );
  } finally {
    await h.unmount();
    h.stopTicker();
    h.cleanup();
  }
});

test("E3: explicit clear of the API-key field still overwrites the vault entry (K4 face)", { timeout: 30000 }, async () => {
  const { resolver } = await seededVault();
  const h = await mountVaultApp(resolver);
  try {
    const react = await import("react");
    const input = h.win.document.querySelector('[data-testid="api-key"]') as HTMLInputElement;
    assert.ok(input, "api-key input present");
    const setter = Object.getOwnPropertyDescriptor(h.win.HTMLInputElement.prototype, "value")?.set;
    // Operator explicitly edits the key field: type a new value, then clear it.
    await react.act(async () => {
      setter?.call(input, TYPED);
      input.dispatchEvent(new h.win.Event("input", { bubbles: true }));
    });
    await flushVaultWrites();
    assert.equal(await resolver.resolve(PROVIDER_CREDENTIAL_KEY), TYPED, "explicit key edit lands in the vault");
    await react.act(async () => {
      setter?.call(input, "");
      input.dispatchEvent(new h.win.Event("input", { bubbles: true }));
    });
    await flushVaultWrites();
    await assert.rejects(resolver.resolve(PROVIDER_CREDENTIAL_KEY), (error: unknown) => {
      assert.ok(error instanceof CredentialResolutionError);
      assert.equal((error as CredentialResolutionError).code, "UNKNOWN_KEY");
      return true;
    });
  } finally {
    await h.unmount();
    h.stopTicker();
    h.cleanup();
  }
});
