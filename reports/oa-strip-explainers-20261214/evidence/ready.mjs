// Ready-state evidence: initialize the local vault through the UI, save a
// gateway + key, then capture the empty state/hint and the composer placeholder.
import { chromium } from "playwright";
import fs from "node:fs";

const URL_ = process.env.URL_ || "http://127.0.0.1:8921/";
const OUT = process.env.OUT || "/tmp/lane-oa-strip-explainers/evidence/after";
fs.mkdirSync(OUT, { recursive: true });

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
  fs.writeFileSync(`${OUT}/${name}.txt`, lines.join("\n") + "\n");
  return lines;
}

const browser = await chromium.launch();

for (const [label, viewport] of [["desktop", { width: 1440, height: 900 }], ["narrow", { width: 540, height: 812 }]]) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  await page.addInitScript(() => {
    try { localStorage.clear(); localStorage.setItem("oa.right.open", "0"); } catch {}
  });
  await page.goto(URL_, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".oa-app", { timeout: 20000 });
  await page.waitForTimeout(700);

  // Open the vault panel in the sidebar and initialize it.
  if (label === "narrow") {
    await page.click('[data-testid="mobile-hamburger"]');
    await page.waitForTimeout(400);
  }
  const details = page.locator('[data-testid="vault-details"]');
  if (!(await details.evaluate((el) => el.open))) {
    await details.locator("summary").click();
    await page.waitForTimeout(300);
  }
  await page.click('[data-testid="vault-init-toggle"]');
  await page.waitForTimeout(300);
  await page.fill('[data-testid="vault-init-input"]', "passphrase-123456");
  await page.fill('[data-testid="vault-init-confirm-input"]', "passphrase-123456");
  await page.click('[data-testid="vault-init-submit"]');
  await page.waitForTimeout(2500);

  const status = await page.locator('[data-testid="vault-unlock-status"]').innerText().catch(() => "n/a");
  if (label === "narrow") {
    await page.click('[data-testid="sidebar-close"]');
    await page.waitForTimeout(400);
  }
  console.log(label, "vault status:", status.replace(/\s+/g, " "));

  // Save a gateway + key through the settings panel (both auto-save on change).
  if ((await page.locator(".oa-app").getAttribute("data-right-open")) !== "true") {
    await page.click('[data-testid="right-toggle"]');
    await page.waitForTimeout(500);
  }
  await page.fill('[data-testid="gateway-base"]', "https://gateway.example/v1");
  await page.fill('[data-testid="api-key"]', "sk-test-not-a-real-key");
  await page.waitForTimeout(800);

  const ph = await page.locator("#composer-input").getAttribute("placeholder").catch(() => null);

  // Clean empty-state capture: settings panel closed, entry still one click away.
  if ((await page.locator(".oa-app").getAttribute("data-right-open")) === "true") {
    await page.click('[data-testid="right-close"]');
    await page.waitForTimeout(500);
  }
  console.log(label, "composer placeholder:", ph);

  await dump(page, `${label}-empty-ready`);
  await page.screenshot({ path: `${OUT}/${label}-empty-ready.png` });

  // Session view with an assistant reply so the transcript is exercised.
  await page.addInitScript(() => {
    const id = "sess-explainers";
    const now = new Date().toISOString();
    const header = JSON.stringify({ opencodeSessionId: id, title: "整理 README" });
    const user = JSON.stringify({ type: "message", id: `${id}-u1`, parentId: null, timestamp: now, message: { role: "user", content: [{ type: "text", text: "帮我把 README 精简一下" }], timestamp: now } });
    const bot = JSON.stringify({ type: "message", id: `${id}-a1`, parentId: `${id}-u1`, timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "已精简 README：删掉重复段落，保留安装、用法与许可三段。" }], timestamp: now } });
    localStorage.setItem("oa.wave3.sessions.v1", JSON.stringify([{ id, opencodeSessionId: id, title: "整理 README", updatedAt: Date.now(), jsonl: [header, user, bot].join("\n") + "\n" }]));
    localStorage.setItem("oa.wave3.active.v1", id);
  });
  await page.goto(URL_, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".oa-app", { timeout: 20000 });
  await page.waitForTimeout(900);
  await dump(page, `${label}-session-ready`);
  await page.screenshot({ path: `${OUT}/${label}-session-ready.png` });

  await ctx.close();
}

await browser.close();
console.log("ready evidence ->", OUT);
