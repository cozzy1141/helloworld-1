/**
 * Browser-local *layout* preferences (non-secret).
 *
 * The right panel is a setup surface, not a permanent third column: a user who
 * has already pointed the app at a gateway + key does not need ~360px of it on
 * every load. So the panel's default is derived, never hardcoded:
 *
 *   stored choice ("open"/"closed")  →  wins (the user's toggle is remembered)
 *   otherwise, setup complete        →  closed
 *   otherwise, still unconfigured    →  open (the only guidance entry point)
 *
 * Only the boolean the user actually clicked is written; the readiness default
 * is recomputed on every load so a stale "open" from first-run guidance cannot
 * outlive the setup it was guiding.
 *
 * Ownership: App shell (Wave 3) layout.
 */

/** Same shape/precedent as the other `oa-*` browser-local keys. */
export const RIGHT_PANEL_PREF_KEY = "oa-ui-right-panel-v1";

/**
 * "This browser has been pointed at a gateway + key at least once" (a boolean,
 * never key material). Needed because the key itself is memory/vault-only and
 * does not survive a reload: without this marker a configured reload would look
 * unconfigured and pop the guidance panel open again.
 */
export const SETUP_DONE_KEY = "oa-ui-setup-done-v1";

export type RightPanelPreference = "open" | "closed";

interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function preferenceStorage(): PreferenceStorage | null {
  const candidate = (globalThis as { localStorage?: PreferenceStorage }).localStorage;
  return candidate ?? null;
}

/** `null` = never expressed a preference (default stays derived from setup state). */
export function loadRightPanelPreference(storage: PreferenceStorage | null = preferenceStorage()): RightPanelPreference | null {
  try {
    const raw = storage?.getItem(RIGHT_PANEL_PREF_KEY);
    return raw === "open" || raw === "closed" ? raw : null;
  } catch {
    // Private mode / disabled storage: fall back to the derived default.
    return null;
  }
}

/** Records that setup completed in this browser (idempotent, no key material). */
export function markSetupDone(storage: PreferenceStorage | null = preferenceStorage()): void {
  try {
    storage?.setItem(SETUP_DONE_KEY, "1");
  } catch {
    /* storage unavailable — the derived default just stays "unconfigured" */
  }
}

export function isSetupMarkedDone(storage: PreferenceStorage | null = preferenceStorage()): boolean {
  try {
    return storage?.getItem(SETUP_DONE_KEY) === "1";
  } catch {
    return false;
  }
}

/** Persisting a toggle must never break the toggle itself. */
export function saveRightPanelPreference(
  open: boolean,
  storage: PreferenceStorage | null = preferenceStorage(),
): void {
  try {
    storage?.setItem(RIGHT_PANEL_PREF_KEY, open ? "open" : "closed");
  } catch {
    /* storage unavailable — the in-memory state still reflects the click */
  }
}

/** Stored choice wins; otherwise open only while setup is incomplete. */
export function resolveRightPanelOpen(
  preference: RightPanelPreference | null,
  setupComplete: boolean,
): boolean {
  if (preference) return preference === "open";
  return !setupComplete;
}
