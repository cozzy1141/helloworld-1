/**
 * OA-HIDE-DEBUG 真机浏览器验证：桌面 1440x900 + 窄屏 540x900。
 * 断言 = 默认界面没有内部/调试信息；开发者模式开关能全部找回；状态持久化。
 * 截图落在 /tmp/lane-oa-hide-debug/shots/。
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const BASE = process.env.OA_BASE ?? "http://127.0.0.1:8123/";
const SHOTS = "/tmp/lane-oa-hide-debug/shots";
mkdirSync(SHOTS, { recursive: true });

const results = [];
function check(scope, name, ok, detail = "") {
  results.push({ scope, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${scope}] ${name}${detail ? ` — ${detail}` : ""}`);
}

const PROBES = {
  sessionId: '[data-testid="active-session-id"]',
  sessionTree: '[data-testid="session-tree"]',
  treeNode: '[data-testid="tree-node"]',
  sidebarAdvanced: '[data-testid="sidebar-advanced"]',
  advancedPanel: '[data-testid="advanced-panel"]',
  settingsDetails: '[data-testid="settings-details"]',
  providerStatus: '[data-testid="provider-status"]',
  sessionImport: '[data-testid="session-import"]',
  recentExport: '[data-testid="recent-export-0"]',
  devSection: '[data-testid="dev-mode-section"]',
  devToggle: '[data-testid="dev-mode-toggle"]',
  devState: '[data-testid="dev-mode-state"]',
  terminal: '[data-testid="terminal"]',
  generationPanel: '[data-testid="generation-panel"]',
};

const count = (page, sel) => page.locator(sel).count();

async function snapshot(page) {
  const out = {};
  for (const [key, sel] of Object.entries(PROBES)) out[key] = await count(page, sel);
  out.devModeAttr = await page.locator('[data-testid="wave3-app"]').getAttribute("data-dev-mode");
  out.bodyHasSessionIdText = /会话\s+[0-9a-zA-Z_-]{4,}/.test(await page.locator('[data-testid="wave3-app"]').innerText());
  out.headerText = (await page.locator(".oa-chat-header").innerText()).replace(/\s+/g, " ").trim();
  return out;
}

const browser = await chromium.launch();

/* ------------------------------ 桌面 1440x900 ------------------------------ */
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });

  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 20000 });
  await page.waitForTimeout(1200);
  // 干净起点：确认没有历史遗留的 dev-mode 值
  const seeded = await page.evaluate(() => localStorage.getItem("oa-dev-mode-v1"));
  check("desktop", "干净起点无 oa-dev-mode-v1", seeded === null, `value=${JSON.stringify(seeded)}`);

  const d0 = await snapshot(page);
  await page.screenshot({ path: `${SHOTS}/desktop-1-default.png` });
  check("desktop", "默认无 session ID", d0.sessionId === 0 && !d0.bodyHasSessionIdText, JSON.stringify(d0.headerText));
  check("desktop", "默认无会话树/「更多」", d0.sessionTree === 0 && d0.sidebarAdvanced === 0);
  check("desktop", "默认无高级/调试面板", d0.advancedPanel === 0 && d0.generationPanel === 0);
  check("desktop", "默认无「详情」（注册表/预算）", d0.settingsDetails === 0 && d0.providerStatus === 0);
  check("desktop", "默认无 JSONL 导入/导出", d0.sessionImport === 0 && d0.recentExport === 0);
  check("desktop", "data-dev-mode=false", d0.devModeAttr === "false", d0.devModeAttr ?? "null");
  const devStateDefault = await page.locator(PROBES.devState).getAttribute("data-on");
  check("desktop", "设置里有开发者模式开关且默认关闭",
    d0.devSection === 1 && d0.devToggle === 1 && devStateDefault === "false", `data-on=${devStateDefault}`);
  const toggleCheckedDefault = await page.locator(PROBES.devToggle).isChecked();
  check("desktop", "开关 checkbox 默认未勾选", toggleCheckedDefault === false);

  // 打开开发者模式
  await page.locator(PROBES.devToggle).check();
  await page.waitForTimeout(400);
  const d1 = await snapshot(page);
  await page.screenshot({ path: `${SHOTS}/desktop-2-devmode-on.png` });
  check("desktop", "开启后 session ID 回来", d1.sessionId === 1 && d1.bodyHasSessionIdText, JSON.stringify(d1.headerText));
  check("desktop", "开启后「详情」回来", d1.settingsDetails === 1 && d1.providerStatus === 1);
  check("desktop", "开启后「高级 / 调试」回来", d1.advancedPanel === 1 && d1.generationPanel === 1);
  // 树节点需要一条真实 entry：新建任务会写入 session.created。
  await page.locator('[data-testid="new-task"]').click();
  await page.waitForTimeout(400);
  // 会话树在 <details> 里：展开「更多 · 开发者」
  const advanced = page.locator('[data-testid="advanced-panel"]');
  await advanced.evaluate((el) => { el.open = true; });
  const sidebarAdvanced = page.locator(PROBES.sidebarAdvanced);
  check("desktop", "开启后侧栏有「更多 · 开发者」", (await sidebarAdvanced.count()) === 1);
  await sidebarAdvanced.evaluate((el) => { el.open = true; });
  await page.waitForTimeout(300);
  const d1b = await snapshot(page);
  await page.screenshot({ path: `${SHOTS}/desktop-3-devmode-on-expanded.png` });
  check("desktop", "开启后会话树 + tree-node + JSONL 导入导出回来",
    d1b.sessionTree === 1 && d1b.treeNode > 0 && d1b.sessionImport === 1 && d1b.recentExport === 1,
    `tree-node=${d1b.treeNode} import=${d1b.sessionImport} export=${d1b.recentExport}`);
  check("desktop", "开关状态落盘 oa-dev-mode-v1=on",
    (await page.evaluate(() => localStorage.getItem("oa-dev-mode-v1"))) === "on");

  // 重新加载：状态持久化
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 20000 });
  await page.waitForTimeout(1000);
  const d2 = await snapshot(page);
  check("desktop", "重载后开发者模式仍开启（持久化）",
    d2.devModeAttr === "true" && d2.sessionId === 1 && await page.locator(PROBES.devToggle).isChecked());

  // 关掉：默认界面回来
  await page.locator(PROBES.devToggle).uncheck();
  await page.waitForTimeout(300);
  const d3 = await snapshot(page);
  await page.screenshot({ path: `${SHOTS}/desktop-4-devmode-off-again.png` });
  check("desktop", "关闭后回到干净界面，开关仍可见",
    d3.devModeAttr === "false" && d3.sessionId === 0 && d3.sessionTree === 0 && d3.advancedPanel === 0 && d3.devSection === 1);
  check("desktop", "关闭状态落盘 oa-dev-mode-v1=off",
    (await page.evaluate(() => localStorage.getItem("oa-dev-mode-v1"))) === "off");

  const realErrors = errors.filter((e) => !/501 \(Unsupported method \('POST'\)\)/.test(e));
  check("desktop", "无 pageerror/console error（过滤本地静态服务器不支持 POST 的日志上报 501）",
    realErrors.length === 0, realErrors.slice(0, 3).join(" | "));
  if (errors.length !== realErrors.length) console.log(`  note: ${errors.length - realErrors.length} 条本地 http.server 501 POST 噪声（/api/logs 上报），非页面错误`);
  await ctx.close();
}

