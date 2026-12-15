/**
 * Real-Chromium verification for picker default-collapsed groups + shortcut
 * dedup (OA-PICKER-FOLD-20261215).
 *
 * Run against a local static copy of public/ whose index.html points at the
 * freshly built wave3-app-*.js bundle:
 *
 *   PLAYWRIGHT=/path/to/playwright-core/index.mjs \
 *   PLAYWRIGHT_BROWSERS_PATH=/path/to/pw-browsers \
 *   URL=http://127.0.0.1:8941/ SHOTS=/tmp/lane-oa-picker-fold/shots \
 *   node reports/oa-picker-fold-20261215/verify-browser.mjs
 */
import { writeFileSync, mkdirSync } from "node:fs";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "playwright-core");
const URL = process.env.URL ?? "http://127.0.0.1:8941/";
const SHOTS = process.env.SHOTS ?? "/tmp/lane-oa-picker-fold/shots";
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
    const stored = (() => {
      try {
        const raw = JSON.parse(localStorage.getItem("oa-wave3-settings-v1") ?? "{}");
        return `${raw.provider}/${raw.modelId}`;
      } catch {
        return null;
      }
    })();
    if (!menu || !chip) {
      return {
        found: false,
        stored,
        chip: { text: (chip?.textContent ?? "").trim(), title: chip?.getAttribute("title") ?? null },
      };
    }
    const rect = menu.getBoundingClientRect();
    const list = menu.querySelector('[data-testid="model-list"]');
    const rows = [...menu.querySelectorAll("[data-model-id]")];
    const sections = [...menu.querySelectorAll("[data-provider]")].map((section) => ({
      provider: section.getAttribute("data-provider"),
      headExpanded: section.querySelector(".oa-model-section-head")?.getAttribute("aria-expanded") ?? null,
      count: Number(section.querySelector(".oa-model-section-count")?.textContent ?? "0"),
      rowKeys: [...section.querySelectorAll("[data-model-id]")].map((row) => row.getAttribute("data-model-id")),
    }));
    const headByProvider = {};
    for (const head of menu.querySelectorAll('[data-testid^="model-section-"]')) {
      headByProvider[head.getAttribute("data-testid").replace("model-section-", "")] = {
        expanded: head.getAttribute("aria-expanded"),
        count: Number(head.querySelector(".oa-model-section-count")?.textContent ?? "0"),
      };
    }
    const pinSection = menu.querySelector('[data-testid="model-auto-pin"]');
    const pinRows = pinSection ? [...pinSection.querySelectorAll("[data-model-id]")] : [];
    const recentSection = menu.querySelector('[data-testid="model-recent"]');
    const recentRows = recentSection ? [...recentSection.querySelectorAll("[data-model-id]")] : [];
    const visibleKeys = rows.map((row) => row.getAttribute("data-model-id"));
    const activeKeys = rows
      .filter((row) => row.getAttribute("data-active") === "true")
      .map((row) => row.getAttribute("data-model-id"));
    return {
      found: true,
      viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
      menu: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
      chip: { text: (chip.textContent ?? "").trim(), title: chip.getAttribute("title"), ariaLabel: chip.getAttribute("aria-label") },
      stored,
      firstSectionTestId:
        menu.querySelector('[data-testid="model-list"] > .oa-model-section')?.getAttribute("data-testid") ?? null,
      pinRows: pinRows.map((row) => ({
        id: row.getAttribute("data-model-id"),
        label: (row.querySelector(".oa-model-name")?.textContent ?? "").trim(),
        hint: (row.querySelector(".oa-model-pin-sub")?.textContent ?? "").trim(),
        active: row.getAttribute("data-active"),
        ariaCurrent: row.getAttribute("aria-current"),
        currentBadge: (row.querySelector(".oa-model-current")?.textContent ?? "").trim(),
      })),
      recentKeys: recentRows.map((row) => row.getAttribute("data-model-id")),
      recentRows: recentRows.map((row) => ({
        id: row.getAttribute("data-model-id"),
        active: row.getAttribute("data-active"),
        currentBadge: (row.querySelector(".oa-model-current")?.textContent ?? "").trim(),
      })),
      sections,
      headByProvider,
      visibleKeys,
      activeKeys,
      duplicateKeys: visibleKeys.filter((key, index) => visibleKeys.indexOf(key) !== index),
      scrollable: list ? list.scrollHeight > list.clientHeight : false,
      menuText: (menu.textContent ?? "").trim(),
    };
  });
}

