/**
 * App-layer read-only host health wiring (OA-P0-57A).
 *
 * The bridge is created at app startup and its structured health snapshot is
 * published on `globalThis.__oaHostHealth` so tools/state selectors can read
 * it without any UI styling or copy changes. This module is a plain state
 * adapter: it never renders anything and never starts execution by itself.
 */

import {
  createHostBridge,
  type HostBridge,
  type HostHealth,
  type HostBridgeOptions,
} from "../execution/host-bridge.ts";

export interface HostHealthStore {
  readonly bridge: HostBridge;
  snapshot(): HostHealth;
  subscribe(listener: (health: HostHealth) => void): () => void;
}

type GlobalWithHostHealth = typeof globalThis & {
  __oaHostHealth?: HostHealthStore;
};

function globals(): GlobalWithHostHealth {
  return globalThis as GlobalWithHostHealth;
}

export function createHostHealthStore(options: HostBridgeOptions = {}): HostHealthStore {
  const bridge = createHostBridge(options);
  return {
    bridge,
    snapshot: () => bridge.health(),
    subscribe: (listener) => bridge.subscribe(listener),
  };
}

/** Install once at app startup; idempotent for the same tab. */
export function installAppHostBridge(store?: HostHealthStore): HostHealthStore {
  const installed = store ?? globals().__oaHostHealth ?? createHostHealthStore();
  globals().__oaHostHealth = installed;
  void installed.bridge.probe();
  return installed;
}

export function getInstalledHostHealthStore(): HostHealthStore | null {
  return globals().__oaHostHealth ?? null;
}

/** State selector used by app/tool callers; null before installation. */
export function selectHostHealth(): HostHealth | null {
  return getInstalledHostHealthStore()?.snapshot() ?? null;
}
