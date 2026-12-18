// OA-STRIP-EXPLAINERS: per-screen screenshots of the built bundle.
// Desktop 1440x900 + narrow 540x812. Real Chromium, no network calls.
import { chromium } from "playwright";
import fs from "node:fs";

const URL_ = process.env.URL_ || "http://127.0.0.1:8921/";
const OUT = process.env.OUT || "/tmp/lane-oa-strip-explainers/evidence";
fs.mkdirSync(OUT, { recursive: true });

function seed() {
  const id = "sess-explainers";
  const now = new Date().toISOString();
  const header = JSON.stringify({ opencodeSessionId: id, title: "整理 README" });
  const user = JSON.stringify({
    type: "message", id: `${id}-u1`, parentId: null, timestamp: now,
    message: { role: "user", content: [{ type: "text", text: "帮我把 README 精简一下" }], timestamp: now },
  });
  const bot = JSON.stringify({
    type: "message", id: `${id}-a1`, parentId: `${id}-u1`, timestamp: now,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "已精简 README：删掉重复段落，保留安装、用法与许可三段。" }],
      timestamp: now,
    },
  });
  return {
    key: "oa.wave3.sessions.v1",
    record: { id, opencodeSessionId: id, title: "整理 README", updatedAt: Date.now(), jsonl: [header, user, bot].join("\n") + "\n" },
  };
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
  await page.waitForTimeout(900);
}

async function shot(page, name) {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
}

const browser = await chromium.launch();

for (const [label, viewport] of [["desktop", { width: 1440, height: 900 }], ["narrow", { width: 540, height: 812 }]]) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await ctx.newPage();

  // 1) empty state
  await boot(page, false);
  await shot(page, `${label}-empty`);

  // 2) settings panel open
  await page.click('[data-testid="right-toggle"]');
  await page.waitForTimeout(500);
  await shot(page, `${label}-settings`);

  // 3) settings panel + dev mode (all panels visible)
  const toggle = page.locator('[data-testid="dev-mode-toggle"]');
  if (await toggle.count()) {
    await toggle.click();
    await page.waitForTimeout(500);
    await shot(page, `${label}-settings-dev`);
    await toggle.click();
    await page.waitForTimeout(300);
  }

  // 4) global search overlay
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  await page.click('[data-testid="global-search-open"]');
  await page.waitForTimeout(400);
  await shot(page, `${label}-search`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  // 5) conversation view with a seeded session
  await boot(page, true);
  await shot(page, `${label}-session`);
  if (label === "narrow") {
    await page.click('[data-testid="mobile-hamburger"]');
    await page.waitForTimeout(500);
    await shot(page, `${label}-drawer`);
  }

  await ctx.close();
}

await browser.close();
console.log("shots ->", OUT);
