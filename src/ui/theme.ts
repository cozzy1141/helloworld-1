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
    "--oa-bg": "#f4f4f4",
    "--oa-surface": "#ffffff",
    "--oa-surface-2": "#ececec",
    "--oa-surface-3": "#dedede",
    "--oa-border": "#d9d9d9",
    "--oa-border-strong": "#b8b8b8",
    "--oa-text": "#1a1a1a",
    "--oa-text-secondary": "#3d3d3d",
    "--oa-text-muted": "#5c5c5c",
    "--oa-accent": "#4f6f6a",
    "--oa-accent-bg": "#e7eded",
    "--oa-accent-border": "#b5c1be",
    "--oa-on-accent": "#ffffff",
    "--oa-success": "#476b4f",
    "--oa-success-bg": "#e9edea",
    "--oa-success-border": "#b7c2ba",
    "--oa-warning": "#73613a",
    "--oa-warning-bg": "#f1efe8",
    "--oa-warning-border": "#c9bda0",
    "--oa-error": "#7c4a4a",
    "--oa-error-bg": "#f2ebeb",
    "--oa-error-border": "#cdb0b0",
    "--oa-highlight": "#dedac9",
    "--oa-code-bg": "#ececec",
    "--oa-code-text": "#262626",
    "--oa-scrim": "rgba(0,0,0,.38)",
  },
  dark: {
    "--oa-bg": "#111111",
    "--oa-surface": "#1a1a1a",
    "--oa-surface-2": "#242424",
    "--oa-surface-3": "#2f2f2f",
    "--oa-border": "#333333",
    "--oa-border-strong": "#4d4d4d",
    "--oa-text": "#e8e8e8",
    "--oa-text-secondary": "#c6c6c6",
    "--oa-text-muted": "#ababab",
    "--oa-accent": "#93b3ad",
    "--oa-accent-bg": "#232d2b",
    "--oa-accent-border": "#465550",
    "--oa-on-accent": "#111111",
    "--oa-success": "#9db8a1",
    "--oa-success-bg": "#202b22",
    "--oa-success-border": "#435446",
    "--oa-warning": "#b3a37f",
    "--oa-warning-bg": "#26241f",
    "--oa-warning-border": "#686047",
    "--oa-error": "#c69a9a",
    "--oa-error-bg": "#282222",
    "--oa-error-border": "#6e5555",
    "--oa-highlight": "#5f5943",
    "--oa-code-bg": "#242424",
    "--oa-code-text": "#d9d9d9",
    "--oa-scrim": "rgba(0,0,0,.62)",
  },
};

function cssBlock(selector: string, vars: Record<string, string>): string {
  const lines = Object.entries(vars).map(([name, value]) => `  ${name}: ${value};`);
  return `${selector} {\n${lines.join("\n")}\n}`;
}

/**
 * Token stylesheet. Light is the default on `:root` and `.wb-app`; the dark
 * selectors carry an extra attribute selector so they outrank the light
 * defaults whether the attribute lands on <html> (boot shell / body CSS) or
 * on the `.wb-app` root itself (React state).
 */
export const OA_THEME_CSS = [
  cssBlock(":root, .wb-app", { ...OA_THEME_PALETTE.light, "color-scheme": "light" }),
  cssBlock(':root[data-theme="dark"], .wb-app[data-theme="dark"]', {
    ...OA_THEME_PALETTE.dark,
    "color-scheme": "dark",
  }),
  cssBlock(':root[data-theme="light"], .wb-app[data-theme="light"]', {
    ...OA_THEME_PALETTE.light,
    "color-scheme": "light",
  }),
  `.wb-app input:not([type="radio"]):not([type="checkbox"]), .wb-app select, .wb-app textarea { background-color: var(--oa-surface); color: var(--oa-text); }
.wb-app ::placeholder { color: var(--oa-text-muted); }
.wb-app :focus-visible { outline: 2px solid var(--oa-accent); outline-offset: 2px; }`,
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
