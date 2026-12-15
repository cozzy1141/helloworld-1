/**
 * Dark/light theme tests (2026-12-05).
 *
 * Covers: stored-choice-wins resolution, localStorage persistence, system
 * `prefers-color-scheme` follow (initial + live change), the in-UI toggle,
 * the grayscale-ladder / low-saturation palette with >=4.5:1 body-text
 * pairs, a no-hardcoded-color audit of the live UI sources, and the boot
 * shell / CSP hash alignment for the inline theme scripts.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
// @ts-ignore jsdom has no bundled types in this repo (same as the existing DOM harness).
import { JSDOM } from "jsdom";

import {
  OA_THEME_CSS,
  OA_THEME_PALETTE,
  OA_THEME_STORAGE_KEY,
  applyOaTheme,
  contrastRatio,
  hslSaturation,
  isOaTheme,
  persistOaTheme,
  readStoredOaTheme,
  resolveInitialOaTheme,
  resolveOaTheme,
} from "../src/ui/theme.ts";
import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    map,
  };
}

const GRAY_VARS = [
  "--oa-bg", "--oa-surface", "--oa-surface-2", "--oa-surface-3", "--oa-border",
  "--oa-border-strong", "--oa-text", "--oa-text-secondary", "--oa-text-muted", "--oa-on-accent",
];
const AUX_VARS = [
  "--oa-accent", "--oa-accent-bg", "--oa-accent-border",
  "--oa-success", "--oa-success-bg", "--oa-success-border",
  "--oa-warning", "--oa-warning-bg", "--oa-warning-border",
  "--oa-error", "--oa-error-bg", "--oa-error-border", "--oa-highlight",
];

const PALETTE_VALUES = new Set(
  [...Object.values(OA_THEME_PALETTE.light), ...Object.values(OA_THEME_PALETTE.dark)]
    .filter((value) => value.startsWith("#"))
    .map((value) => value.toLowerCase()),
);

/**
 * v2 palette (cba52ef): the neutral ladder is a warm cream (light) / deep
 * slate (dark) tint rather than a pure-gray ramp, so "is gray" is expressed as
 * "low chroma + one shared hue family" instead of exact channel equality.
 */
