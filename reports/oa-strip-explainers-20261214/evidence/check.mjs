// OA-STRIP-EXPLAINERS acceptance check in a real Chromium page.
// Desktop 1440x900 + narrow 540x812. Asserts: no explainer copy left, all
// entries still reachable, and the dev panel keeps its panels.
import { chromium } from "playwright";
import fs from "node:fs";

const URL_ = process.env.URL_ || "http://127.0.0.1:8921/";
const OUT = process.env.OUT || "/tmp/lane-oa-strip-explainers/evidence/after";
fs.mkdirSync(OUT, { recursive: true });

const FORBIDDEN = [
  "会话 ID、会话树与调试面板只在这里露出",
  "填自己的网关地址和 API key",
  "价格仅供参考",
  "vault 口令只用于加密本机存储",
  "两者不是一回事",
  "输入关键词后搜索本机会话的标题与消息内容",
  "本机会话里没有包含",
  "60 秒轮询仅在本页存活时生效",
  "关闭其他标签页后刷新即可写入",
  "未作决定前工具不会执行",
  "暂无 MCP 工具，写操作默认拒绝",
  "仅支持 Streamable HTTP（浏览器不支持 stdio）",
  "面板不回退为空态，错误保持可见",
  "快照存储未接入本宿主：面板只读",
  "解锁入口由 vault 解锁 UI 提供，本面板不自建解锁流程",
  "未声明：自定义适配器不报告加密状态",
  "按路径模式自动放行",
  "仅本机展示，无通知服务",
  "跳转到此条目（后续写入从这里分支）",
  "在此条目 fork 新分支（原分支写入摘要边界）",
];

const CRITICAL_ENTRIES = [
  "[data-testid=new-task]",
  "[data-testid=right-toggle]",
  "[data-testid=global-search-open]",
  "[data-testid=theme-toggle], .oa-theme-toggle",
  "#composer-input",
  "[data-testid=model-picker] , .oa-model-btn",
  "[data-testid=sidebar-collapse], [data-testid=mobile-hamburger]",
];

const DEV_PANELS = [
  '[data-testid="generation-panel"]',
  '[data-testid="task-ledger"], section[aria-label="任务账本"]',
  '[data-testid="approval"]',
  'section[aria-label="改动预览"]',
  'section[aria-label="定时任务"]',
  'section[aria-label="MCP 工具"]',
  '[data-testid="snapshot-vault-section"]',
  'section[aria-label="终端"]',
];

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

const visibleText = (page) =>
  page.evaluate(() => {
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
      if (text) out.push(text);
    }
    return out.join("\n");
  });

const results = [];
const record = (name, ok, detail = "") => results.push({ name, ok, detail });

const browser = await chromium.launch();
for (const [label, viewport] of [["desktop", { width: 1440, height: 900 }], ["narrow", { width: 540, height: 812 }]]) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();

  // --- empty state
  await boot(page, false);
  let text = await visibleText(page);
  for (const bad of FORBIDDEN) record(`${label}/empty: no "${bad.slice(0, 18)}"`, !text.includes(bad));
  for (const sel of CRITICAL_ENTRIES) record(`${label}/empty: entry ${sel}`, (await page.locator(sel).count()) > 0);

  // --- settings panel
  await page.click('[data-testid="right-toggle"]');
  await page.waitForTimeout(400);
  text = await visibleText(page);
  for (const bad of FORBIDDEN) record(`${label}/settings: no "${bad.slice(0, 18)}"`, !text.includes(bad));
  record(`${label}/settings: fields present`, (await page.locator('[data-testid="gateway-base"]').count()) === 1 && (await page.locator('[data-testid="api-key"]').count()) === 1);
  record(`${label}/settings: model switch present`, (await page.locator('[data-testid="config-model-picker"]').count()) === 1);

  // --- dev mode panels
  await page.click('[data-testid="dev-mode-toggle"]');
  await page.waitForTimeout(600);
  text = await visibleText(page);
  for (const bad of FORBIDDEN) record(`${label}/dev: no "${bad.slice(0, 18)}"`, !text.includes(bad));
  for (const sel of DEV_PANELS) record(`${label}/dev: panel ${sel}`, (await page.locator(sel).count()) > 0);
  await page.screenshot({ path: `${OUT}/${label}-check-dev.png` });
  await page.click('[data-testid="dev-mode-toggle"]');
  await page.waitForTimeout(300);

  // --- global search (empty + no-result states)
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  await page.click('[data-testid="global-search-open"]');
  await page.waitForTimeout(400);
  text = await visibleText(page);
  for (const bad of FORBIDDEN) record(`${label}/search: no "${bad.slice(0, 18)}"`, !text.includes(bad));
  await page.fill('[data-testid="global-search-input"]', "zzz-no-hit");
  await page.waitForTimeout(700);
  text = await visibleText(page);
  record(`${label}/search: short empty label`, text.includes("无匹配") && text.includes("zzz-no-hit"));
  for (const bad of FORBIDDEN) record(`${label}/search-empty: no "${bad.slice(0, 18)}"`, !text.includes(bad));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  // --- conversation
  await boot(page, true);
  text = await visibleText(page);
  for (const bad of FORBIDDEN) record(`${label}/session: no "${bad.slice(0, 18)}"`, !text.includes(bad));
  record(`${label}/session: transcript rendered`, text.includes("已精简 README"));
  await ctx.close();
}

await browser.close();

const failed = results.filter((r) => !r.ok);
fs.writeFileSync(`${OUT}/check.json`, JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2));
console.log(JSON.stringify({ total: results.length, failed: failed.length, failures: failed.slice(0, 12) }, null, 2));
process.exit(failed.length ? 1 : 0);
