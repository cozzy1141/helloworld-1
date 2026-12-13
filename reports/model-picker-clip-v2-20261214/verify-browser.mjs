/**
 * Real-Chromium verification for the composer model picker (V2 clip fix).
 *
 * Run against a local static copy of `public/` whose index.html points at the
 * freshly built `wave3-app-*.js` bundle:
 *
 *   PLAYWRIGHT=/path/to/playwright-core/index.mjs \
 *   URL=http://127.0.0.1:8931/ SHOTS=/tmp/shots \
 *   node reports/model-picker-clip-v2-20261214/verify-browser.mjs
 *
 * The live symptom this guards against: the menu was anchored to the chip's
 * right edge, so at 540px it started 184px left of the viewport and every row
 * lost its leading characters ("DEEPSEEK" → "PSEEK").
 */
import { writeFileSync, mkdirSync } from "node:fs";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "playwright-core");
const URL = process.env.URL ?? "http://127.0.0.1:8931/";
const SHOTS = process.env.SHOTS ?? "/tmp/lane-oa-picker-clip-v2/shots";
const MARGIN = 10;

mkdirSync(SHOTS, { recursive: true });
const results = [];
const shots = [];
/** Screenshot to `SHOTS` and remember the file (never the buffer). */
async function shot(page, file) {
  await page.screenshot({ path: file });
  shots.push(file);
}

const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${JSON.stringify(detail)}`);
};

const browser = await chromium.launch();

async function openPage(width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.on("pageerror", (error) => console.log("PAGEERROR", String(error).slice(0, 200)));
  await page.goto(URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="model-selector"]', { timeout: 30000 });
  // On phones the settings sheet opens over the composer by default; close it
  // so the picker itself is what this run exercises.
  if (await page.evaluate(() => document.querySelector(".oa-app")?.getAttribute("data-right-open") === "true")) {
    await page.click('[data-testid="right-close"]').catch(() => {});
    await page.waitForTimeout(200);
  }
  return page;
}

async function openPicker(page) {
  await page.locator('[data-testid="model-selector"]').click({ timeout: 5000 });
  await page.waitForSelector('[data-testid="model-menu"]');
  await page.waitForTimeout(150);
}

/** Geometry + clipping probes, all measured in the live layout. */
async function probe(page) {
  return page.evaluate(() => {
    const menu = document.querySelector('[data-testid="model-menu"]');
    const list = document.querySelector('[data-testid="model-list"]');
    const chip = document.querySelector('[data-testid="model-selector"]');
    if (!menu || !chip) return { found: false };
    const rect = menu.getBoundingClientRect();
    const rows = [...menu.querySelectorAll('[data-model-id]')];
    const firstRow = rows[0];
    const firstName = firstRow?.querySelector(".oa-model-name");
    const firstNameRect = firstName?.getBoundingClientRect();
    const hitPoints = [
      [rect.left + 4, rect.top + 14],
      [rect.left + rect.width / 2, rect.top + rect.height / 2],
      [rect.left + 4, rect.bottom - 14],
    ].map(([x, y]) => {
      const element = document.elementFromPoint(x, y);
      return { x: Math.round(x), y: Math.round(y), inside: Boolean(element && menu.contains(element)) };
    });
    return {
      found: true,
      viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
      menu: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
      chip: {
        text: (chip.textContent ?? "").trim(),
        title: chip.getAttribute("title"),
        ariaLabel: chip.getAttribute("aria-label"),
        rect: { left: chip.getBoundingClientRect().left, right: chip.getBoundingClientRect().right },
      },
      clippedLeftPx: Math.max(0, -rect.left),
      clippedRightPx: Math.max(0, rect.right - document.documentElement.clientWidth),
      firstRowTextLeft: firstNameRect ? firstNameRect.left : null,
      firstRowTextRight: firstNameRect ? firstNameRect.right : null,
      firstRowText: firstRow?.getAttribute("data-model-id") ?? null,
      rowCount: rows.length,
      names: rows.map((row) => (row.querySelector(".oa-model-name")?.textContent ?? "").trim()),
      activeKey: menu.querySelector('[data-active="true"]')?.getAttribute("data-model-id") ?? "",
      scroll: {
        menu: menu.scrollLeft,
        list: list ? list.scrollLeft : 0,
        document: document.documentElement.scrollLeft,
        body: document.body.scrollLeft,
      },
      pageOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      insideMenuAtLeftEdge: hitPoints,
    };
  });
}

const isTierOnly = (chipText) => ["Auto", "Max", "Hy4", "Hy4 flash"].includes(chipText.trim());

function assertGeometry(tag, info) {
  const vp = info.viewport;
  record(
    `[${tag}] menu starts inside the viewport (left ${Math.round(info.menu.left)}px, was -184px on live)`,
    info.clippedLeftPx === 0 && info.menu.left >= MARGIN - 0.5,
    { left: info.menu.left, clippedLeftPx: info.clippedLeftPx, viewportWidth: vp.width },
  );
  record(
    `[${tag}] menu does not overflow the right edge or the viewport`,
    info.clippedRightPx === 0 && info.menu.right <= vp.width - MARGIN + 0.5 && info.menu.bottom <= vp.height + 0.5,
    { right: info.menu.right, bottom: info.menu.bottom, vp },
  );
  record(
    `[${tag}] no row text is cut off on the left`,
    info.firstRowTextLeft !== null && info.firstRowTextLeft >= info.menu.left + 4,
    {
      menuLeft: info.menu.left,
      firstRowTextLeft: info.firstRowTextLeft,
      firstRowTextRight: info.firstRowTextRight,
      firstRow: info.firstRowText,
    },
  );
  record(
    `[${tag}] menu content is not horizontally scrolled or clipped away`,
    info.scroll.menu === 0 && info.scroll.list === 0 && info.scroll.document === 0 && info.scroll.body === 0,
    info.scroll,
  );
  record(
    `[${tag}] nothing paints over the menu's left column`,
    info.insideMenuAtLeftEdge.every((hit) => hit.inside),
    info.insideMenuAtLeftEdge,
  );
  record(
    `[${tag}] chip shows a model name, not just the tier`,
    /[a-z0-9-]+\/[^\s]+/.test(info.chip.title ?? "") && info.chip.text.length > 4 && !isTierOnly(info.chip.text),
    { text: info.chip.text, title: info.chip.title, ariaLabel: info.chip.ariaLabel },
  );
  record(
    `[${tag}] chip title/aria carry the full provider/model id`,
    (info.chip.title ?? "").includes(`${info.activeKey}`) && (info.chip.ariaLabel ?? "").includes(`${info.activeKey}`),
    { active: info.activeKey, title: info.chip.title, ariaLabel: info.chip.ariaLabel },
  );
}

