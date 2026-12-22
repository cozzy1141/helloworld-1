/**
 * OA-VERIFY50-TASK-LEDGER real-browser smoke.
 *
 * Runs Chromium against the real `wrangler dev` Worker serving the rebuilt
 * `public/` bundle. Verifies the TaskPanel wiring at the composition boundary:
 *   - a task seeded in localStorage `oa.tasks.v1` renders in TaskPanel;
 *   - reload reloads the same task from localStorage (durable reconnect);
 *   - a localStorage status update is reflected as 1/1 completed after reload;
 *   - a second tab loses the workspace writer lease and TaskPanel shows the
 *     read-only banner while the first tab still holds the lock;
 *   - no console/page errors on the key path.
 */
import { chromium } from "playwright";
import fs from "node:fs";

const BASE = process.env.BASE ?? "http://127.0.0.1:18850";
const OUT = process.env.OUT ?? "/tmp/oa-verify50-browser/out";
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const rec = (id, name, ok, detail) => {
  const status = ok ? "PASS" : "FAIL";
  results.push({ id, name, status, detail });
  console.log(`${status}  ${id} ${name} :: ${JSON.stringify(detail)}`);
};

const browser = await chromium.launch();

function watch(page) {
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  return errors;
}

const seedScript = () => {
  if (!localStorage.getItem("oa.tasks.v1")) {
    const now = Date.now();
    localStorage.setItem("oa.tasks.v1", JSON.stringify({
      version: 1,
      updatedAt: now,
      tasks: [{
        id: "task-browser-seed",
        title: "浏览器持久化任务",
        goal: "survives reload in real browser",
        status: "in-progress",
        acceptance: [{ id: "ac-1", text: "render and reload", done: false }],
        parentId: null,
        blockedBy: [],
        sessionIds: [],
        compactionEntryIds: [],
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      }],
    }));
  }
  localStorage.setItem("oa-dev-mode-v1", "on");
};

const PANEL = '.oa-panel-section[aria-label="任务账本"] section[aria-label="任务账本"]';
const panelText = (page) => page.locator(PANEL).innerText();

const panelReady = async (page) => {
  await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 30000 });
  await page.waitForSelector(PANEL, { state: "attached", timeout: 30000 });
  await page.waitForTimeout(400);
};

const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await ctx.addInitScript(seedScript);
const page = await ctx.newPage();
const errors = watch(page);

const resp = await page.goto(BASE + "/", { waitUntil: "networkidle", timeout: 60000 });
await panelReady(page);
const entry = await page.evaluate(() =>
  document.querySelector('script[type="module"]')?.getAttribute("src") ?? "",
);
const title = await page.title();
const bootGone = (await page.locator("#boot").count()) === 0;
const panel1 = await panelText(page);
rec("A0", "real Worker + rebuilt bundle boot",
  resp.status() === 200 && title === "one-agent" && bootGone && /wave3-app-.*\.js/.test(entry),
  { http: resp.status(), title, bootGone, entry });
rec("T1", "seeded localStorage task renders in TaskPanel",
  panel1.includes("浏览器持久化任务") && panel1.includes("0/1 已完成") && panel1.includes("1 进行中"),
  { panel: panel1.slice(0, 240) });

await page.evaluate(() => {
  const details = document.querySelector('[data-testid="advanced-panel"]');
  if (details) details.open = true;
});
await page.screenshot({ path: `${OUT}/task-panel.png`, fullPage: true });

await page.reload({ waitUntil: "networkidle" });
await panelReady(page);
const panel2 = await panelText(page);
rec("T2", "task survives a real browser reload from localStorage",
  panel2.includes("浏览器持久化任务") && panel2.includes("0/1 已完成"),
  { panel: panel2.slice(0, 240) });

await page.evaluate(() => {
  const raw = localStorage.getItem("oa.tasks.v1");
  const doc = JSON.parse(raw);
  doc.tasks[0].status = "done";
  doc.tasks[0].acceptance[0].done = true;
  doc.updatedAt = Date.now();
  localStorage.setItem("oa.tasks.v1", JSON.stringify(doc));
});
await page.reload({ waitUntil: "networkidle" });
await panelReady(page);
const panel3 = await panelText(page);
rec("T3", "updated localStorage status is reflected after reload",
  panel3.includes("浏览器持久化任务") && panel3.includes("1/1 已完成") && panel3.includes("100%"),
  { panel: panel3.slice(0, 240) });

// Second tab in the same browser context shares origin storage + Web Locks.
const page2 = await ctx.newPage();
const errors2 = watch(page2);
await page2.goto(BASE + "/", { waitUntil: "networkidle", timeout: 60000 });
await panelReady(page2);
const panelReadOnly = await panelText(page2);
const secondBanner = await page2.locator('[data-testid="vfs-readonly-banner"]').count();
const locksInfo = await page2.evaluate(async () => ({
  hasLocks: Boolean(navigator.locks),
  hasOpfs: Boolean(navigator.storage?.getDirectory),
}));
rec("T4", "second tab is read-only and TaskPanel shows the lease banner",
  panelReadOnly.includes("只读：另一标签页占用写锁。") && secondBanner === 1,
  { panel: panelReadOnly.slice(0, 240), secondBanner, ...locksInfo });

const page1BannerWhileSecondOpen = await page.locator('[data-testid="vfs-readonly-banner"]').count();
rec("T5", "first tab keeps the writer lease", page1BannerWhileSecondOpen === 0,
  { firstTabBanner: page1BannerWhileSecondOpen });
await page2.close();

rec("E1", "console/page errors on desktop key path", errors.length === 0 && errors2.length === 0,
  { page1: errors, page2: errors2 });

await ctx.close();
await browser.close();

fs.writeFileSync(`${OUT}/browser-results.json`, JSON.stringify(results, null, 2));
const failed = results.filter((r) => r.status !== "PASS");
console.log(`SUMMARY ${JSON.stringify({ PASS: results.length - failed.length, FAIL: failed.length })}`);
process.exit(failed.length ? 1 : 0);