/* ------------------------------ 窄屏 540x900 ------------------------------ */
{
  const ctx = await browser.newContext({ viewport: { width: 540, height: 900 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });

  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 20000 });
  await page.waitForTimeout(1200);

  const m0 = await snapshot(page);
  await page.screenshot({ path: `${SHOTS}/mobile-540-1-default.png` });
  check("mobile540", "默认无 session ID", m0.sessionId === 0 && !m0.bodyHasSessionIdText, JSON.stringify(m0.headerText));
  check("mobile540", "默认无会话树/高级调试/详情",
    m0.sessionTree === 0 && m0.sidebarAdvanced === 0 && m0.advancedPanel === 0 && m0.settingsDetails === 0);
  check("mobile540", "data-dev-mode=false", m0.devModeAttr === "false");
  // 窄屏右面板默认收起：header 的「打开右侧面板」按钮进入设置
  check("mobile540", "右面板默认收起（开关需从设置进入）", (await page.locator(PROBES.devSection).isVisible()) === false,
    `dom=${m0.devSection} visible=false`);
  await page.locator('[data-testid="right-toggle"]').click();
  await page.waitForTimeout(500);
  const m1 = await snapshot(page);
  await page.screenshot({ path: `${SHOTS}/mobile-540-2-settings-drawer.png` });
  check("mobile540", "打开设置后开发者模式开关可见", m1.devSection === 1 && m1.devToggle === 1, `state=${m1.devState}`);
  await page.locator(PROBES.devToggle).check();
  await page.waitForTimeout(400);
  const m2 = await snapshot(page);
  await page.screenshot({ path: `${SHOTS}/mobile-540-3-devmode-on.png` });
  check("mobile540", "开启后 session ID + 调试面板出现", m2.sessionId === 1 && m2.advancedPanel === 1 && m2.settingsDetails === 1,
    JSON.stringify(m2.headerText));
  await page.locator('[data-testid="right-close"]').click();
  await page.waitForTimeout(300);
  // 侧栏抽屉里应能展开「更多 · 开发者」→ 会话树
  await page.locator('[data-testid="mobile-hamburger"]').click();
  await page.waitForTimeout(400);
  const newTask = page.locator('[data-testid="new-task"]');
  if (await newTask.isVisible()) {
    await newTask.click();
    await page.waitForTimeout(400);
  }
  const sidebarAdvanced = page.locator(PROBES.sidebarAdvanced);
  const hasTree = await sidebarAdvanced.count();
  if (hasTree) await sidebarAdvanced.evaluate((el) => { el.open = true; });
  await page.waitForTimeout(300);
  const m3 = await snapshot(page);
  await page.screenshot({ path: `${SHOTS}/mobile-540-4-devmode-on-tree.png` });
  check("mobile540", "开启后侧栏抽屉里能找回会话树", hasTree === 1 && m3.sessionTree === 1 && m3.treeNode > 0,
    `tree-node=${m3.treeNode}`);
  check("mobile540", "开启状态落盘", (await page.evaluate(() => localStorage.getItem("oa-dev-mode-v1"))) === "on");
  const realMobileErrors = errors.filter((e) => !/501 \(Unsupported method \('POST'\)\)/.test(e));
  check("mobile540", "无 pageerror/console error（过滤本地静态服务器 501 POST 噪声）",
    realMobileErrors.length === 0, realMobileErrors.slice(0, 3).join(" | "));
  await ctx.close();
}

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n== ${results.length - failed.length}/${results.length} checks passed ==`);
if (failed.length) {
  console.log("FAILED:", JSON.stringify(failed, null, 1));
  process.exit(1);
}