async function expandAll(page) {
  const heads = page.locator('[data-testid="model-menu"] .oa-model-section-head[aria-expanded="false"]');
  while ((await heads.count()) > 0) {
    await heads.first().click();
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(100);
}

function viewportOk(info) {
  const { menu, viewport } = info;
  return (
    menu.left >= MARGIN - 0.5 &&
    menu.right <= viewport.width - MARGIN + 0.5 &&
    menu.top >= -0.5 &&
    menu.bottom <= viewport.height + 0.5
  );
}

async function run(width, height, tag) {
  const page = await openPage(width, height);
  await page.evaluate(() => localStorage.removeItem("oa.modelPicker.recent.v1"));
  await openPicker(page);
  const initial = await probe(page);
  record(`[${tag}] picker opened`, initial.found, { visibleRows: initial.visibleKeys.length });
  record(
    `[${tag}] all provider sections start collapsed`,
    initial.sections.length >= 5 && initial.sections.every((section) => section.headExpanded === "false"),
    { providers: initial.sections.map((s) => `${s.provider}:${s.headExpanded}:${s.count}`) },
  );
  record(
    `[${tag}] fresh picker only shows Auto pins (no expanded wall of models)`,
    initial.visibleKeys.length === 2 &&
      initial.visibleKeys[0] === "deepseek/deepseek-flash" &&
      initial.visibleKeys[1] === "openrouter/openrouter/auto",
    { visibleKeys: initial.visibleKeys },
  );
  record(
    `[${tag}] Auto regression intact: Auto first/current, Auto Router second`,
    initial.firstSectionTestId === "model-auto-pin" &&
      initial.pinRows[0]?.label === "Auto" &&
      initial.pinRows[0]?.id === "deepseek/deepseek-flash" &&
      initial.pinRows[0]?.active === "true" &&
      initial.pinRows[1]?.label === "Auto Router" &&
      initial.pinRows[1]?.id === "openrouter/openrouter/auto",
    { pins: initial.pinRows },
  );
  record(
    `[${tag}] menu stays inside viewport when collapsed`,
    viewportOk(initial),
    { menu: initial.menu, viewport: initial.viewport },
  );
  record(
    `[${tag}] no long price explanation sentence in picker`,
    !/价格仅供参考|每百万|USD per|pricing/i.test(initial.menuText),
    { sample: initial.menuText.slice(0, 100) },
  );
  await shot(page, `${SHOTS}/${tag}-01-default-collapsed.png`);

  // Expand one section: rows match its count and the menu stays on screen.
  await page.locator('[data-testid="model-section-openrouter"]').click();
  await page.waitForTimeout(150);
  const expanded = await probe(page);
  const openrouter = expanded.sections.find((section) => section.provider === "openrouter");
  record(
    `[${tag}] expanding OpenRouter lists all groups indented by its count`,
    expanded.headByProvider.openrouter?.expanded === "true" &&
      openrouter?.rowKeys.length === openrouter?.count,
    { count: openrouter?.count, rendered: openrouter?.rowKeys.length },
  );
  record(`[${tag}] expanded menu stays inside viewport`, viewportOk(expanded), {
    menu: expanded.menu,
    viewport: expanded.viewport,
    scrollable: expanded.scrollable,
  });
  await shot(page, `${SHOTS}/${tag}-02-expanded-openrouter.png`);

  // Search bypasses collapse across sections.
  await page.fill('[data-testid="model-search"]', "claude opus");
  await page.waitForTimeout(150);
  const searched = await probe(page);
  record(
    `[${tag}] search auto-expands matching provider sections across groups`,
    searched.sections.length > 0 &&
      searched.sections.every((section) => section.headExpanded === "true") &&
      searched.visibleKeys.some((key) => key.includes("claude-opus")),
    {
      visibleKeys: searched.visibleKeys,
      sections: searched.sections.map((s) => `${s.provider}:${s.headExpanded}:${s.rowKeys.length}`),
    },
  );
  record(`[${tag}] searched menu stays inside viewport`, viewportOk(searched), {
    menu: searched.menu,
    viewport: searched.viewport,
  });
  await shot(page, `${SHOTS}/${tag}-03-search-cross-group.png`);

  // Pick a model that is NOT Auto via search.
  await page.fill('[data-testid="model-search"]', "gpt-4o");
  await page.waitForTimeout(150);
  const beforePick = await probe(page);
  const initialOpenAiCount = initial.headByProvider.openai?.count ?? 0;
  const target = page.locator('[data-testid="model-menu"] [data-model-id="openai/gpt-4o"]');
  record(
    `[${tag}] search finds gpt-4o directly`,
    (await target.count()) === 1 && beforePick.visibleKeys.includes("openai/gpt-4o"),
    { visibleKeys: beforePick.visibleKeys.slice(0, 12) },
  );
  await target.click();
  await page.waitForTimeout(250);
  const picked = await probe(page);
  record(
    `[${tag}] manual pick updates stored route and closes menu`,
    !picked.found && picked.stored === "openai/gpt-4o",
    { stored: picked.stored, chip: picked.chip },
  );
  await shot(page, `${SHOTS}/${tag}-04-picked-model.png`);

  // Reopen: recent shows model once; expanded sections do not repeat it.
  await openPicker(page);
  const reopened = await probe(page);
  record(
    `[${tag}] recent section shows the picked model once and active`,
    reopened.recentKeys.includes("openai/gpt-4o") &&
      reopened.recentRows.find((row) => row.id === "openai/gpt-4o")?.active === "true",
    { recent: reopened.recentRows },
  );
  record(
    `[${tag}] provider section count drops by the recent duplicate`,
    reopened.headByProvider.openai?.count === initialOpenAiCount - 1,
    { before: initialOpenAiCount, after: reopened.headByProvider.openai?.count },
  );
  await shot(page, `${SHOTS}/${tag}-05-recent-dedup-collapsed.png`);

  // Expand every provider section and check no model id is rendered twice.
  await expandAll(page);
  const allOpen = await probe(page);
  const openaiAfter = allOpen.sections.find((section) => section.provider === "openai");
  record(
    `[${tag}] no model row is duplicated across recent + expanded sections`,
    allOpen.duplicateKeys.length === 0 &&
      allOpen.visibleKeys.filter((key) => key === "openai/gpt-4o").length === 1,
    { duplicateKeys: allOpen.duplicateKeys, gpt4oCount: allOpen.visibleKeys.filter((k) => k === "openai/gpt-4o").length },
  );
  record(
    `[${tag}] picked model stays out of its provider section (shortcut is canonical)`,
    Boolean(openaiAfter) &&
      !openaiAfter.rowKeys.includes("openai/gpt-4o") &&
      openaiAfter.rowKeys.length === openaiAfter.count,
    { openaiCount: openaiAfter?.count, rendered: openaiAfter?.rowKeys.length },
  );
  record(`[${tag}] all-open menu stays inside viewport (scrolls inside list)`, viewportOk(allOpen), {
    menu: allOpen.menu,
    viewport: allOpen.viewport,
    scrollable: allOpen.scrollable,
  });
  await shot(page, `${SHOTS}/${tag}-06-all-expanded-dedup.png`);

  // Cross-group search on an aggregator spelling still reaches the recent model.
  await page.fill('[data-testid="model-search"]', "openrouter gpt-4o");
  await page.waitForTimeout(150);
  const aggSearch = await probe(page);
  const aggRow = page.locator('[data-testid="model-menu"] [data-model-id="openai/gpt-4o"]');
  record(
    `[${tag}] aggregator-id search still reaches the canonical group despite recent spelling`,
    (await aggRow.count()) === 1,
    { visibleKeys: aggSearch.visibleKeys.slice(0, 16), recentKeys: aggSearch.recentKeys },
  );

  // Escape closes the picker (regression).
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  record(
    `[${tag}] Escape still closes the picker`,
    (await page.locator('[data-testid="model-menu"]').count()) === 0,
    {},
  );

  await page.close();
}

await run(1440, 900, "desktop-1440");
await run(540, 720, "narrow-540");

await browser.close();
const failed = results.filter((result) => !result.ok);
writeFileSync(`${SHOTS}/browser-verify.json`, JSON.stringify({ url: URL, results, shots }, null, 2));
console.log(`SUMMARY ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
