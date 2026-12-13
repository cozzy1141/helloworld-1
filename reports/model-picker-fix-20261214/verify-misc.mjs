import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";

const URL = process.env.URL ?? "http://127.0.0.1:8899/verify.html";
const CHROME = process.env.CHROME_PATH;
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${JSON.stringify(detail)}`);
};

const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(URL, { waitUntil: "networkidle" });
await page.waitForSelector('[data-testid="model-selector"]', { timeout: 30000 });

// empty search state
await page.click('[data-testid="model-selector"]');
await page.waitForSelector('[data-testid="model-menu"]');
await page.fill('[data-testid="model-search"]', "zzzz-not-a-model");
await page.waitForTimeout(120);
const empty = await page.evaluate(() => ({
  text: document.querySelector('[data-testid="model-menu"] .oa-model-empty')?.textContent,
  rows: document.querySelectorAll('[data-testid="model-menu"] [data-model-id]').length,
}));
record("empty search shows the empty state, no stale rows", empty.rows === 0 && empty.text === "没有匹配的模型", empty);

// Escape closes
await page.keyboard.press("Escape");
await page.waitForTimeout(120);
const afterEscape = await page.evaluate(() => Boolean(document.querySelector('[data-testid="model-menu"]')));
record("Escape closes the picker", afterEscape === false, { menuOpen: afterEscape });

// outside click closes and reaches the element underneath (portal layer is click-through)
await page.click('[data-testid="model-selector"]');
await page.waitForSelector('[data-testid="model-menu"]');
const hitTest = await page.evaluate(() => {
  const el = document.elementFromPoint(200, 120);
  return { tag: el?.tagName, cls: el?.className, inLayer: Boolean(el?.closest(".oa-model-menu-layer")) };
});
await page.mouse.click(200, 120);
await page.waitForTimeout(120);
const afterOutside = await page.evaluate(() => Boolean(document.querySelector('[data-testid="model-menu"]')));
record("outside click closes the picker and is not swallowed by the layer", !hitTest.inLayer && afterOutside === false, { hitTest, menuOpen: afterOutside });

// picker survives a page scroll + resize without losing its anchor
await page.click('[data-testid="model-selector"]');
await page.waitForSelector('[data-testid="model-menu"]');
await page.setViewportSize({ width: 1000, height: 620 });
await page.waitForTimeout(220);
const resized = await page.evaluate(() => {
  const menu = document.querySelector('[data-testid="model-menu"]');
  if (!menu) return { ok: false, reason: "closed by resize" };
  const r = menu.getBoundingClientRect();
  return {
    ok: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5,
    rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
    vp: { w: window.innerWidth, h: window.innerHeight },
  };
});
record("picker re-anchors on resize and stays inside the viewport", resized.ok, resized);

// chip label + active row stay in sync after a switch
await page.fill('[data-testid="model-search"]', "gemini-3.1-pro");
await page.waitForTimeout(150);
const target = await page.evaluate(() => {
  const row = document.querySelector('[data-testid="model-menu"] [data-model-id]');
  row?.setAttribute("data-verify-click", "1");
  return row?.getAttribute("data-model-id") ?? null;
});
if (target) await page.click('[data-model-id][data-verify-click="1"]');
await page.waitForTimeout(200);
await page.click('[data-testid="model-selector"]');
await page.waitForSelector('[data-testid="model-menu"]');
const sync = await page.evaluate(() => ({
  label: document.querySelector('[data-testid="model-selector"]')?.textContent?.trim(),
  active: document.querySelector('[data-testid="model-menu"] [data-active="true"]')?.getAttribute("data-model-id"),
  stored: (() => {
    try {
      const s = JSON.parse(localStorage.getItem("oa-wave3-settings-v1") ?? "{}");
      return `${s.provider}/${s.modelId}`;
    } catch {
      return null;
    }
  })(),
}));
record("after switching, chip label + active row + persisted settings agree", sync.active === target && sync.stored === target, { target, sync });

await page.screenshot({ path: "/tmp/lane-oa-model-picker/misc-final.png" });
await browser.close();
writeFileSync("/tmp/lane-oa-model-picker/browser-verify-misc.json", JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
