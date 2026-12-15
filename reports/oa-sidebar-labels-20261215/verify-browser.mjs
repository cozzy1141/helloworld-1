/**
 * Real-Chromium verification for OA-SIDEBAR-LABELS-20261215.
 *
 * Run against a local static copy of public/ whose index.html points at the
 * freshly built wave3-app bundle:
 *
 *   PLAYWRIGHT=/tmp/.npm/_npx/.../node_modules/playwright-core/index.mjs \
 *   URL=http://127.0.0.1:8941/ SHOTS=/tmp/lane-oa-sidebar-labels/shots \
 *   node reports/oa-sidebar-labels-20261215/verify-browser.mjs
 */
import { writeFileSync, mkdirSync } from "node:fs";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "playwright-core");
const URL = process.env.URL ?? "http://127.0.0.1:8941/";
const SHOTS = process.env.SHOTS ?? "/tmp/lane-oa-sidebar-labels/shots";
const EVIDENCE = process.env.EVIDENCE ?? "reports/oa-sidebar-labels-20261215/evidence";

mkdirSync(SHOTS, { recursive: true });
mkdirSync(EVIDENCE, { recursive: true });
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${JSON.stringify(detail)}`);
};

const browser = await chromium.launch();
const pageErrors = [];

async function openPage(width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.goto(URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="new-task"]', { timeout: 30000 });
  await page.evaluate(() => {
    localStorage.removeItem("oa-wave3-settings-v1");
    localStorage.removeItem("oa-dev-mode-v1");
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="new-task"]', { timeout: 30000 });
  return page;
}

async function sidebarProbe(page) {
  return page.evaluate(() => {
    const sidebar = document.querySelector("aside.oa-sidebar");
    const group = document.querySelector(".oa-group-label");
    const badge = document.querySelector(".oa-user-local");
    const userRow = document.querySelector('[data-testid="user-row"]');
    const collapse = document.querySelector('[data-testid="sidebar-collapse"]');
    const app = document.querySelector(".oa-app");
    const labels = [...document.querySelectorAll("aside.oa-sidebar .oa-group-label, aside.oa-sidebar .oa-user-row, aside.oa-sidebar .oa-brand-row button")].map((node) => ({
      cls: node.className,
      text: (node.textContent ?? "").replace(/\s+/g, " ").trim(),
      ariaLabel: node.getAttribute("aria-label"),
      title: node.getAttribute("title"),
      testid: node.getAttribute("data-testid"),
    }));
    return {
      sidebarVisible: sidebar ? getComputedStyle(sidebar).display !== "none" : false,
      groupText: (group?.textContent ?? "").trim(),
      hasGroupHtml: sidebar?.innerHTML.includes("本机会话") ?? false,
      badgeExists: Boolean(badge),
      userRowText: (userRow?.textContent ?? "").replace(/\s+/g, " ").trim(),
      collapse: collapse
        ? {
            ariaLabel: collapse.getAttribute("aria-label"),
            title: collapse.getAttribute("title"),
            display: getComputedStyle(collapse).display,
            testid: collapse.getAttribute("data-testid"),
          }
        : null,
      collapsed: app?.getAttribute("data-sidebar-collapsed"),
      bodyOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
      labels,
    };
  });
}

for (const [tag, width, height] of [["desktop-1440", 1440, 900], ["narrow-540", 540, 812]]) {
  const page = await openPage(width, height);
  let info = await sidebarProbe(page);
  await page.screenshot({ path: `${EVIDENCE}/${tag}-default.png` });
  writeFileSync(`${EVIDENCE}/${tag}-default.txt`, `${await page.evaluate(() => document.body.innerText)}\n`);

  record(`[${tag}] group label is short「最近」`, info.groupText === "最近", info.groupText);
  record(`[${tag}] no「本机会话」word in sidebar`, info.hasGroupHtml === false, { hasGroupHtml: info.hasGroupHtml });
  record(`[${tag}] no「本机」badge or .oa-user-local node`, info.badgeExists === false && !info.userRowText.includes("本机"), {
    badgeExists: info.badgeExists,
    userRowText: info.userRowText,
  });
  record(`[${tag}] collapse button default name+title = 收起侧边栏`, info.collapse?.ariaLabel === "收起侧边栏" && info.collapse?.title === "收起侧边栏", info.collapse);
  record(`[${tag}] default layout has no horizontal overflow`, info.bodyOverflowX === false, info.viewport);

  if (tag.startsWith("desktop")) {
    await page.locator('[data-testid="sidebar-collapse"]').click();
    await page.waitForTimeout(150);
    info = await sidebarProbe(page);
    await page.screenshot({ path: `${EVIDENCE}/${tag}-collapsed.png` });
    record(`[${tag}] collapsed state flips aria-label+title to 展开侧边栏`, info.collapsed === "true" && info.collapse?.ariaLabel === "展开侧边栏" && info.collapse?.title === "展开侧边栏", {
      collapsed: info.collapsed,
      collapse: info.collapse,
    });
    record(`[${tag}] collapsed layout has no horizontal overflow`, info.bodyOverflowX === false, info.viewport);

    await page.locator('[data-testid="sidebar-collapse"]').click();
    await page.waitForTimeout(150);
    info = await sidebarProbe(page);
    record(`[${tag}] re-expanded state returns aria-label+title to 收起侧边栏`, info.collapsed === "false" && info.collapse?.ariaLabel === "收起侧边栏" && info.collapse?.title === "收起侧边栏", {
      collapsed: info.collapsed,
      collapse: info.collapse,
    });
  } else {
    // Mobile: the sidebar lives in a drawer; open it and check the same copy,
    // then confirm the drawer close control is still labelled.
    await page.locator('[data-testid="mobile-hamburger"]').click();
    await page.waitForTimeout(200);
    const drawer = await page.evaluate(() => {
      const app = document.querySelector(".oa-app");
      const close = document.querySelector('[data-testid="sidebar-close"]');
      const sidebar = document.querySelector("aside.oa-sidebar");
      return {
        drawerOpen: app?.getAttribute("data-drawer-open"),
        sidebarVisible: sidebar ? getComputedStyle(sidebar).display !== "none" : false,
        closeAria: close?.getAttribute("aria-label"),
        bodyText: (sidebar?.textContent ?? "").replace(/\s+/g, " ").trim(),
        bodyOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    });
    await page.screenshot({ path: `${EVIDENCE}/${tag}-drawer.png` });
    record(`[${tag}] drawer opens with no internal labels`, drawer.drawerOpen === "true" && drawer.sidebarVisible && !drawer.bodyText.includes("本机会话") && !drawer.bodyText.includes("本机"), drawer);
    record(`[${tag}] drawer layout has no horizontal overflow`, drawer.bodyOverflowX === false, drawer);
  }

  await page.close();
}

record("no page errors", pageErrors.length === 0, pageErrors);
await browser.close();

const payload = {
  url: URL,
  generatedAt: new Date().toISOString(),
  total: results.length,
  passed: results.filter((item) => item.ok).length,
  failed: results.filter((item) => !item.ok).length,
  results,
};
writeFileSync(`${EVIDENCE}/browser-verify.json`, JSON.stringify(payload, null, 2) + "\n");
console.log(`SUMMARY ${payload.passed}/${payload.total} pass, ${payload.failed} fail`);
process.exit(payload.failed === 0 ? 0 : 1);
