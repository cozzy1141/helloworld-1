/**
 * Theme tokens + resolution (pure frontend, no server dependency).
 *
 * Palette contract (user constraint, 2026-12-05):
 * - Neutrals are a pure grayscale ladder (R=G=B): bg / surface / surface-2 /
 *   surface-3 / border / border-strong / text / text-secondary / text-muted.
 * - Auxiliary colors (accent / success / warning / error) exist only in
 *   low-saturation form: HSL saturation <= 0.35 in tests/theme.test.ts.
 * - Body-text pairs meet >= 4.5:1 in both themes (asserted in the test).
 *
 * Selection contract:
 * - An explicit in-UI choice is persisted in localStorage under
 *   `oa-theme` and wins over the system preference on reload.
 * - With no stored choice, the theme follows `prefers-color-scheme`.
 */

export type OaTheme = "light" | "dark";

export const OA_THEME_STORAGE_KEY = "oa-theme";

export const OA_THEME_PALETTE: Record<OaTheme, Record<string, string>> = {
  light: {
    "--oa-bg": "#f6f2e9",
    "--oa-surface": "#fffdf7",
    "--oa-surface-2": "#f0eadc",
    "--oa-surface-3": "#e5dccb",
    "--oa-border": "#ddd4c2",
    "--oa-border-strong": "#b6ab95",
    "--oa-text": "#201e19",
    "--oa-text-secondary": "#4c463b",
    "--oa-text-muted": "#6c6556",
    "--oa-accent": "#38695f",
    "--oa-accent-bg": "#e2ece7",
    "--oa-accent-border": "#a8c3b9",
    "--oa-on-accent": "#fffdf7",
    "--oa-success": "#3f6949",
    "--oa-success-bg": "#e5ece5",
    "--oa-success-border": "#adc0ae",
    "--oa-warning": "#6d5a35",
    "--oa-warning-bg": "#f2ead8",
    "--oa-warning-border": "#c8b994",
    "--oa-error": "#774545",
    "--oa-error-bg": "#f3e8e6",
    "--oa-error-border": "#caa9a5",
    "--oa-highlight": "#e6dfc9",
    "--oa-code-bg": "#f0eadc",
    "--oa-code-text": "#2b281f",
    "--oa-scrim": "rgba(28,27,22,.34)",
    "--oa-radius-sm": "8px",
    "--oa-radius-lg": "14px",
    "--oa-shadow-sm": "0 1px 3px rgba(45,39,27,.07)",
    "--oa-shadow-md": "0 10px 28px rgba(45,39,27,.14)",
  },
  dark: {
    "--oa-bg": "#0d1620",
    "--oa-surface": "#131e2a",
    "--oa-surface-2": "#1b2937",
    "--oa-surface-3": "#26384a",
    "--oa-border": "#2b3b4c",
    "--oa-border-strong": "#43596e",
    "--oa-text": "#e9f0f7",
    "--oa-text-secondary": "#c5d1dd",
    "--oa-text-muted": "#9daec0",
    "--oa-accent": "#80b7ac",
    "--oa-accent-bg": "#1c3236",
    "--oa-accent-border": "#43685f",
    "--oa-on-accent": "#0d1620",
    "--oa-success": "#9fbaa3",
    "--oa-success-bg": "#1c2f24",
    "--oa-success-border": "#405947",
    "--oa-warning": "#b6a680",
    "--oa-warning-bg": "#26251f",
    "--oa-warning-border": "#665d47",
    "--oa-error": "#c99b9b",
    "--oa-error-bg": "#2a2226",
    "--oa-error-border": "#715456",
    "--oa-highlight": "#5d5843",
    "--oa-code-bg": "#1b2937",
    "--oa-code-text": "#dce6f0",
    "--oa-scrim": "rgba(2,7,12,.62)",
    "--oa-radius-sm": "8px",
    "--oa-radius-lg": "14px",
    "--oa-shadow-sm": "0 1px 3px rgba(0,0,0,.3)",
    "--oa-shadow-md": "0 10px 28px rgba(0,0,0,.42)",
  },
};

