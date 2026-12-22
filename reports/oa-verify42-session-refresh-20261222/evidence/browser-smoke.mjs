import { chromium } from "playwright";
import fs from "node:fs";
const BASE = process.env.BASE ?? "http://127.0.0.1:8847";
const OUT = process.env.OUT ?? "/tmp/oa-verify42-session-refresh-20261222/browser/out";
fs.mkdirSync(OUT, { recursive: true });
const results = [];
const rec = (id, name, ok, detail) => { const status = ok ? "PASS" : "FAIL"; results.push({ id, name, status, detail }); console.log(`${status}  ${id} ${name} :: ${JSON.stringify(detail)}`); };
const browser = await chromium.launch();
function watch(page) { const errors = []; page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); }); page.on("pageerror", (e) => errors.push("pageerror: " + e.message)); return errors; }
async function newPage(viewport) { const ctx = await browser.newContext({ viewport }); const page = await ctx.newPage(); return { ctx, page, errors: watch(page) }; }
const activeRowId = (page) => page.locator('[data-testid^="recent-task-"][data-active="true"]').first().getAttribute("data-session-id");
const unnamedIds = (page) => page.locator('[data-testid^="recent-task-"]').evaluateAll((els) => els.filter((e) => (e.innerText || "").includes("未命名会话")).map((e) => e.getAttribute("data-session-id")));
async function boot(page, url) { const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 }); await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 30000 }); await page.waitForTimeout(600); return resp; }
{
  const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
  const resp = await boot(page, BASE + "/");
  const title = await page.title();
  rec("A0", "main page real startup", resp.status() === 200 && title === "one-agent" && (await page.locator("#boot").count()) === 0, { http: resp.status(), title, bootGone: (await page.locator("#boot").count()) === 0 });
  await page.screenshot({ path: `${OUT}/desktop-boot.png` });
  const before = await unnamedIds(page); const activeBefore = await activeRowId(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 30000 }); await page.waitForTimeout(600);
  const after = await unnamedIds(page); const activeAfter = await activeRowId(page);
  rec("D1", "unnamed session after reload (VERIFY42 refresh)", before.length === 1 && after.length === 1 && before[0] === after[0] && activeAfter === after[0], { before, after, activeBefore, activeAfter });
  rec("A1", "desktop console/page errors", errors.length === 0, { errors });
  await ctx.close();
}
{
  const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
  await boot(page, BASE + "/");
  const rowCount = () => page.locator('[data-testid^="recent-task-"]').count();
  const r0 = await rowCount(); const active0 = await activeRowId(page);
  await page.click('[data-testid="new-task"]'); await page.waitForTimeout(300);
  const r1 = await rowCount(); const active1 = await activeRowId(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 30000 }); await page.waitForTimeout(600);
  const r2 = await rowCount(); const active2 = await activeRowId(page);
  rec("B1", "new task creates a row and the same row is restored after reload", r1 === r0 + 1 && r2 === r1 && active1 !== active0 && active2 === active1, { r0, r1, r2, active0, active1, active2 });
  rec("B2", "new-task console/page errors", errors.length === 0, { errors });
  await ctx.close();
}
for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
  const tag = `${vp.width}x${vp.height}`;
  const { ctx, page, errors } = await newPage(vp);
  await boot(page, BASE + "/");
  const metrics = await page.evaluate(() => ({ innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
  const composer = await page.locator('[data-testid="composer"]').boundingBox();
  await page.click('[data-testid="mobile-hamburger"]'); await page.waitForTimeout(200);
  const drawerOpen = await page.locator(".oa-app").getAttribute("data-drawer-open");
  await page.click('[data-testid="sidebar-close"]'); await page.waitForTimeout(200);
  const drawerClosed = await page.locator(".oa-app").getAttribute("data-drawer-open");
  await page.screenshot({ path: `${OUT}/narrow-${tag}.png` });
  rec(`C-${tag}`, "narrow viewport: no horizontal overflow, composer in view, drawer opens/closes", metrics.innerWidth === metrics.scrollWidth && !!composer && composer.x >= 0 && composer.x + composer.width <= vp.width && drawerOpen === "true" && drawerClosed === "false", { ...metrics, composer, drawerOpen, drawerClosed, errors });
  await ctx.close();
}
{
  const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
  const resp = await page.goto(BASE + "/logs.html", { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(500);
  rec("E1", "logs page real startup", resp.status() === 200, { http: resp.status(), title: await page.title() });
  rec("E2", "logs page console/page errors", errors.length === 0, { errors });
  await ctx.close();
}
await browser.close();
fs.writeFileSync(`${OUT}/browser-results.json`, JSON.stringify(results, null, 2));
const summary = results.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {});
console.log("SUMMARY", JSON.stringify(summary));
process.exit(results.some((r) => r.status !== "PASS") ? 1 : 0);
