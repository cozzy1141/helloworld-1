/**
 * OA-VERIFY53-R2 real-browser smoke for CronPanel create-failure feedback.
 * Runs Chromium against real `wrangler dev --local` serving the rebuilt public bundle.
 */
import { chromium } from "playwright";
import fs from "node:fs";

const BASE = process.env.BASE ?? "http://127.0.0.1:18853";
const OUT = process.env.OUT ?? "/tmp/oa-verify53r2-aa7835e8/browser/out";
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const rec = (id, name, ok, detail) => {
  const status = ok ? "PASS" : "FAIL";
  results.push({ id, name, status, detail });
  console.log(`${status}  ${id} ${name} :: ${JSON.stringify(detail)}`);
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => {
  localStorage.setItem("oa-dev-mode-v1", "on");
  localStorage.setItem("oa-ui-right-panel-v1", "open");
  window.__oaUnhandled = [];
  window.addEventListener("unhandledrejection", (event) => {
    window.__oaUnhandled.push(String(event.reason?.message ?? event.reason));
  });
});
const page = await ctx.newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
page.on("pageerror", (e) => errors.push("pageerror: " + e.message));

const resp = await page.goto(BASE + "/", { waitUntil: "networkidle", timeout: 60000 });
await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 30000 });
await page.waitForSelector('[data-testid="advanced-panel"]', { state: "attached", timeout: 30000 });
const entry = await page.evaluate(() =>
  document.querySelector('script[type="module"]')?.getAttribute("src") ?? "",
);
const bootGone = (await page.locator("#boot").count()) === 0;
const title = await page.title();
rec("A0", "real Worker + rebuilt bundle boot",
  resp.status() === 200 && title === "one-agent" && bootGone && /wave3-app-.*\.js/.test(entry),
  { http: resp.status(), title, bootGone, entry });

const PANEL = '.oa-panel-section[aria-label="定时任务"] section[aria-label="定时任务"]';
await page.evaluate(() => {
  const details = document.querySelector('[data-testid="advanced-panel"]');
  if (details) details.open = true;
});
const panel = page.locator(PANEL);
await panel.waitFor({ state: "attached", timeout: 30000 });
const form = panel.locator('[data-testid="cron-form"]');
await form.waitFor({ state: "visible", timeout: 30000 });
const cronInput = panel.locator('input[aria-label="cron expression"]');
const briefInput = panel.locator('input[aria-label="task brief"]');
const submit = form.locator('button[type="submit"]');

// C1: invalid cron submit -> visible inline alert, no unhandled rejection, draft kept.
await cronInput.fill("not a cron");
await briefInput.fill("check CI");
await submit.click();
const alert = panel.locator('[data-testid="cron-create-error"]');
await alert.waitFor({ state: "visible", timeout: 5000 });
const alertText = (await alert.innerText()).trim();
const alertRole = await alert.getAttribute("role");
const headerAfterFailure = (await panel.locator("header span").innerText()).trim();
const cronAfterFailure = await cronInput.inputValue();
const briefAfterFailure = await briefInput.inputValue();
const unhandledAfterFailure = await page.evaluate(() => window.__oaUnhandled ?? []);
rec("C1", "invalid cron shows inline alert and preserves draft",
  alertRole === "alert" && /5 个字段|cron/i.test(alertText) &&
  headerAfterFailure.includes("0 个计划") && cronAfterFailure === "not a cron" &&
  briefAfterFailure === "check CI" && unhandledAfterFailure.length === 0,
  { alertRole, alertText, headerAfterFailure, cronAfterFailure, briefAfterFailure, unhandledAfterFailure });

await page.screenshot({ path: `${OUT}/cron-create-error.png`, fullPage: true });

// C2: corrected cron submit -> schedule created, error cleared, draft reset.
await cronInput.fill("*/15 * * * *");
await submit.click();
await panel.getByText("check CI").first().waitFor({ state: "visible", timeout: 5000 });
const alertCountAfterSuccess = await panel.locator('[data-testid="cron-create-error"]').count();
const headerAfterSuccess = (await panel.locator("header span").innerText()).trim();
const briefAfterSuccess = await briefInput.inputValue();
const unhandledFinal = await page.evaluate(() => window.__oaUnhandled ?? []);
rec("C2", "corrected cron creates schedule, clears alert, resets brief",
  alertCountAfterSuccess === 0 && headerAfterSuccess.includes("1 个计划") &&
  briefAfterSuccess === "" && unhandledFinal.length === 0,
  { alertCountAfterSuccess, headerAfterSuccess, briefAfterSuccess, unhandledFinal });

rec("E1", "no console/page errors or unhandled rejections on key path",
  errors.length === 0 && unhandledFinal.length === 0,
  { consolePageErrors: errors, unhandled: unhandledFinal });

await ctx.close();
await browser.close();
fs.writeFileSync(`${OUT}/browser-results.json`, JSON.stringify(results, null, 2));
const failed = results.filter((r) => r.status !== "PASS");
console.log(`SUMMARY ${JSON.stringify({ PASS: results.length - failed.length, FAIL: failed.length })}`);
process.exit(failed.length ? 1 : 0);
