// OA-ERROR-PLAIN (2026-12-14): real-browser (Chromium) verification of the
// historical transcript error rendering on the locally built bundle.
// Desktop 1440x900 and narrow 540x812. No network, no vault, no key material:
// the session JSONL is seeded into localStorage exactly as an older client
// persisted it (raw resolver text inside `生成失败：…`).
import { chromium } from "playwright";
import fs from "node:fs";

const URL_ = "http://127.0.0.1:8911/";
const OUT = "/tmp/lane-oa-error-plain/evidence";
fs.mkdirSync(OUT, { recursive: true });

const RAW_LOCKED = "生成失败：credential resolution failed: VAULT_LOCKED";
const RAW_PROVIDER = "生成失败：upstream exploded: mock provider 500";

function seedSession(id) {
  const header = JSON.stringify({ opencodeSessionId: id, title: "历史错误渲染验证" });
  const line = (entry) => JSON.stringify(entry);
  const now = new Date().toISOString();
  const user = line({
    type: "message",
    id: `${id}-u1`,
    parentId: null,
    timestamp: now,
    message: { role: "user", content: [{ type: "text", text: "帮我改一下这段代码" }], timestamp: now },
  });
  const a1 = line({
    type: "message",
    id: `${id}-a1`,
    parentId: `${id}-u1`,
    timestamp: now,
    message: { role: "assistant", content: [{ type: "text", text: RAW_LOCKED }], timestamp: now },
  });
  const a2 = line({
    type: "message",
    id: `${id}-a2`,
    parentId: `${id}-a1`,
    timestamp: now,
    message: { role: "assistant", content: [{ type: "text", text: RAW_PROVIDER }], timestamp: now },
  });
  return {
    record: {
      id,
      opencodeSessionId: id,
      title: "历史错误渲染验证",
      updatedAt: Date.now(),
      jsonl: [header, user, a1, a2].join("\n") + "\n",
    },
  };
}

async function open(page, id) {
  await page.addInitScript(
    ({ key, active, record }) => {
      localStorage.setItem(key, JSON.stringify([record]));
      localStorage.setItem(active, record.id);
    },
    { key: "oa.wave3.sessions.v1", active: "oa.wave3.active.v1", record: seedSession(id).record },
  );
  await page.goto(URL_, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="transcript-error"]', { timeout: 15000 });
  await page.waitForTimeout(300);
}

async function read(page) {
  return page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('[data-testid="transcript-error"]'));
    const list = document.querySelector('[data-testid="message-list"]');
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    return {
      count: cards.length,
      codes: cards.map((c) => c.getAttribute("data-code")),
      texts: cards.map((c) => c.querySelector('[data-testid="transcript-error-text"]')?.textContent ?? ""),
      detailVisible: cards.map((c) => !!c.querySelector('[data-testid="transcript-error-detail"]')),
      closeLabels: cards.map((c) => c.querySelector('[data-testid="transcript-error-close"]')?.getAttribute("aria-label") ?? null),
      detailToggles: cards.map((c) => (c.querySelector('[data-testid="transcript-error-detail-toggle"]')?.textContent ?? "").trim()),
      firstBox: box(cards[0]),
      closeBox: box(cards[0]?.querySelector('[data-testid="transcript-error-close"]')),
      transcriptText: list?.textContent ?? "",
      rawInTranscript: /VAULT_LOCKED|credential resolution failed|upstream exploded|mock provider/i.test(list?.textContent ?? ""),
      viewport: { w: window.innerWidth, h: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      bodyOverflowX: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
}

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
};

const browser = await chromium.launch();