function cssBlock(selector: string, vars: Record<string, string>): string {
  const lines = Object.entries(vars).map(([name, value]) => `  ${name}: ${value};`);
  return `${selector} {\n${lines.join("\n")}\n}`;
}

/**
 * Token stylesheet. Light is the default on `:root` and `.oa-app`; the dark
 * selectors carry an extra attribute selector so they outrank the light
 * defaults whether the attribute lands on <html> (boot shell / body CSS) or
 * on the `.oa-app` root itself (React state).
 */
export const OA_THEME_CSS = [
  cssBlock(":root, .oa-app", { ...OA_THEME_PALETTE.light, "color-scheme": "light" }),
  cssBlock(':root[data-theme="dark"], .oa-app[data-theme="dark"]', {
    ...OA_THEME_PALETTE.dark,
    "color-scheme": "dark",
  }),
  cssBlock(':root[data-theme="light"], .oa-app[data-theme="light"]', {
    ...OA_THEME_PALETTE.light,
    "color-scheme": "light",
  }),
  `.oa-app input:not([type="radio"]):not([type="checkbox"]), .oa-app select, .oa-app textarea { background-color: var(--oa-surface); color: var(--oa-text); }
.oa-app ::placeholder { color: var(--oa-text-muted); }
.oa-app :focus-visible { outline: 2px solid var(--oa-accent); outline-offset: 2px; }`,
].join("\n");

export function isOaTheme(value: unknown): value is OaTheme {
  return value === "light" || value === "dark";
}

/** Stored choice wins; otherwise follow the system preference. */
export function resolveOaTheme(stored: string | null | undefined, prefersDark: boolean): OaTheme {
  if (isOaTheme(stored)) return stored;
  return prefersDark ? "dark" : "light";
}

export function nextOaTheme(theme: OaTheme): OaTheme {
  return theme === "dark" ? "light" : "dark";
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | undefined {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage;
  } catch {
    return undefined;
  }
}

export function readStoredOaTheme(storage: StorageLike | undefined = defaultStorage()): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(OA_THEME_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Returns false (without throwing) when storage is unavailable/full. */
export function persistOaTheme(theme: OaTheme, storage: StorageLike | undefined = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(OA_THEME_STORAGE_KEY, theme);
    return true;
  } catch {
    return false;
  }
}

type MediaLike = { matches: boolean };

export function systemPrefersDark(win: { matchMedia?: (query: string) => MediaLike } | undefined = globalThis as never): boolean {
  try {
    return win?.matchMedia?.("(prefers-color-scheme: dark)")?.matches === true;
  } catch {
    return false;
  }
}

export function resolveInitialOaTheme(options?: {
  storage?: StorageLike;
  win?: { matchMedia?: (query: string) => MediaLike };
}): OaTheme {
  const stored = options?.storage ? readStoredOaTheme(options.storage) : readStoredOaTheme();
  return resolveOaTheme(stored, systemPrefersDark(options?.win as never));
}

/** Stamp the theme on <html> so the boot shell + legacy body CSS follow too. */
export function applyOaTheme(
  theme: OaTheme,
  doc: Document | undefined = (globalThis as { document?: Document }).document,
): OaTheme {
  try {
    const root = doc?.documentElement;
    if (root) {
      if (root.dataset) root.dataset.theme = theme;
      if (root.style) root.style.colorScheme = theme;
    }
  } catch {
    // A theme stamp must never break app mount (SSR / locked-down DOM).
  }
  return theme;
}

/* --- contrast helpers (used by the palette tests; pure functions) --- */

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two #rrggbb colors (1..21). */
export function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

/** HSL saturation (0..1) of a #rrggbb color; 0 for pure grays. */
export function hslSaturation(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const l = (max + min) / 2;
  return l > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);
}
