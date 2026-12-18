/**
 * Real-Chromium verification for the pinned Auto row (OA-AUTO-PIN-20261214).
 *
 * Run against a local static copy of `public/` whose index.html points at the
 * freshly built `wave3-app-*.js` bundle:
 *
 *   PLAYWRIGHT=/path/to/playwright-core/index.mjs \
 *   URL=http://127.0.0.1:8933/ SHOTS=/tmp/lane-oa-auto-pin/shots \
 *   node reports/oa-auto-pin-20261214/verify-browser.mjs
 */
import { writeFileSync, mkdirSync } from "node:fs";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "playwright-core");
const URL = process.env.URL ?? "http://127.0.0.1:8933/";
const SHOTS = process.env.SHOTS ?? "/tmp/lane-oa-auto-pin/shots";
const MARGIN = 10;

mkdirSync(SHOTS, { recursive: true });
const results = [];
const shots = [];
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

async function probe(page) {
  return page.evaluate(() => {
    const menu = document.querySelector('[data-testid="model-menu"]');
    const chip = document.querySelector('[data-testid="model-selector"]');
    const chipInfo = {
      text: (chip?.textContent ?? "").trim(),
      title: chip?.getAttribute("title") ?? null,
      ariaLabel: chip?.getAttribute("aria-label") ?? null,
    };
    const stored = (() => {
      try {
        const raw = JSON.parse(localStorage.getItem("oa-wave3-settings-v1") ?? "{}");
        return `${raw.provider}/${raw.modelId}`;
      } catch {
        return null;
      }
    })();
    if (!menu || !chip) return { found: false, chip: chipInfo, stored };
    const rect = menu.getBoundingClientRect();
    const rows = [...menu.querySelectorAll('[data-model-id]')];
    const first = rows[0];
    const pinSection = menu.querySelector('[data-testid="model-auto-pin"]');
    const pinRows = pinSection ? [...pinSection.querySelectorAll("[data-model-id]")] : [];
    const regularRows = [...menu.querySelectorAll('[data-model-id]')].filter((row) => !pinSection?.contains(row));
    const activeRows = rows.filter((row) => row.getAttribute("data-active") === "true");
    return {
      found: true,
      viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
      menu: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
      chip: chipInfo,
      firstRow: first
        ? {
            id: first.getAttribute("data-model-id"),
            label: (first.querySelector(".oa-model-name")?.textContent ?? "").trim(),
            active: first.getAttribute("data-active"),
            ariaCurrent: first.getAttribute("aria-current"),
            text: (first.textContent ?? "").trim(),
          }
        : null,
      pinRows: pinRows.map((row) => ({
        id: row.getAttribute("data-model-id"),
        label: (row.querySelector(".oa-model-name")?.textContent ?? "").trim(),
        hint: (row.querySelector(".oa-model-pin-sub")?.textContent ?? "").trim(),
        active: row.getAttribute("data-active"),
        ariaCurrent: row.getAttribute("aria-current"),
        currentBadge: (row.querySelector(".oa-model-current")?.textContent ?? "").trim(),
      })),
      firstSectionTestId:
        menu.querySelector('[data-testid="model-list"] > .oa-model-section')?.getAttribute("data-testid") ?? null,
      regularKeys: regularRows.map((row) => row.getAttribute("data-model-id")),
      visibleKeys: rows.map((row) => row.getAttribute("data-model-id")),
      activeKeys: activeRows.map((row) => row.getAttribute("data-model-id")),
      menuText: (menu.textContent ?? "").trim(),
      menuVisiblePriceCopy: /\$|价格|USD|百万|tokens/i.test(menu.innerText ?? ""),
      stored,
    };
  });
}

async function assertAutoFirst(tag, info) {
  record(
    `[${tag}] pinned Auto section is the first section in the picker`,
    info.firstSectionTestId === "model-auto-pin" && info.pinRows.length >= 1 && info.pinRows[0].label === "Auto",
    { firstSectionTestId: info.firstSectionTestId, pins: info.pinRows },
  );
  record(
    `[${tag}] Auto is the very first row and resolves to the default route`,
    info.firstRow?.label === "Auto" && info.firstRow?.id === "deepseek/deepseek-flash",
    info.firstRow,
  );
  record(
    `[${tag}] Auto Router is pinned right below Auto`,
    info.pinRows[1]?.label === "Auto Router" && info.pinRows[1]?.id === "openrouter/openrouter/auto",
    info.pinRows[1],
  );
  record(
    `[${tag}] pinned entries are not duplicated in the sections below`,
    !info.regularKeys.includes("deepseek/deepseek-flash") &&
      !info.regularKeys.includes("openrouter/openrouter/auto"),
    { regularKeys: info.regularKeys.filter((key) => /deepseek-flash|openrouter\/auto/.test(key ?? "")) },
  );
  record(
    `[${tag}] menu stays inside the viewport`,
    info.menu.left >= MARGIN - 0.5 &&
      info.menu.right <= info.viewport.width - MARGIN + 0.5 &&
      info.menu.top >= -0.5 &&
      info.menu.bottom <= info.viewport.height + 0.5,
    { menu: info.menu, viewport: info.viewport },
  );
  record(
    `[${tag}] no long price explanation sentence in the picker`,
    !/价格仅供参考|每百万|USD per|pricing/i.test(info.menuText),
    { textSample: info.menuText.slice(0, 120) },
  );
}

