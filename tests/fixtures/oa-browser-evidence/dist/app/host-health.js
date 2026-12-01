/**
 * App-layer read-only host health wiring (OA-P0-57A).
 *
 * The bridge is created at app startup and its structured health snapshot is
 * published on `globalThis.__oaHostHealth` so tools/state selectors can read
 * it without any UI styling or copy changes. This module is a plain state
 * adapter: it never renders anything and never starts execution by itself.
 */
import { createHostBridge, } from "../execution/host-bridge.ts";
function globals() {
    return globalThis;
}
export function createHostHealthStore(options = {}) {
    const bridge = createHostBridge(options);
    return {
        bridge,
        snapshot: () => bridge.health(),
        subscribe: (listener) => bridge.subscribe(listener),
    };
}
/** Install once at app startup; idempotent for the same tab. */
export function installAppHostBridge(store) {
    const installed = store ?? globals().__oaHostHealth ?? createHostHealthStore();
    globals().__oaHostHealth = installed;
    void installed.bridge.probe();
    return installed;
}
export function getInstalledHostHealthStore() {
    return globals().__oaHostHealth ?? null;
}
/** State selector used by app/tool callers; null before installation. */
export function selectHostHealth() {
    return getInstalledHostHealthStore()?.snapshot() ?? null;
}
