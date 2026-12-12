/**
 * OA-DARK-RESIDUAL (reports/oa-dark-residual-20261206.md), residual A9.
 *
 * conv 3595 (production re-verify) and conv 3561 (code-face re-verify)
 * both noted: the worker-served standalone pages `/container`
 * (CONTAINER_HTML) and `/lab` (LAB_HTML) in src/index.js carried
 * high-saturation hardcoded colors that did not follow the theme —
 * 4 distinct colors in /container and 21 in /lab with HSL saturation
 * > 0.35, pre-existing before the darkmode merge.
 *
 * This suite locks the implementation fix:
 *  R1 — no hex color in either template has HSL saturation > 0.35,
 *       and every hex used is a value from OA_THEME_PALETTE
 *       (src/ui/theme.ts), light or dark.
 *  R2 — both pages define the full --oa-* token set for light on
 *       `:root` and dark on `:root[data-theme="dark"]`, exactly the
 *       palette values, and style surfaces through var(--oa-…).
 *  R3 — both pages boot-resolve the theme like the main app: stored
 *       localStorage["oa-theme"] wins, else prefers-color-scheme,
 *       stamped as data-theme on <html> (jsdom, both pages).
 *  R4 — the /lab embedded demo templates (static styles.css, vite
 *       style.css) follow the system scheme via
 *       @media (prefers-color-scheme: dark) with palette values.
 *  R5 — PLAN deleted entries remain absent from both pages.
 *
 * Templates are plain template literals (no ${} inside) and are
 * evaluated verbatim, same as oa_container_csp_fix_20261202.test.ts.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { OA_THEME_PALETTE } from "../src/ui/theme.ts";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (
    html: string,
    options: { url?: string; runScripts?: string; beforeParse?: (win: any) => void },
  ) => { window: any };
};

function srcPath(): string {
  const candidates = [
    process.env.OA_REPO_ROOT ? join(process.env.OA_REPO_ROOT, "src", "index.js") : "",
    join(process.cwd(), "src", "index.js"),
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js"),
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "index.js"),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error(`src/index.js not found (tried ${candidates.join(", ")})`);
}

function readSrc(): string {
  return readFileSync(srcPath(), "utf8");
}

function rawTemplate(src: string, name: string, endMarker: string): string {
  const marker = `var ${name} = \``;
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `${name} 定义未找到`);
  const bodyStart = start + marker.length;
  const end = src.indexOf(endMarker, bodyStart);
  assert.ok(end >= 0, `${name} 结束标记未找到`);
  return src.slice(bodyStart, end);
}

function evalTemplate(raw: string): string {
  return new Function("return `" + raw + "`;")() as string;
}

const SRC = readSrc();
const RAW = {
  container: rawTemplate(SRC, "CONTAINER_HTML", "`;\nfunction containerReply"),
  lab: rawTemplate(SRC, "LAB_HTML", "`;\nfunction labReply"),
};
const HTML = { container: evalTemplate(RAW.container), lab: evalTemplate(RAW.lab) };

const PALETTE_VALUES = new Set(
  [...Object.values(OA_THEME_PALETTE.light), ...Object.values(OA_THEME_PALETTE.dark)]
    .filter((v) => v.startsWith("#"))
    .map((v) => v.toLowerCase()),
);

const OLD_SATURATED = [
  // /container (4) + /lab (21), distinct S > 0.35 before the fix
  "#2c6a49", "#5ae6a0", "#7ee2a8", "#f0a5a5",
  "#06281a", "#0b1021", "#0f2027", "#1d3a63", "#1d4ed8", "#203a43",
  "#2563eb", "#2c5364", "#3566a8", "#7a6237", "#7ff0b8", "#8ab4ff",
  "#cfe0ff", "#dbe4ff", "#eef", "#f0cf8b", "#f0cf9a",
];

function hexesOf(html: string): string[] {
  return [...new Set((html.match(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g) ?? []).map((h) => h.toLowerCase()))];
}

/** Relative chroma (max-min)/255 — threshold matches the v2 palette ceiling. */
function chroma(hex: string): number {
  const h = hex.replace("#", "");
  const channels = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  return (Math.max(...channels) - Math.min(...channels)) / 255;
}

test("R1: /container + /lab templates contain only restrained palette values", () => {
  for (const [name, html] of Object.entries(HTML)) {
    const bad = hexesOf(html).filter((h) => chroma(h) > 0.25);
    assert.deepEqual(bad, [], `${name} still has high-chroma colors: ${bad.join(", ")}`);
    for (const h of hexesOf(html)) {
      assert.ok(PALETTE_VALUES.has(h), `${name} color ${h} is not an OA_THEME_PALETTE value`);
    }
    for (const old of OLD_SATURATED) {
      assert.ok(!html.toLowerCase().includes(old), `${name} still contains pre-fix saturated color ${old}`);
    }
  }
});