async function run(width, height, tag) {
  const page = await openPage(width, height);
  await openPicker(page);
  const info = await probe(page);
  record(`[${tag}] picker opened`, info.found, { rows: info.visibleKeys.length });
  await assertAutoFirst(tag, info);
  record(
    `[${tag}] active row is marked clearly (data-active + 当前 badge)`,
    info.activeKeys.length === 1 &&
      info.pinRows[0].active === "true" &&
      info.pinRows[0].ariaCurrent === "true" &&
      info.pinRows[0].currentBadge === "当前",
    { activeKeys: info.activeKeys, auto: info.pinRows[0] },
  );
  await shot(page, `${SHOTS}/${tag}-open.png`);

  // Search: Auto/Auto Router must still be the first two rows.
  await page.fill('[data-testid="model-search"]', "auto");
  await page.waitForTimeout(150);
  const searched = await probe(page);
  record(
    `[${tag}] searching "auto" keeps Auto first and Auto Router second`,
    searched.firstRow?.label === "Auto" && searched.pinRows[1]?.label === "Auto Router",
    { firstRow: searched.firstRow, pins: searched.pinRows },
  );
  await shot(page, `${SHOTS}/${tag}-search-auto.png`);

  // Clear and manually pick a non-Auto model.
  await page.fill('[data-testid="model-search"]', "");
  await page.fill('[data-testid="model-search"]', "deepseek v4 pro");
  await page.waitForTimeout(150);
  const target = page.locator('[data-testid="model-menu"] [data-model-id="deepseek/deepseek-v4-pro"]');
  await target.click();
  await page.waitForTimeout(250);
  const picked = await probe(page);
  record(
    `[${tag}] manual pick closes the menu and updates the chip + stored route`,
    !picked.found && picked.stored === "deepseek/deepseek-v4-pro" && /DeepSeek V4 Pro/.test(picked.chip.text) && !/^Auto/.test(picked.chip.text),
    { stored: picked.stored, chip: picked.chip },
  );
  await shot(page, `${SHOTS}/${tag}-picked-manual.png`);

  // Reopen: manual model active, Auto not active; then one click back to Auto.
  await openPicker(page);
  const beforeAuto = await probe(page);
  record(
    `[${tag}] after manual pick, the manual row is current and Auto is not`,
    beforeAuto.activeKeys.length >= 1 &&
      beforeAuto.activeKeys.every((key) => key === "deepseek/deepseek-v4-pro") &&
      beforeAuto.pinRows[0].active === "false" &&
      beforeAuto.pinRows[0].currentBadge === "",
    { activeKeys: beforeAuto.activeKeys, auto: beforeAuto.pinRows[0] },
  );
  await page.locator('[data-testid="model-auto-pin"] [data-model-id="deepseek/deepseek-flash"]').click();
  await page.waitForTimeout(250);
  const backAuto = await probe(page);
  record(
    `[${tag}] one click on Auto restores the default route`,
    !backAuto.found &&
      backAuto.stored === "deepseek/deepseek-flash" &&
      /^Auto · DeepSeek/i.test(backAuto.chip.text) &&
      (backAuto.chip.title ?? "").includes("deepseek/deepseek-flash") &&
      (backAuto.chip.ariaLabel ?? "").includes("deepseek/deepseek-flash"),
    { stored: backAuto.stored, chip: backAuto.chip },
  );
  await shot(page, `${SHOTS}/${tag}-back-auto.png`);

  // Reopen: Auto shows as current at the top.
  await openPicker(page);
  const reopened = await probe(page);
  record(
    `[${tag}] reopened picker marks Auto current at the top`,
    reopened.firstRow?.label === "Auto" &&
      reopened.firstRow?.active === "true" &&
      reopened.activeKeys.length === 1 &&
      reopened.activeKeys[0] === "deepseek/deepseek-flash",
    { firstRow: reopened.firstRow, activeKeys: reopened.activeKeys },
  );

  // Auto Router still one click and names its real route on the chip.
  await page.locator('[data-testid="model-auto-pin"] [data-model-id="openrouter/openrouter/auto"]').click();
  await page.waitForTimeout(250);
  const router = await probe(page);
  record(
    `[${tag}] picking Auto Router stores its exact route and names it on the chip`,
    !router.found &&
      router.stored === "openrouter/openrouter/auto" &&
      /Auto Router/.test(router.chip.text) &&
      (router.chip.title ?? "").includes("openrouter/openrouter/auto"),
    { stored: router.stored, chip: router.chip },
  );
  await shot(page, `${SHOTS}/${tag}-auto-router.png`);

  // Restore Auto for a clean final state + Escape still closes.
  await openPicker(page);
  await page.locator('[data-testid="model-auto-pin"] [data-model-id="deepseek/deepseek-flash"]').click();
  await page.waitForTimeout(150);
  await openPicker(page);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  const closed = await page.evaluate(() => Boolean(document.querySelector('[data-testid="model-menu"]')));
  record(`[${tag}] Escape still closes the picker`, closed === false, { menuOpen: closed });

  await page.close();
}

for (const [width, height, tag] of [
  [1440, 900, "desktop-1440"],
  [540, 720, "narrow-540"],
]) {
  await run(width, height, tag);
}

await browser.close();
const failed = results.filter((result) => !result.ok);
writeFileSync(`${SHOTS}/browser-verify.json`, JSON.stringify({ url: URL, results, shots }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log("FAILED:", failed.map((failure) => failure.name));
  process.exit(1);
}