async function run(width, height, tag) {
  const page = await openPage(width, height);
  await openPicker(page);
  const info = await probe(page);
  record(`[${tag}] picker opened`, info.found, { rows: info.rowCount });
  assertGeometry(tag, info);
  await shot(page, `${SHOTS}/${tag}-open.png`);

  // Folded rows: no two visible rows may read the same.
  const duplicates = info.names.filter((name, index) => name && info.names.indexOf(name) !== index);
  record(`[${tag}] no two rows share the same name`, duplicates.length === 0, { duplicates, rowCount: info.rowCount });

  // Selecting a catalog model updates the chip to its name.
  await page.fill('[data-testid="model-search"]', "claude opus 4.5");
  await page.waitForTimeout(150);
  const dotted = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-testid="model-menu"] [data-model-id]')];
    return rows.map((row) => ({ id: row.getAttribute("data-model-id"), text: row.textContent?.trim() }));
  });
  record(
    `[${tag}] "claude opus 4.5" yields one row (dotted/dashed spellings folded)`,
    dotted.length === 1,
    dotted,
  );
  await page.click('[data-testid="model-menu"] [data-model-id]');
  await page.waitForTimeout(250);
  const afterPick = await page.evaluate(() => ({
    menuOpen: Boolean(document.querySelector('[data-testid="model-menu"]')),
    text: (document.querySelector('[data-testid="model-selector"]')?.textContent ?? "").trim(),
    title: document.querySelector('[data-testid="model-selector"]')?.getAttribute("title"),
    stored: (() => {
      try {
        const raw = JSON.parse(localStorage.getItem("oa-wave3-settings-v1") ?? "{}");
        return `${raw.provider}/${raw.modelId}`;
      } catch {
        return null;
      }
    })(),
  }));
  record(
    `[${tag}] picking a model closes the menu and names it on the chip`,
    !afterPick.menuOpen && afterPick.stored === "anthropic/claude-opus-4-5" && /Claude Opus 4\.5/.test(afterPick.text),
    afterPick,
  );
  await shot(page, `${SHOTS}/${tag}-picked.png`);

  // Re-open after the pick: still inside the viewport, still topmost.
  await openPicker(page);
  const reopened = await probe(page);
  assertGeometry(`${tag}-reopen`, reopened);

  // Resize while open: the menu re-measures instead of hanging off-screen.
  await page.setViewportSize({ width: 540, height: 720 });
  await page.waitForTimeout(300);
  const resized = await probe(page);
  record(
    `[${tag}] survives a live resize to 540px without clipping`,
    resized.clippedLeftPx === 0 && resized.menu.left >= MARGIN - 0.5 && resized.menu.right <= 540 - MARGIN + 0.5,
    { left: resized.menu.left, right: resized.menu.right, clippedLeftPx: resized.clippedLeftPx },
  );
  await shot(page, `${SHOTS}/${tag}-resized-540.png`);

  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  const closed = await page.evaluate(() => Boolean(document.querySelector('[data-testid="model-menu"]')));
  record(`[${tag}] Escape still closes the picker`, closed === false, { menuOpen: closed });

  await page.close();
}

for (const [width, height, tag] of [
  [1440, 900, "desktop-1440"],
  [1280, 800, "desktop-1280"],
  [1024, 768, "desktop-1024"],
  [820, 700, "tablet-820"],
  [540, 720, "narrow-540"],
  [390, 700, "phone-390"],
]) {
  await run(width, height, tag);
}

// Short landscape phone: menu must flip into view, never hang off an edge.
{
  const page = await openPage(540, 420);
  await openPicker(page);
  const info = await probe(page);
  record("[narrow-540x420] menu flips into the viewport instead of clipping", info.clippedLeftPx === 0 && info.menu.top >= 0 && info.menu.bottom <= 420, {
    menu: info.menu,
    clippedLeftPx: info.clippedLeftPx,
  });
  await shot(page, `${SHOTS}/narrow-540x420-open.png`);
  await page.close();
}

await browser.close();
const failed = results.filter((result) => !result.ok);
writeFileSync(`${SHOTS}/browser-verify.json`, JSON.stringify({ url: URL, results, shots }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log("FAILED:", failed.map((failure) => failure.name));
  process.exit(1);
}