test("R1b: templates stay plain literals (no ${} interpolation)", () => {
  assert.ok(!RAW.container.includes("${"), "CONTAINER_HTML gained ${} interpolation");
  assert.ok(!RAW.lab.includes("${"), "LAB_HTML gained ${} interpolation");
});

test("R2: both pages define the full --oa-* palette for light and dark and use var() tokens", () => {
  for (const [name, html] of Object.entries(HTML)) {
    assert.match(html, /localStorage\.getItem\('oa-theme'\)/, `${name} boot script must read stored theme`);
    assert.match(html, /prefers-color-scheme: dark/, `${name} boot script must follow system`);
    assert.match(html, /dataset\.theme/, `${name} boot script must stamp data-theme`);
    assert.match(html, /:root\{color-scheme:light;/, `${name} missing light :root tokens`);
    assert.match(html, /:root\[data-theme="dark"\]\{color-scheme:dark;/, `${name} missing dark tokens`);
    for (const [token, value] of Object.entries(OA_THEME_PALETTE.light)) {
      if (!value.startsWith("#")) continue;
      assert.ok(html.includes(`${token}:${value}`), `${name} light token drift: ${token} !== ${value}`);
    }
    for (const [token, value] of Object.entries(OA_THEME_PALETTE.dark)) {
      if (!value.startsWith("#")) continue;
      assert.ok(html.includes(`${token}:${value}`), `${name} dark token drift: ${token} !== ${value}`);
    }
    assert.ok(html.includes("background:var(--oa-bg)"), `${name} body background must follow --oa-bg`);
    assert.ok(html.includes("color:var(--oa-text)"), `${name} body text must follow --oa-text`);
  }
  assert.ok(HTML.container.includes("color:var(--oa-error)"), "container inline error color must be tokenized");
  assert.ok(HTML.lab.includes("button.primary{background:var(--oa-accent)"), "lab primary button must use accent token");
  assert.ok(HTML.lab.includes(".filetab.active{background:var(--oa-accent-bg)"), "lab active filetab must use accent-bg token");
});

test("R3: boot resolution in jsdom — stored choice wins, else system preference", () => {
  const cases: Array<{ stored: string | null; systemDark: boolean; expect: string }> = [
    { stored: "dark", systemDark: false, expect: "dark" },
    { stored: "light", systemDark: true, expect: "light" },
    { stored: null, systemDark: true, expect: "dark" },
    { stored: null, systemDark: false, expect: "light" },
    { stored: "blue", systemDark: true, expect: "dark" },
  ];
  for (const [page, html] of Object.entries(HTML)) {
    for (const c of cases) {
      const dom = new JSDOM(html, {
        url: "https://app.example/page",
        runScripts: "dangerously",
        beforeParse(win: any) {
          win.matchMedia = (q: string) => ({
            matches: q.includes("dark") ? c.systemDark : !c.systemDark,
            media: q,
            addEventListener() {},
            removeEventListener() {},
            addListener() {},
            removeListener() {},
          });
          if (c.stored !== null) win.localStorage.setItem("oa-theme", c.stored);
          win.__piWebContainerFactory = () => ({ boot: () => new Promise(() => {}) });
        },
      });
      try {
        assert.equal(
          dom.window.document.documentElement.dataset.theme,
          c.expect,
          `${page} stored=${c.stored} systemDark=${c.systemDark} should resolve ${c.expect}`,
        );
      } finally {
        dom.window.close();
      }
    }
  }
});

test("R4: /lab embedded demo templates follow prefers-color-scheme with palette values", () => {
  const lab = HTML.lab;
  assert.ok(lab.includes("@media (prefers-color-scheme:dark)"), "lab demo templates must follow system scheme");
  assert.ok(lab.includes("--demo-btn:#38695f") && lab.includes("--demo-btn:#80b7ac"), "static demo button tokens must be palette accent values");
  assert.ok(lab.includes("--demo-accent:#38695f") && lab.includes("--demo-accent:#80b7ac"), "vite demo accent tokens must be palette accent values");
  assert.ok(!lab.includes("linear-gradient(135deg,#0f2027"), "old saturated demo gradient must be gone");
});

test("R5: PLAN deleted entries still absent from both pages", () => {
  const deleted = ["邀请", "专家中心", "技能", "连接器", "资料库", "斐波那契", "PLAN"];
  for (const [name, html] of Object.entries(HTML)) {
    for (const word of deleted) {
      assert.ok(!html.includes(word), `${name} must not reintroduce deleted entry: ${word}`);
    }
  }
});
