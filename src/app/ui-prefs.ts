/**
 * Browser-local *layout* preferences (non-secret).
 *
 * The right panel is a settings surface, not a permanent third column: it never
 * takes ~360px of the first screen. The default is always *closed*.
 *
 *   stored choice ("open"/"closed")  →  wins (the user's toggle is remembered)
 *   otherwise                        →  closed
 *
 * Nothing is derived from setup state any more: an unconfigured first run no
 * longer pops the panel open. Guidance is a one-line entry in the empty state
 * (it opens the panel on click), so the layout stays the same either way.
 *
 * Only the boolean the user actually clicked is written.
 *
 * Ownership: App shell (Wave 3) layout.
 */

/** Same shape/precedent as the other `oa-*` browser-local keys. */
export const RIGHT_PANEL_PREF_KEY = "oa-ui-right-panel-v1";

export type RightPanelPreference = "open" | "closed";

interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function preferenceStorage(): PreferenceStorage | null {
  const candidate = (globalThis as { localStorage?: PreferenceStorage }).localStorage;
  return candidate ?? null;
}

/** `null` = never expressed a preference (the panel then starts collapsed). */
export function loadRightPanelPreference(storage: PreferenceStorage | null = preferenceStorage()): RightPanelPreference | null {
  try {
    const raw = storage?.getItem(RIGHT_PANEL_PREF_KEY);
    return raw === "open" || raw === "closed" ? raw : null;
  } catch {
    // Private mode / disabled storage: fall back to the collapsed default.
    return null;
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

/** Stored choice wins; otherwise the panel starts collapsed. */
export function resolveRightPanelOpen(preference: RightPanelPreference | null): boolean {
  return preference === "open";
}
