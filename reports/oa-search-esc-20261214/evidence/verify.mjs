import { chromium } from "playwright";
import fs from "node:fs";

const URL = process.env.URL ?? "http://127.0.0.1:8200/index.html";
const OUT = process.env.OUT ?? "/tmp/lane-oa-search-esc/evidence";
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const results = {};

async function run(label, width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e.message)));
  await page.goto(URL, { waitUntil: "load" });
  await page.waitForTimeout(2200);

  const layer = page.locator('[data-testid="global-search-layer"]');
  const openBtn = page.locator('[data-testid="global-search-open"]');
  const rightOpen = () => page.evaluate(() => document.querySelector(".oa-app")?.getAttribute("data-right-open"));
  const report = { width, height };

  // make sure the right panel starts closed
  if ((await rightOpen()) === "true") {
    await page.locator('[data-testid="right-close"]').click();
    await page.waitForTimeout(150);
  }

  // 1. open via header button, Esc with input focused
  await openBtn.click();
  await page.waitForTimeout(250);
  report.focusAfterOpen = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
  report.footerText = (await layer.locator(".oa-gsearch-foot").innerText()).trim();
  report.footerHasEscHint = /Esc/.test(report.footerText);
  await page.screenshot({ path: `${OUT}/${label}-search-open.png` });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  report.inputFocusedEscClosed = (await layer.count()) === 0;
  await page.screenshot({ path: `${OUT}/${label}-search-closed-input-esc.png` });

  // 2. reopen via Ctrl+K, blur (focus outside), Esc
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(250);
  report.ctrlKOpened = (await layer.count()) === 1;
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  report.focusOutside = await page.evaluate(() => document.activeElement?.tagName);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  report.outsideFocusedEscClosed = (await layer.count()) === 0;

  // 3. keep right panel open, open search, Esc must close only search
  await page.locator('[data-testid="right-toggle"]').click();
  await page.waitForTimeout(250);
  report.rightPanelBeforeSearch = await rightOpen();
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/${label}-search-over-settings.png` });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  report.searchClosedOverSettings = (await layer.count()) === 0;
  report.rightPanelStillOpen = await rightOpen();
  await page.screenshot({ path: `${OUT}/${label}-settings-after-search-esc.png` });
  // second Esc closes the settings panel (its own binding still works)
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  report.rightPanelClosedOnSecondEsc = (await rightOpen()) === "false";

  // 4. plain Escape with search closed must not throw / must not reopen anything
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  report.searchStayedClosed = (await layer.count()) === 0;

  report.pageErrors = errors;
  results[label] = report;
  await page.close();
}

await run("desktop", 1440, 900);
await run("narrow", 540, 812);

fs.writeFileSync(`${OUT}/verify.json`, JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
await browser.close();
