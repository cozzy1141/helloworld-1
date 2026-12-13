import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";

const URL = process.env.URL ?? "http://127.0.0.1:8899/verify.html";
const CHROME = process.env.CHROME_PATH;
const results = [];
const shots = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${JSON.stringify(detail)}`);
};

const browser = await chromium.launch({ executablePath: CHROME });

async function openPage(width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.on("pageerror", (e) => console.log("PAGEERROR", String(e).slice(0, 300)));
  await page.goto(URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="model-selector"]', { timeout: 30000 });
  return page;
}

async function openPicker(page) {
  const chip = page.locator('[data-testid="model-selector"]');
  try {
    await chip.click({ timeout: 3000 });
  } catch {
    await page.click('[data-testid="config-model-picker"]');
  }
  await page.waitForSelector('[data-testid="model-menu"]');
}

async function menuBox(page) {
  return page.locator('[data-testid="model-menu"]').boundingBox();
}

async function inViewport(page, box) {
  const vp = page.viewportSize();
  return {
    vp,
    box,
    ok:
      box.x >= 0 &&
      box.y >= 0 &&
      box.x + box.width <= vp.width + 0.5 &&
      box.y + box.height <= vp.height + 0.5,
  };
}

/** The menu must be the topmost thing at its own centre and at its first row. */
async function topmostAtMenu(page) {
  return page.evaluate(() => {
    const menu = document.querySelector('[data-testid="model-menu"]');
    if (!menu) return { ok: false, reason: "no menu" };
    const rect = menu.getBoundingClientRect();
    const points = [
      [rect.left + rect.width / 2, rect.top + 8],
      [rect.left + rect.width / 2, rect.top + rect.height / 2],
      [rect.left + 40, rect.bottom - 14],
    ];
    const hits = points.map(([x, y]) => {
      const el = document.elementFromPoint(x, y);
      const inside = Boolean(el && menu.contains(el));
      return { x: Math.round(x), y: Math.round(y), inside, tag: el ? el.tagName + "." + (el.className || "") : "null" };
    });
    return { ok: hits.every((hit) => hit.inside), hits };
  });
}

async function run(width, height, tag) {
  const page = await openPage(width, height);
  const vp = page.viewportSize();

  // ---- 1. open: fully visible, not clipped, on top -----------------------
  await openPicker(page);
  const box = await menuBox(page);
  const view = await inViewport(page, box);
  record(`[${tag}] picker fully inside ${vp.width}x${vp.height} viewport`, view.ok, { box, vp });
  const top = await topmostAtMenu(page);
  record(`[${tag}] picker is the topmost layer (no sidebar/banner clipping)`, top.ok, top);

  // ---- 2. price hidden by default, reachable on hover -------------------
  const rowInfo = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-testid="model-menu"] .oa-model-row')];
    return {
      rows: rows.length,
      textHasPrice: rows.some((row) => /\$\d/.test(row.textContent || "")),
      titles: rows.slice(0, 3).map((row) => row.getAttribute("title")),
      sectionCount: document.querySelectorAll('[data-testid="model-menu"] [data-provider]').length,
      expandedSections: [...document.querySelectorAll('[data-testid="model-menu"] [data-provider]')].map((section) => ({
        provider: section.getAttribute("data-provider"),
        open: section.querySelector(".oa-model-section-head")?.getAttribute("data-expanded"),
        rows: section.querySelectorAll("[data-model-id]").length,
      })),
    };
  });
  record(`[${tag}] price hidden in rows, shown in hover title`, !rowInfo.textHasPrice && rowInfo.titles.every((t) => /入 \$|价格未知/.test(t || "")), rowInfo);
  record(`[${tag}] default view is collapsed to provider sections`, rowInfo.expandedSections.filter((s) => s.open === "true").length === 1, rowInfo.expandedSections);

  shots.push(await page.screenshot({ path: `/tmp/lane-oa-model-picker/${tag}-01-open.png` }));

  // ---- 3. search filters, no duplicate rows ----------------------------
  await page.fill('[data-testid="model-search"]', "gpt-5.5");
  await page.waitForTimeout(150);
  const search = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-testid="model-menu"] [data-model-id]')];
    const ids = rows.map((row) => row.getAttribute("data-model-id"));
    return {
      count: rows.length,
      ids,
      duplicates: ids.filter((id, i) => ids.indexOf(id) !== i),
      allMatch: rows.every((row) => /gpt-5\.5/.test((row.textContent || "") + row.getAttribute("data-model-id"))),
    };
  });
  record(`[${tag}] search "gpt-5.5" filters the list`, search.count > 0 && search.allMatch && search.duplicates.length === 0, search);

  shots.push(await page.screenshot({ path: `/tmp/lane-oa-model-picker/${tag}-02-search.png` }));

  // ---- 4. one model per row: gpt-4o variants collapsed ------------------
  await page.fill('[data-testid="model-search"]', "gpt-4o");
  await page.waitForTimeout(150);
  const gpt4o = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-testid="model-menu"] [data-model-id]')];
    const main = rows.find((row) => row.getAttribute("data-model-id") === "openai/gpt-4o");
    return {
      ids: rows.map((row) => row.getAttribute("data-model-id")),
      mainFound: Boolean(main),
      mainLabel: main?.textContent,
      badge: main?.querySelector(".oa-model-count")?.textContent ?? null,
    };
  });
  record(
    `[${tag}] near-duplicate variants collapse to one default row (openai/gpt-4o)`,
    gpt4o.mainFound && gpt4o.ids.length < 9 && Boolean(gpt4o.badge),
    gpt4o,
  );

  // expand variants and pick a non-default provider entry
  const expand = page.locator('[data-testid^="model-expand-gpt-4o"]').first();
  const hasExpand = (await expand.count()) > 0;
  if (hasExpand) await expand.click();
  const variants = await page.evaluate(() => ({
    count: document.querySelectorAll('[data-testid="model-variants-gpt-4o"] [data-model-id]').length,
    ids: [...document.querySelectorAll('[data-testid="model-variants-gpt-4o"] [data-model-id]')].map((row) => row.getAttribute("data-model-id")),
  }));
  record(`[${tag}] other providers reachable via "other sources" disclosure`, hasExpand && variants.count >= 2, variants);

  // ---- 5. select a model from search ------------------------------------
  await page.fill('[data-testid="model-search"]', "claude opus");
  await page.waitForTimeout(150);
  const firstTarget = await page.evaluate(() => {
    const row = document.querySelector('[data-testid="model-menu"] [data-model-id]');
    if (!row) return { text: null };
    row.setAttribute("data-verify-click", "1");
    return { text: row.getAttribute("data-model-id") };
  });
  if (firstTarget.text) {
    await page.click('[data-model-id][data-verify-click="1"]');
    await page.waitForTimeout(250);
    const after = await page.evaluate(() => ({
      menuOpen: Boolean(document.querySelector('[data-testid="model-menu"]')),
      label: document.querySelector('[data-testid="model-selector"]')?.textContent?.trim(),
      stored: JSON.parse(localStorage.getItem("oa-wave3-settings-v1") ?? "{}")?.provider + "/" + JSON.parse(localStorage.getItem("oa-wave3-settings-v1") ?? "{}")?.modelId,
    }));
    record(`[${tag}] selecting a searched model switches the active model`, firstTarget.text === after.stored && !after.menuOpen, { clicked: firstTarget.text, after });

    // ---- 6. recent list pins the just-used model ----------------------
    await openPicker(page);
    const recent = await page.evaluate(() => ({
      present: Boolean(document.querySelector('[data-testid="model-recent"]')),
      ids: [...document.querySelectorAll('[data-testid="model-recent"] [data-model-id]')].map((row) => row.getAttribute("data-model-id")),
      active: document.querySelector('[data-testid="model-menu"] [data-active="true"]')?.getAttribute("data-model-id"),
      recentFirst: document.querySelector('[data-testid="model-recent"]') === document.querySelector('[data-testid="model-list"]')?.firstElementChild,
    }));
    record(`[${tag}] recently used model is pinned at the top and marked active`, recent.present && recent.recentFirst && recent.ids[0] === firstTarget.text, recent);

    // ---- 7. favourite toggle -----------------------------------------
    const favBefore = recent.ids[0];
    await page.locator('[data-testid="model-recent"] .oa-model-fav').first().click();
    await page.waitForTimeout(150);
    const fav = await page.evaluate(() => ({
      section: Boolean(document.querySelector('[data-testid="model-favorites"]')),
      ids: [...document.querySelectorAll('[data-testid="model-favorites"] [data-model-id]')].map((row) => row.getAttribute("data-model-id")),
      stored: JSON.parse(localStorage.getItem("oa.modelPicker.favorites.v1") ?? "[]"),
    }));
    record(`[${tag}] star adds the model to the pinned 收藏 section`, fav.section && fav.ids.includes(favBefore) && fav.stored.includes(favBefore), fav);
    shots.push(await page.screenshot({ path: `/tmp/lane-oa-model-picker/${tag}-03-recent-fav.png` }));

    // ---- 8. picker still on top with the right panel + banner open -----
    await page.keyboard.press("Escape");
    await page.click('[data-testid="right-toggle"]');
    await page.waitForTimeout(200);
    await openPicker(page);
    const boxPanel = await menuBox(page);
    const viewPanel = await inViewport(page, boxPanel);
    const topPanel = await topmostAtMenu(page);
    record(`[${tag}] picker stays fully visible with the right panel open`, viewPanel.ok && topPanel.ok, { box: boxPanel, hits: topPanel.hits });
    shots.push(await page.screenshot({ path: `/tmp/lane-oa-model-picker/${tag}-04-with-panel.png` }));

    // ---- 9. list scrolls inside the menu (no page scroll hijack) -------
    const scroll = await page.evaluate(() => {
      const list = document.querySelector('[data-testid="model-list"]');
      if (!list) return { ok: false, reason: "no list" };
      const before = list.scrollTop;
      const beforeY = window.scrollY;
      list.scrollTop = 400;
      return {
        ok: list.scrollHeight > list.clientHeight || list.scrollTop > before,
        before,
        after: list.scrollTop,
        pageScrolled: window.scrollY !== beforeY,
        scrollHeight: list.scrollHeight,
        clientHeight: list.clientHeight,
      };
    });
    record(`[${tag}] model list scrolls inside the menu`, scroll.ok, scroll);
  } else {
    record(`[${tag}] selecting a searched model switches the active model`, false, "no row for 'claude opus'");
  }

  await page.close();
}

await run(1440, 900, "desktop-1440");
await run(1280, 800, "desktop-1280");
await run(540, 720, "narrow-540");

// short landscape phone: the menu must flip below the chip instead of clipping
{
  const page = await openPage(540, 420);
  await openPicker(page);
  const box = await menuBox(page);
  const view = await inViewport(page, box);
  record(`[narrow-540x420] picker flips into the viewport instead of clipping`, view.ok, { box, vp: page.viewportSize() });
  shots.push(await page.screenshot({ path: "/tmp/lane-oa-model-picker/narrow-540x420-open.png" }));
  await page.close();
}

await browser.close();
const failed = results.filter((r) => !r.ok);
writeFileSync("/tmp/lane-oa-model-picker/browser-verify.json", JSON.stringify({ results, shots }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log("FAILED:", failed.map((f) => f.name));
  process.exit(1);
}