// ---- desktop ---------------------------------------------------------------
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const id = "b7b7b7b7-1111-4222-8333-944444444444";
  await open(page, id);
  const a = await read(page);
  check("desktop: two stored failures render as error lines", a.count === 2, a.count);
  check("desktop: human copy, no raw code in the sentence", a.texts[0] === "金库未解锁，消息没有发出去。" && a.texts[1] === "生成失败，请重试。", a.texts);
  check("desktop: stable codes on data-code", JSON.stringify(a.codes) === JSON.stringify(["VAULT_LOCKED", "UNKNOWN"]), a.codes);
  check("desktop: raw resolver text absent from the transcript", a.rawInTranscript === false);
  check("desktop: detail collapsed by default, 详情 present", a.detailVisible.every((v) => v === false) && a.detailToggles.every((t) => t === "详情"), { detailVisible: a.detailVisible, toggles: a.detailToggles });
  check("desktop: dismiss button present with a label", a.closeLabels.every((l) => l === "忽略这条错误"), a.closeLabels);
  await page.screenshot({ path: `${OUT}/desktop-1440-collapsed.png` });

  await page.locator('[data-testid="transcript-error"]').first().locator('[data-testid="transcript-error-detail-toggle"]').click();
  const expanded = await page.evaluate(() => {
    const c = document.querySelector('[data-testid="transcript-error"]');
    return {
      aria: c.querySelector('[data-testid="transcript-error-detail-toggle"]').getAttribute("aria-expanded"),
      detail: c.querySelector('[data-testid="transcript-error-detail"]')?.textContent ?? null,
      transcript: document.querySelector('[data-testid="message-list"]').textContent,
    };
  });
  check("desktop: 详情 reveals the raw text on demand", expanded.aria === "true" && expanded.detail === "credential resolution failed: VAULT_LOCKED", expanded.detail);
  await page.screenshot({ path: `${OUT}/desktop-1440-detail-open.png` });
  await page.locator('[data-testid="transcript-error"]').first().locator('[data-testid="transcript-error-detail-toggle"]').click();
  const collapsedAgain = await page.evaluate(() => !!document.querySelector('[data-testid="transcript-error-detail"]'));
  check("desktop: 详情 collapses again", collapsedAgain === false);

  await page.locator('[data-testid="transcript-error"]').first().locator('[data-testid="transcript-error-close"]').click();
  const afterClose = await read(page);
  const persisted = await page.evaluate(() => localStorage.getItem("oa-error-dismissed-v1"));
  check("desktop: close removes only that entry", afterClose.count === 1 && afterClose.texts[0] === "生成失败，请重试。", afterClose.texts);
  check("desktop: dismissal persisted browser-locally", typeof persisted === "string" && persisted.includes(`${id}-a1`), persisted);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="transcript-error"]', { timeout: 15000 });
  await page.waitForTimeout(300);
  const afterReload = await read(page);
  check("desktop: reload does not bring the dismissed error back", afterReload.count === 1 && afterReload.texts[0] === "生成失败，请重试。", { count: afterReload.count, texts: afterReload.texts });
  check("desktop: no horizontal overflow", afterReload.bodyOverflowX === false, { scrollWidth: afterReload.scrollWidth, viewport: afterReload.viewport });
  await page.screenshot({ path: `${OUT}/desktop-1440-after-close-reload.png` });
  await ctx.close();
}

// ---- narrow 540px ----------------------------------------------------------
{
  const ctx = await browser.newContext({ viewport: { width: 540, height: 812 } });
  const page = await ctx.newPage();
  const id = "c8c8c8c8-5555-4666-8777-888888888888";
  await open(page, id);
  const a = await read(page);
  check("540px: two stored failures render as error lines", a.count === 2, a.count);
  check("540px: human copy only", a.texts[0] === "金库未解锁，消息没有发出去。" && a.texts[1] === "生成失败，请重试。", a.texts);
  check("540px: raw resolver text absent from the transcript", a.rawInTranscript === false);
  check("540px: detail collapsed by default", a.detailVisible.every((v) => v === false), a.detailVisible);
  check(
    "540px: error card fits the viewport (no clipped close button)",
    a.firstBox !== null && a.firstBox.x >= 0 && a.firstBox.x + a.firstBox.w <= 540 &&
      a.closeBox !== null && a.closeBox.x + a.closeBox.w <= 540 && a.closeBox.w >= 16,
    { card: a.firstBox, close: a.closeBox },
  );
  check("540px: no horizontal page overflow", a.bodyOverflowX === false, { scrollWidth: a.scrollWidth, viewport: a.viewport });
  await page.screenshot({ path: `${OUT}/narrow-540-collapsed.png` });

  await page.locator('[data-testid="transcript-error"]').first().locator('[data-testid="transcript-error-detail-toggle"]').click();
  const narrowDetail = await read(page);
  check(
    "540px: 详情 wraps inside the card and keeps the close button reachable",
    narrowDetail.detailVisible[0] === true &&
      narrowDetail.firstBox.x >= 0 &&
      narrowDetail.firstBox.x + narrowDetail.firstBox.w <= 540 &&
      narrowDetail.bodyOverflowX === false,
    { card: narrowDetail.firstBox, scrollWidth: narrowDetail.scrollWidth },
  );
  await page.screenshot({ path: `${OUT}/narrow-540-detail-open.png` });

  await page.locator('[data-testid="transcript-error"]').first().locator('[data-testid="transcript-error-close"]').click();
  const narrowClosed = await read(page);
  check("540px: close dismisses the entry", narrowClosed.count === 1, narrowClosed.count);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="transcript-error"]', { timeout: 15000 });
  await page.waitForTimeout(300);
  const narrowReload = await read(page);
  check("540px: reload keeps it dismissed", narrowReload.count === 1, narrowReload.count);
  await page.screenshot({ path: `${OUT}/narrow-540-after-close-reload.png` });
  await ctx.close();
}

await browser.close();
const failed = results.filter((r) => !r.pass);
fs.writeFileSync(`${OUT}/browser-result.json`, JSON.stringify({ url: URL_, results, failed: failed.length }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) process.exit(1);