function rgbOf(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** Relative chroma: (max channel - min channel) / 255 — 0 is a pure gray. */
function chroma(hex: string): number {
  const [r, g, b] = rgbOf(hex);
  return (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
}

function hue(hex: string): number {
  const [r, g, b] = rgbOf(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta === 0) return 0;
  let h: number;
  if (max === r) h = ((g - b) / delta) % 6;
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

test("resolution: stored choice wins, otherwise system preference", () => {
  assert.equal(resolveOaTheme("dark", false), "dark");
  assert.equal(resolveOaTheme("dark", true), "dark");
  assert.equal(resolveOaTheme("light", true), "light");
  assert.equal(resolveOaTheme("light", false), "light");
  assert.equal(resolveOaTheme(null, true), "dark");
  assert.equal(resolveOaTheme(null, false), "light");
  assert.equal(resolveOaTheme(undefined, true), "dark");
  assert.equal(resolveOaTheme("blue", true), "dark", "invalid stored value falls back to system");
  assert.equal(resolveOaTheme("", false), "light");
  assert.equal(isOaTheme("dark"), true);
  assert.equal(isOaTheme("DARK"), false);
});

test("persistence: localStorage round-trip, refresh keeps choice, failures are safe", () => {
  assert.equal(OA_THEME_STORAGE_KEY, "oa-theme");
  const storage = memoryStorage();
  assert.equal(readStoredOaTheme(storage as never), null);
  assert.equal(persistOaTheme("dark", storage as never), true);
  assert.equal(storage.map.get("oa-theme"), "dark");
  assert.equal(readStoredOaTheme(storage as never), "dark");
  // Refresh: a fresh resolve reads the same storage and keeps the choice
  // even when the system preference now disagrees.
  const darkWin = { matchMedia: () => ({ matches: false }) };
  assert.equal(resolveInitialOaTheme({ storage: storage as never, win: darkWin }), "dark");
  // No stored choice -> system decides.
  const empty = memoryStorage();
  assert.equal(resolveInitialOaTheme({ storage: empty as never, win: darkWin }), "light");
  assert.equal(
    resolveInitialOaTheme({ storage: empty as never, win: { matchMedia: () => ({ matches: true }) } }),
    "dark",
  );
  // Throwing storage (private mode / quota): read -> null, write -> false, never throws.
  const hostile = {
    getItem: () => { throw new Error("denied"); },
    setItem: () => { throw new Error("denied"); },
  };
  assert.equal(readStoredOaTheme(hostile as never), null);
  assert.equal(persistOaTheme("light", hostile as never), false);
  assert.equal(resolveInitialOaTheme({ storage: hostile as never, win: darkWin }), "light");
});

test("applyOaTheme stamps <html> dataset + colorScheme and tolerates missing DOM", () => {
  const doc = { documentElement: { dataset: {} as Record<string, string>, style: {} as Record<string, string> } };
  assert.equal(applyOaTheme("dark", doc as never), "dark");
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(doc.documentElement.style.colorScheme, "dark");
  applyOaTheme("light", doc as never);
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.equal(doc.documentElement.style.colorScheme, "light");
  assert.equal(applyOaTheme("dark", undefined), "dark");
});

test("palette: tinted neutrals share one hue family, auxiliaries stay low-chroma, text pairs >= 4.5:1", () => {
  for (const theme of ["light", "dark"] as const) {
    const p = OA_THEME_PALETTE[theme];
    for (const name of GRAY_VARS) {
      assert.ok(chroma(p[name]) <= 0.2, `${theme} ${name} is not a restrained neutral (chroma ${chroma(p[name]).toFixed(3)}): ${p[name]}`);
    }
    const hues = GRAY_VARS.map((name) => hue(p[name]));
    const spread = Math.max(...hues) - Math.min(...hues);
    assert.ok(spread <= 12, `${theme} neutral hues drift across ${spread.toFixed(1)}° (> 12°): ${GRAY_VARS.map((n, i) => `${n}=${hues[i].toFixed(0)}°`).join(", ")}`);
    for (const name of AUX_VARS) {
      assert.ok(chroma(p[name]) <= 0.25, `${theme} ${name} chroma ${chroma(p[name]).toFixed(3)} > 0.25: ${p[name]}`);
    }
    const pairs: Array<[string, string]> = [
      ["--oa-text", "--oa-surface"], ["--oa-text", "--oa-bg"], ["--oa-text", "--oa-surface-2"],
      ["--oa-text", "--oa-surface-3"], ["--oa-text", "--oa-accent-bg"], ["--oa-text", "--oa-success-bg"],
      ["--oa-text", "--oa-warning-bg"], ["--oa-text", "--oa-error-bg"], ["--oa-text", "--oa-highlight"],
      ["--oa-text-secondary", "--oa-surface"], ["--oa-text-secondary", "--oa-bg"],
      ["--oa-text-muted", "--oa-surface"], ["--oa-text-muted", "--oa-bg"], ["--oa-text-muted", "--oa-surface-2"],
      ["--oa-accent", "--oa-surface"], ["--oa-accent", "--oa-bg"], ["--oa-accent", "--oa-accent-bg"],
      ["--oa-on-accent", "--oa-accent"],
      ["--oa-success", "--oa-surface"], ["--oa-success", "--oa-success-bg"],
      ["--oa-warning", "--oa-surface"], ["--oa-warning", "--oa-warning-bg"],
      ["--oa-error", "--oa-surface"], ["--oa-error", "--oa-error-bg"],
      ["--oa-code-text", "--oa-code-bg"],
    ];
    for (const [fg, bg] of pairs) {
      const ratio = contrastRatio(p[fg], p[bg]);
      assert.ok(ratio >= 4.5, `${theme} ${fg} on ${bg} = ${ratio.toFixed(2)}:1 < 4.5:1`);
    }
  }
  // The emitted stylesheet carries every token for both themes.
  assert.match(OA_THEME_CSS, /:root\[data-theme="dark"\]/);
  assert.match(OA_THEME_CSS, /\.oa-app\[data-theme="dark"\]/);
  for (const theme of ["light", "dark"] as const) {
    for (const [name, value] of Object.entries(OA_THEME_PALETTE[theme])) {
      assert.ok(OA_THEME_CSS.includes(`${name}: ${value}`), `CSS missing ${name}: ${value} (${theme})`);
    }
  }
});

function repoFile(...parts: string[]): string {
  const candidates = [
    process.env.OA_REPO_ROOT ? join(process.env.OA_REPO_ROOT, ...parts) : "",
    join(process.cwd(), ...parts),
    join(dirname(fileURLToPath(import.meta.url)), "..", ...parts),
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", ...parts),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error(`repo file not found: ${parts.join("/")} (tried ${candidates.join(", ")})`);
}

test("source audit: live UI sources carry no hardcoded colors outside var() tokens", () => {
  const files = [
    "src/app/wave3-app.tsx",
    "src/ui/Approval.tsx", "src/ui/BudgetGate.tsx", "src/ui/Composer.tsx",
    "src/ui/CronPanel.tsx", "src/ui/DiffPreview.tsx", "src/ui/GlobalSearch.tsx",
    "src/ui/McpServerConfig.tsx", "src/ui/McpToolsPanel.tsx", "src/ui/SessionTree.tsx",
    "src/ui/TaskPanel.tsx", "src/ui/Terminal.tsx",
    "src/ui/ThemeToggle.tsx",
  ];
  for (const rel of files) {
    const src = readFileSync(repoFile(rel), "utf8");
    assert.ok(src.includes("var(--oa-") || !src.includes("color"), `${rel} should use theme tokens`);
    // Strip var(--oa-x, fallback) / var(--oa-x) — token definitions live only in theme.ts.
    const stripped = src
      .replace(/var\(--[a-z0-9-]+(?:\s*,\s*(?:[^()]|\([^()]*\))*)?\)/gi, "");
    const leaked = stripped.match(/#[0-9a-fA-F]{6,8}\b/g) ?? [];
    assert.deepEqual(leaked, [], `${rel} still hardcodes colors: ${leaked.join(", ")}`);
    assert.ok(!/rgba\(\s*(14|15|17|80|156|220)\s*,/.test(src), `${rel} still uses saturated rgba`);
  }
});

test("boot shell + CSP: inline theme scripts are hash-aligned, colors are palette values", () => {
  const worker = readFileSync(repoFile("src/index.js"), "utf8");
  const inlineHashes = (html: string): string[] =>
    [...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)].map(
      (m) => "sha256-" + createHash("sha256").update(m[1]).digest("base64"),
    );
  for (const page of ["public/index.html", "public/logs.html"]) {
    const html = readFileSync(repoFile(page), "utf8");
    assert.ok(html.includes("localStorage.getItem('oa-theme')"), `${page} boot script must read stored theme`);
    assert.ok(html.includes("prefers-color-scheme: dark"), `${page} boot script must follow system`);
    for (const hash of inlineHashes(html)) {
      assert.ok(worker.includes(`'${hash}'`), `${page} inline script ${hash} missing from ASSET_CSP`);
    }
    const hexes = html.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
    for (const hex of hexes) {
      assert.ok(PALETTE_VALUES.has(hex.toLowerCase()), `${page} boot color ${hex} is not an OA_THEME_PALETTE value`);
    }
  }
  const index = readFileSync(repoFile("public/index.html"), "utf8");
  for (const expected of ["#0d1620", "#f6f2e9", "#80b7ac", "#38695f", "#9daec0", "#6c6556"]) {
    assert.ok(index.includes(expected), `index boot shell missing ${expected}`);
  }
  assert.ok(!index.includes("#5ae6a0") && !index.includes("#2563eb"), "old saturated boot colors must be gone");
  // Legacy stylesheet variables follow the same tokens and contain no saturated hex.
  const css = readFileSync(repoFile("public/assets/index-7282b95bd7.css"), "utf8");
  assert.ok(css.includes("--canvas: #111111") && css.includes("--canvas: #f4f4f4"));
  assert.ok(css.includes("--accent: #93b3ad") && css.includes("--accent: #4f6f6a"));
  for (const hex of css.match(/#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?\b/g) ?? []) {
    assert.ok(hslSaturation(hex.slice(0, 7)) <= 0.35, `legacy css saturated color ${hex}`);
  }
});

/* --- DOM harness (mirrors tests/ui_beautify.test.tsx) --- */

function installDom(systemDark: boolean) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  let dark = systemDark;
  const listeners = new Set<(e: { matches: boolean }) => void>();
  const matchMedia = (query: string) => ({
    matches: query.includes("dark") ? dark : !dark,
    media: query,
    addEventListener: (_: string, cb: (e: { matches: boolean }) => void) => { listeners.add(cb); },
    removeEventListener: (_: string, cb: (e: { matches: boolean }) => void) => { listeners.delete(cb); },
    addListener: (cb: (e: { matches: boolean }) => void) => { listeners.add(cb); },
    removeListener: (cb: (e: { matches: boolean }) => void) => { listeners.delete(cb); },
  });
  win.matchMedia = matchMedia;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of [
    "window", "document", "Node", "Event", "MouseEvent", "HTMLElement",
    "HTMLInputElement", "HTMLTextAreaElement", "HTMLButtonElement", "navigator", "localStorage", "matchMedia",
  ]) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, {
      configurable: true, writable: true,
      value: key === "matchMedia" ? matchMedia : win[key],
    });
  }
  return {
    win,
    setSystemDark: (next: boolean) => {
      dark = next;
      for (const cb of [...listeners]) cb({ matches: next });
    },
    cleanup: () => {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

test("SSR: shell renders with a light default and the theme toggle", async () => {
  const services = await createWave3Services();
  try {
    const html = renderToStaticMarkup(createElement(Wave3App, { services }));
    assert.match(html, /data-testid="theme-toggle"/);
    assert.match(html, /data-theme-value="light"/);
    assert.ok(html.includes("--oa-bg: #0d1620"), "dark tokens present in style block");
    assert.ok(html.includes("--oa-bg: #f6f2e9"), "light tokens present in style block");
    assert.ok(html.includes('aria-label="切换到深色主题"'), "toggle offers dark in light theme via aria-label");
    assert.ok(html.includes('data-icon="dark"'), "toggle renders the target theme icon");
    assert.equal(/>深色</.test(html), false, "toggle is icon-only, no visible 深色 text");
  } finally {
    services.ticker.stop();
  }
});

test("UI: toggle switches, persists to localStorage, and survives remount (refresh)", async () => {
  const dom = installDom(true); // system dark, nothing stored
  const react = await import("react");
  const client = await import("react-dom/client");
  const services = await createWave3Services();
  const rootEl = dom.win.document.getElementById("root");
  const root = client.createRoot(rootEl);
  const appEl = () => dom.win.document.querySelector('[data-testid="wave3-app"]');
  const toggle = () => dom.win.document.querySelector('[data-testid="theme-toggle"]');
  try {
    await react.act(async () => { root.render(react.createElement(Wave3App, { services })); });
    assert.equal(appEl()?.getAttribute("data-theme"), "dark", "initial follows system dark");
    assert.equal(dom.win.document.documentElement.dataset.theme, "dark");
    assert.equal(toggle()?.textContent, "", "icon-only toggle has no visible text");
    assert.equal(toggle()?.getAttribute("aria-label"), "切换到浅色主题");
    assert.equal(toggle()?.getAttribute("title"), "切换到浅色主题");
    assert.equal(toggle()?.getAttribute("data-icon"), "light");
    assert.ok(toggle()?.querySelector('svg[data-icon="light"]'), "sun icon is rendered");
    assert.equal(dom.win.localStorage.getItem("oa-theme"), null, "system follow must not persist");

    await react.act(async () => {
      toggle()?.dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(appEl()?.getAttribute("data-theme"), "light", "click switches to light");
    assert.equal(dom.win.localStorage.getItem("oa-theme"), "light", "choice persisted");
    assert.equal(dom.win.document.documentElement.dataset.theme, "light");
    assert.equal(toggle()?.textContent, "", "icon-only toggle has no visible text");
    assert.equal(toggle()?.getAttribute("aria-label"), "切换到深色主题");
    assert.equal(toggle()?.getAttribute("title"), "切换到深色主题");
    assert.equal(toggle()?.getAttribute("data-icon"), "dark");
    assert.ok(toggle()?.querySelector('svg[data-icon="dark"]'), "moon icon is rendered");

    await react.act(async () => { root.unmount(); });
    // Refresh: system flipped to light-side preference source would say dark
    // here (still dark stub) — stored light must still win on a fresh mount.
    const root2 = client.createRoot(rootEl);
    await react.act(async () => { root2.render(react.createElement(Wave3App, { services })); });
    assert.equal(appEl()?.getAttribute("data-theme"), "light", "stored choice survives remount");
    await react.act(async () => {
      toggle()?.dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(appEl()?.getAttribute("data-theme"), "dark");
    assert.equal(dom.win.localStorage.getItem("oa-theme"), "dark");
    await react.act(async () => { root2.unmount(); });
  } finally {
    services.ticker.stop();
    dom.cleanup();
  }
});

test("UI: without a stored choice, live system preference changes are followed (not persisted)", async () => {
  const dom = installDom(true);
  const react = await import("react");
  const client = await import("react-dom/client");
  const services = await createWave3Services();
  const root = client.createRoot(dom.win.document.getElementById("root"));
  try {
    await react.act(async () => { root.render(react.createElement(Wave3App, { services })); });
    const appEl = () => dom.win.document.querySelector('[data-testid="wave3-app"]');
    assert.equal(appEl()?.getAttribute("data-theme"), "dark");
    await react.act(async () => { dom.setSystemDark(false); });
    assert.equal(appEl()?.getAttribute("data-theme"), "light", "system change to light followed");
    assert.equal(dom.win.localStorage.getItem("oa-theme"), null, "system follow writes nothing");
    await react.act(async () => { dom.setSystemDark(true); });
    assert.equal(appEl()?.getAttribute("data-theme"), "dark", "system change back to dark followed");
    await react.act(async () => { root.unmount(); });
  } finally {
    services.ticker.stop();
    dom.cleanup();
  }
});
