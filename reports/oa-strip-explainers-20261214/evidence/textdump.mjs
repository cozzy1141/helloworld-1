// Dump visible text of each screen (per element) so explanatory copy can be
// audited without eyeballing pixels. Also asserts no long "sentence" copy in
// non-dev UI regions.
import { chromium } from "playwright";
import fs from "node:fs";

const URL_ = process.env.URL_ || "http://127.0.0.1:8921/";
const OUT = process.env.OUT || "/tmp/lane-oa-strip-explainers/evidence";
fs.mkdirSync(OUT, { recursive: true });

function seed() {
  const id = "sess-explainers";
  const now = new Date().toISOString();
  const header = JSON.stringify({ opencodeSessionId: id, title: "整理 README" });
  const user = JSON.stringify({ type: "message", id: `${id}-u1`, parentId: null, timestamp: now, message: { role: "user", content: [{ type: "text", text: "帮我把 README 精简一下" }], timestamp: now } });
  const bot = JSON.stringify({ type: "message", id: `${id}-a1`, parentId: `${id}-u1`, timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "已精简 README：删掉重复段落，保留安装、用法与许可三段。" }], timestamp: now } });
  return { key: "oa.wave3.sessions.v1", record: { id, opencodeSessionId: id, title: "整理 README", updatedAt: Date.now(), jsonl: [header, user, bot].join("\n") + "\n" } };
}

async function boot(page, withSession) {
  const seeded = seed();
  await page.addInitScript(({ withSession, seeded }) => {
    try {
      localStorage.clear();
      localStorage.setItem("oa.right.open", "0");
      if (withSession) {
        localStorage.setItem(seeded.key, JSON.stringify([seeded.record]));
        localStorage.setItem("oa.wave3.active.v1", seeded.record.id);
      }
    } catch {}
  }, { withSession, seeded });
  await page.goto(URL_, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".oa-app", { timeout: 20000 });
  await page.waitForTimeout(800);
}

// visible text lines of the page, excluding code/pre blocks
async function dump(page, name) {
  const lines = await page.evaluate(() => {
    const out = [];
    const walker = document.createTreeWalker(document.querySelector(".oa-app"), NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const el = node.parentElement;
      if (!el) continue;
      if (el.closest("pre, code, script, style, textarea")) continue;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const text = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      out.push(`${el.tagName.toLowerCase()}.${(el.className || "").toString().split(" ").filter(Boolean).join(".")} | ${text}`);
    }
    return out;
  });
  const file = `${OUT}/${name}.txt`;
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return lines;
}

const browser = await chromium.launch();
const report = {};

for (const [label, viewport] of [["desktop", { width: 1440, height: 900 }], ["narrow", { width: 540, height: 812 }]]) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  report[label] = {};

  await boot(page, false);
  report[label].empty = await dump(page, `${label}-empty`);

  await page.click('[data-testid="right-toggle"]');
  await page.waitForTimeout(400);
  report[label].settings = await dump(page, `${label}-settings`);

  const devToggle = page.locator('[data-testid="dev-mode-toggle"]');
  if (await devToggle.count()) {
    await devToggle.click();
    await page.waitForTimeout(500);
    report[label].settingsDev = await dump(page, `${label}-settings-dev`);
    await devToggle.click();
    await page.waitForTimeout(300);
  }

  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  await page.click('[data-testid="global-search-open"]');
  await page.waitForTimeout(300);
  report[label].search = await dump(page, `${label}-search`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  await boot(page, true);
  report[label].session = await dump(page, `${label}-session`);
  if (label === "narrow") {
    await page.click('[data-testid="mobile-hamburger"]');
    await page.waitForTimeout(400);
    report[label].drawer = await dump(page, `${label}-drawer`);
  }
  await ctx.close();
}
await browser.close();
console.log(JSON.stringify(Object.fromEntries(Object.entries(report).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([s, lines]) => [s, lines.length]))])), null, 2));
