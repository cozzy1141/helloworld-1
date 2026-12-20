import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const URL = process.env.OA_URL ?? "http://127.0.0.1:8942/";
const OUT = "/tmp/lane-oanarrow/evidence";
fs.mkdirSync(OUT, { recursive: true });

const VW = 390, VH = 844;
const results = { viewport: { width: VW, height: VH }, url: URL, states: {}, errors: [] };

const round = (n) => Math.round(n * 10) / 10;

function overlap(a, b) {
  if (!a || !b) return null;
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 0.5 && h > 0.5 ? { w: round(w), h: round(h) } : null;
}

function inside(r, outer, tol = 0.5) {
  if (!r || !outer) return null;
  return r.left >= outer.left - tol && r.right <= outer.right + tol && r.top >= outer.top - tol && r.bottom <= outer.bottom + tol;
}

async function visible(page, sel) {
  const loc = page.locator(sel).first();
  return (await loc.count()) > 0 && (await loc.isVisible());
}

async function rect(page, sel) {
  return page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: +r.left.toFixed(1), top: +r.top.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) };
  }, sel);
}

async function layoutMetrics(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const de = document.documentElement, body = document.body;
    const sidebar = document.querySelector(".oa-sidebar");
    const drawerOpen = document.querySelector(".oa-app")?.getAttribute("data-drawer-open") === "true";
    const visible = (el) => {
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const describe = (el) => {
      const r = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        testid: el.getAttribute("data-testid") || undefined,
        cls: (typeof el.className === "string" ? el.className : "").slice(0, 80) || undefined,
        text: (el.innerText || "").trim().slice(0, 40) || undefined,
        left: +r.left.toFixed(1), top: +r.top.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1),
      };
    };
    const els = [...document.querySelectorAll("body *")].filter(visible).filter((el) => {
      if (!drawerOpen && sidebar && sidebar.contains(el)) return false; // closed off-canvas drawer is intentionally offscreen
      if (el.closest("#boot")) return false;
      return true;
    });
    const overflow = els.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.right > vw + 0.5 || r.left < -0.5;
    }).map(describe).slice(0, 30);
    const textClipped = els.filter((el) => {
      const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
      if (!hasText) return false;
      const s = getComputedStyle(el);
      const clippedX = el.scrollWidth > el.clientWidth + 1 && s.overflowX !== "visible";
      const clippedY = el.scrollHeight > el.clientHeight + 1 && s.overflowY !== "visible";
      return clippedX || clippedY;
    }).map((el) => ({ ...describe(el), scrollW: el.scrollWidth, clientW: el.clientWidth, scrollH: el.scrollHeight, clientH: el.clientHeight })).slice(0, 25);
    return {
      innerWidth: vw, innerHeight: vh,
      deClientWidth: de.clientWidth, deScrollWidth: de.scrollWidth,
      bodyClientWidth: body.clientWidth, bodyScrollWidth: body.scrollWidth,
      horizontalOverflow: overflow,
      textClipped,
    };
  });
}

async function snap(page, name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
}

async function record(name, page, extra = {}) {
  const layout = await layoutMetrics(page);
  results.states[name] = { ...extra, layout };
  await snap(page, name);
  return results.states[name];
}

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: VW, height: VH },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 1,
  locale: "zh-CN",
});
const page = await context.newPage();
const pageErrors = [];
page.on("console", (m) => { if (m.type() === "error") pageErrors.push(`console: ${m.text()}`); });
page.on("pageerror", (e) => pageErrors.push(`pageerror: ${e.message}`));

const now = Date.now();
const seed = [
  { id: "sess-aaaa1111", opencodeSessionId: "sess-aaaa1111", title: "未命名会话", updatedAt: now - 5_000, jsonl: "" },
  { id: "sess-bbbb2222", opencodeSessionId: "sess-bbbb2222", title: "未命名会话", updatedAt: now - 20_000, jsonl: "" },
  { id: "sess-cccc3333", opencodeSessionId: "sess-cccc3333", title: "未命名会话", updatedAt: now - 40_000, jsonl: "" },
  { id: "sess-dddd4444", opencodeSessionId: "sess-dddd4444", title: "这是一个用于检查窄屏两行截断与省略行为的很长很长很长的会话标题", updatedAt: now - 3_600_000, jsonl: "" },
  { id: "sess-eeee5555", opencodeSessionId: "sess-eeee5555", title: "普通会话", updatedAt: now - 7_200_000, jsonl: "" },
];
await page.addInitScript(({ seed }) => {
  try {
    if (localStorage.getItem("__narrow_seeded") === "1") return;
    localStorage.setItem("oa.wave3.sessions.v1", JSON.stringify(seed));
    localStorage.setItem("oa.wave3.active.v1", seed[0].id);
    localStorage.setItem("__narrow_seeded", "1");
  } catch {}
}, { seed });

try {
  await page.goto(URL, { waitUntil: "networkidle", timeout: 60_000 });
  await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 45_000 });
  await page.waitForTimeout(1200);

  /* ---------- S1: chat page, empty state ---------- */
  {
    const headerActions = await rect(page, ".oa-chat-actions");
    const composer = await rect(page, ".oa-composer-dock");
    const empty = await rect(page, '[data-testid="empty-state"]');
    const reason = await rect(page, '[data-testid="send-disabled-reason"]');
    const modelBtn = await rect(page, '[data-testid="model-selector"]');
    const headerBtns = await page.$$eval(".oa-chat-actions button", (bs) => bs.filter((b) => b.offsetParent !== null).map((b) => {
      const r = b.getBoundingClientRect();
      return { label: b.getAttribute("aria-label"), w: +r.width.toFixed(1), h: +r.height.toFixed(1), left: +r.left.toFixed(1), right: +r.right.toFixed(1) };
    }));
    await record("01-chat-empty-390", page, {
      headerActions, composer, emptyState: empty, sendReason: reason, modelButton: modelBtn, headerButtons: headerBtns,
      checks: {
        headerActionsInsideViewport: inside(headerActions, { left: 0, top: 0, right: VW, bottom: VH }),
        composerInsideViewport: inside(composer, { left: 0, top: 0, right: VW, bottom: VH }),
        emptyStateOverlapsComposer: overlap(empty, composer),
        sendReasonOverlapsModel: overlap(reason, modelBtn),
      },
    });
  }

  /* ---------- S2: sidebar drawer ---------- */
  await page.click('[data-testid="mobile-hamburger"]');
  await page.waitForTimeout(400);
  {
    const sidebar = await rect(page, ".oa-sidebar");
    const close = await rect(page, '[data-testid="sidebar-close"]');
    const newTask = await rect(page, '[data-testid="new-task"]');
    const userRow = await rect(page, '[data-testid="user-row"]');
    const rows = await page.$$eval(".oa-recent-row", (rs) => rs.map((r) => {
      const item = r.querySelector(".oa-recent-item");
      const title = r.querySelector(".oa-recent-title");
      const date = r.querySelector(".oa-recent-date");
      const more = r.querySelector(".oa-recent-more");
      const rr = r.getBoundingClientRect();
      const tr = title?.getBoundingClientRect();
      const dr = date?.getBoundingClientRect();
      const mr = more?.getBoundingClientRect();
      return {
        sessionId: item?.getAttribute("data-session-id"),
        title: title?.textContent, date: date?.textContent,
        itemTitleAttr: item?.getAttribute("title"),
        moreAria: more?.getAttribute("aria-label"),
        accessibleName: item ? `${item.textContent}`.trim() : null,
        row: { left: +rr.left.toFixed(1), right: +rr.right.toFixed(1), top: +rr.top.toFixed(1), bottom: +rr.bottom.toFixed(1) },
        titleBox: tr && { left: +tr.left.toFixed(1), right: +tr.right.toFixed(1), top: +tr.top.toFixed(1), bottom: +tr.bottom.toFixed(1), h: +tr.height.toFixed(1), scrollW: title.scrollWidth, clientW: title.clientWidth },
        dateBox: dr && { left: +dr.left.toFixed(1), right: +dr.right.toFixed(1), top: +dr.top.toFixed(1), bottom: +dr.bottom.toFixed(1) },
        moreBox: mr && { left: +mr.left.toFixed(1), right: +mr.right.toFixed(1), top: +mr.top.toFixed(1), bottom: +mr.bottom.toFixed(1), w: +mr.width.toFixed(1), h: +mr.height.toFixed(1) },
      };
    }));
    const groups = {};
    for (const r of rows) { const k = `${r.title}|${r.date}`; groups[k] = (groups[k] ?? 0) + 1; }
    const duplicateGroups = Object.entries(groups).filter(([, n]) => n > 1).map(([k, n]) => ({ key: k, count: n }));
    const identicalAria = Object.entries(rows.reduce((acc, r) => { acc[r.moreAria] = (acc[r.moreAria] ?? 0) + 1; return acc; }, {})).filter(([, n]) => n > 1);
    const panel = await page.evaluate(() => {
      const p = document.querySelector(".oa-tab-panel");
      if (!p) return null;
      const r = p.getBoundingClientRect();
      return { clientH: p.clientHeight, scrollH: p.scrollHeight, top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1), left: +r.left.toFixed(1), right: +r.right.toFixed(1) };
    });
    await record("02-drawer-390", page, {
      sidebar, closeButton: close, newTask, userRow, rows, panel,
      duplicateVisibleRows: duplicateGroups, duplicateAriaLabels: identicalAria,
      checks: {
        sidebarWidth320: sidebar && Math.abs(sidebar.w - 320) < 1,
        sidebarInsideViewport: inside(sidebar, { left: 0, top: 0, right: VW, bottom: VH }),
        closeButtonInsideSidebar: inside(close, sidebar),
        newTaskInsideSidebar: inside(newTask, sidebar),
        userRowInsideSidebar: inside(userRow, sidebar),
        rowsInsideSidebar: rows.every((r) => r.row.left >= sidebar.left - 0.5 && r.row.right <= sidebar.right + 0.5),
        everyRowTitleDateMoreDisjoint: rows.every((r) => !overlap(r.titleBox, r.dateBox) && !overlap(r.dateBox, r.moreBox)),
        unnamedSessionsVisuallyDistinct: duplicateGroups.length === 0,
      },
    });
  }

  /* ---------- S2b: sidebar brand overflow menu ---------- */
  {
    await page.click('[data-testid="sidebar-overflow"]');
    await page.waitForTimeout(250);
    const menu = await rect(page, '[data-testid="sidebar-overflow-menu"]');
    const sidebar = await rect(page, ".oa-sidebar");
    const importBtn = await rect(page, '[data-testid="session-import"]');
    await record("02b-sidebar-menu-390", page, {
      menu, sidebar, importButton: importBtn,
      checks: {
        menuInsideSidebar: inside(menu, sidebar),
        menuInsideViewport: inside(menu, { left: 0, top: 0, right: VW, bottom: VH }),
        importVisible: Boolean(importBtn),
      },
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
  }

  /* ---------- S3: row overflow menu on last row ---------- */
  {
    if (await page.getAttribute(".oa-app", "data-drawer-open") !== "true") {
      await page.click('[data-testid="mobile-hamburger"]');
      await page.waitForTimeout(300);
    }
    const moreCount = await page.locator('[data-testid^="recent-more-"]').count();
    const last = `[data-testid="recent-more-${moreCount - 1}"]`;
    await page.click(last);
    await page.waitForTimeout(250);
    const menuSel = `[data-testid="recent-menu-${moreCount - 1}"]`;
    const menu = await rect(page, menuSel);
    const panel = await page.evaluate(() => {
      const p = document.querySelector(".oa-tab-panel");
      const r = p.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    });
    const dataDir = await page.getAttribute(menuSel, "data-dir");
    const menuZ = await page.$eval(menuSel, (el) => getComputedStyle(el).zIndex);
    await snap(page, "03-row-menu-390");
    // confirm-delete state is taller than the default one-item menu
    await page.click(`[data-testid="recent-delete-${moreCount - 1}"]`);
    await page.waitForTimeout(150);
    const menu2 = await rect(page, menuSel);
    await snap(page, "03b-row-menu-confirm-390");
    results.states["03-row-menu-390"] = {
      layout: await layoutMetrics(page),
      rowIndex: moreCount - 1, dataDir, menuZ, menu, menuConfirm: menu2, panel,
      checks: {
        menuInsideScroller: inside(menu, panel),
        menuInsideViewport: inside(menu, { left: 0, top: 0, right: VW, bottom: VH }),
        confirmMenuInsideScroller: inside(menu2, panel),
        confirmMenuInsideViewport: inside(menu2, { left: 0, top: 0, right: VW, bottom: VH }),
      },
    };
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
  }

  /* ---------- S4: close drawer (Escape may already have), model picker ---------- */
  if (await page.getAttribute(".oa-app", "data-drawer-open") === "true") {
    await page.click('[data-testid="sidebar-close"]');
    await page.waitForTimeout(300);
  }
  {
    await page.click('[data-testid="model-selector"]');
    await page.waitForTimeout(300);
    const menu = await rect(page, '[data-testid="model-menu"]');
    const layer = await rect(page, '[data-testid="model-menu-layer"]');
    const list = await page.evaluate(() => {
      const l = document.querySelector('[data-testid="model-list"]');
      if (!l) return null;
      const r = l.getBoundingClientRect();
      return { clientH: l.clientHeight, scrollH: l.scrollHeight, top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1) };
    });
    const btn = await rect(page, '[data-testid="model-selector"]');
    const composer = await rect(page, ".oa-composer-dock");
    const textarea = await rect(page, "#composer-input");
    const sendBtn = await page.evaluate(() => {
      const b = [...document.querySelectorAll('[data-testid="composer"] button')].find((x) => x.textContent.trim() === "发送");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { left: +r.left.toFixed(1), top: +r.top.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), disabled: b.disabled };
    });
    const rows = await page.$$eval('[data-testid="model-list"] button', (bs) => bs.length);
    await record("04-model-menu-390", page, {
      menu, layer, list, modelButton: btn, composer, textarea, sendButton: sendBtn, modelRowCount: rows,
      menuOverlapsTextarea: overlap(menu, textarea), menuOverlapsSend: overlap(menu, sendBtn),
      checks: {
        menuInsideViewport: inside(menu, { left: 0, top: 0, right: VW, bottom: VH }),
        menuAboveComposerTop: menu && composer ? menu.bottom <= composer.top + 0.5 : null,
        listScrollable: list ? list.scrollH > list.clientH : null,
      },
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
  }

  /* ---------- S5: settings bottom sheet ---------- */
  {
    await page.click('[data-testid="right-toggle"]');
    await page.waitForTimeout(400);
    const sheet = await rect(page, ".oa-right");
    const header = await rect(page, ".oa-right-header");
    const close = await rect(page, '[data-testid="right-close"]');
    const scrim = await rect(page, '[data-testid="right-scrim"]');
    const fullscreenVisible = await visible(page, '[data-testid="right-fullscreen"]');
    const inputs = await page.$$eval(".oa-right input, .oa-right button, .oa-right select", (els) => els.filter((e) => e.offsetParent !== null).map((e) => {
      const r = e.getBoundingClientRect();
      return { tag: e.tagName.toLowerCase(), testid: e.getAttribute("data-testid"), w: +r.width.toFixed(1), left: +r.left.toFixed(1), right: +r.right.toFixed(1), h: +r.height.toFixed(1) };
    }));
    const scroll = await page.evaluate(() => {
      const s = document.querySelector(".oa-right-scroll");
      if (!s) return null;
      return { clientH: s.clientHeight, scrollH: s.scrollHeight };
    });
    const z = await page.evaluate(() => ({
      sheet: getComputedStyle(document.querySelector(".oa-right")).zIndex,
      scrim: getComputedStyle(document.querySelector(".oa-right-scrim")).zIndex,
    }));
    await record("05-settings-sheet-390", page, {
      sheet, header, closeButton: close, scrim, fullscreenVisible, zIndex: z, scroll, controls: inputs,
      checks: {
        sheetWidth390: sheet && Math.abs(sheet.w - VW) < 1,
        sheetInsideViewport: inside(sheet, { left: 0, top: 0, right: VW, bottom: VH }),
        headerInsideSheet: inside(header, sheet),
        closeInsideSheet: inside(close, sheet),
        fullscreenHiddenAtNarrow: fullscreenVisible === false,
        controlsInsideSheet: inputs.every((c) => c.left >= sheet.left - 0.5 && c.right <= sheet.right + 0.5),
        panelScrollable: scroll ? scroll.scrollH > scroll.clientH : null,
        sheetAboveScrim: Number(z.sheet) > Number(z.scrim),
      },
    });
    await page.click('[data-testid="right-close"]');
    await page.waitForTimeout(300);
  }

  /* ---------- S6: global search ---------- */
  {
    await page.click('[data-testid="global-search-open"]');
    await page.waitForTimeout(300);
    const layer = await rect(page, ".oa-gsearch-layer");
    await page.fill(".oa-gsearch-input", "未命名");
    await page.waitForTimeout(300);
    const panel = await rect(page, ".oa-gsearch-panel");
    const input = await rect(page, ".oa-gsearch-input");
    const close = await rect(page, ".oa-gsearch-close");
    const resultRows = await page.$$eval(".oa-gsearch-results *", (els) => els.filter((e) => e.matches("button, [role=option], li")).map((e) => ({
      tag: e.tagName.toLowerCase(), text: (e.innerText || "").trim().slice(0, 60),
      top: +e.getBoundingClientRect().top.toFixed(1), bottom: +e.getBoundingClientRect().bottom.toFixed(1),
      left: +e.getBoundingClientRect().left.toFixed(1), right: +e.getBoundingClientRect().right.toFixed(1),
    })).slice(0, 15));
    const resultsBox = await page.evaluate(() => {
      const r = document.querySelector(".oa-gsearch-results");
      if (!r) return null;
      const b = r.getBoundingClientRect();
      return { clientH: r.clientHeight, scrollH: r.scrollHeight, top: +b.top.toFixed(1), bottom: +b.bottom.toFixed(1), left: +b.left.toFixed(1), right: +b.right.toFixed(1) };
    });
    await record("06-global-search-390", page, {
      panel, layer, input, closeButton: close, resultRows, resultsBox,
      checks: {
        panelInsideViewport: inside(panel, { left: 0, top: 0, right: VW, bottom: VH }),
        inputInsidePanel: inside(input, panel),
        closeInsidePanel: inside(close, panel),
        resultsInsidePanel: inside(resultsBox, panel),
        resultRowsInsidePanel: resultRows.every((r) => r.left >= panel.left - 0.5 && r.right <= panel.right + 0.5),
      },
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
  }

  /* ---------- S7: new task + toast ---------- */
  {
    await page.click('[data-testid="mobile-hamburger"]');
    await page.waitForTimeout(300);
    const before = await page.locator(".oa-recent-row").count();
    await page.click('[data-testid="new-task"]');
    await page.waitForTimeout(500);
    const drawerOpen = await page.getAttribute(".oa-app", "data-drawer-open");
    const toast = await page.evaluate(() => {
      const t = [...document.querySelectorAll("body *")].find((e) => /已新建任务/.test(e.textContent || "") && e.children.length === 0);
      if (!t) return null;
      const host = t.closest(".oa-toast") ?? t;
      const hr = host.getBoundingClientRect();
      return { text: t.textContent, hostClass: host.className, left: +hr.left.toFixed(1), top: +hr.top.toFixed(1), right: +hr.right.toFixed(1), bottom: +hr.bottom.toFixed(1), w: +hr.width.toFixed(1), h: +hr.height.toFixed(1), z: getComputedStyle(host).zIndex, pointerEvents: getComputedStyle(host).pointerEvents };
    });
    const toastModel = toast ? overlap(toast, await rect(page, '[data-testid="model-selector"]')) : null;
    const header = await rect(page, ".oa-chat-header");
    const toastOverlapsHeader = toast ? overlap(toast, header) : null;
    await page.click('[data-testid="mobile-hamburger"]');
    await page.waitForTimeout(300);
    const after = await page.locator(".oa-recent-row").count();
    await record("07-new-task-390", page, {
      rowsBefore: before, rowsAfter: after, drawerOpenAfterClick: drawerOpen, toast, header, toastOverlapsHeader, toastModel,
      checks: {
        drawerClosedAfterNewTask: drawerOpen === "false",
        sessionRowAdded: after > before,
        toastInsideViewport: toast ? inside(toast, { left: 0, top: 0, right: VW, bottom: VH }) : null,
        toastOverlapHeader: toastOverlapsHeader,
        toastOverlapsModelSelector: toastModel,
      },
    });
    await page.click('[data-testid="sidebar-close"]');
    await page.waitForTimeout(300);
  }

  /* ---------- S8: long composer input (configure a dummy gateway so it is enabled) ---------- */
  {
    await page.evaluate(() => {
      localStorage.setItem("oa-wave3-settings-v1", JSON.stringify({
        provider: "deepseek", modelId: "deepseek-flash",
        baseUrl: "http://127.0.0.1:8942/v1", thinkingLevel: "off",
        apiKey: "test-key-not-a-secret",
      }));
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 45_000 });
    await page.waitForTimeout(1000);
    const composerReady = await page.evaluate(() => !document.querySelector("#composer-input")?.disabled);
    const long = "请检查这个很长的输入在三百九十像素宽度下是否会把发送按钮或模型选择器挤出视口。".repeat(8);
    await page.fill("#composer-input", long);
    await page.waitForTimeout(400);
    const input = await rect(page, "#composer-input");
    const composer = await rect(page, ".oa-composer-dock");
    const send = await rect(page, '[data-testid="composer-send"], .oa-composer-send, button[type="submit"]');
    const model = await rect(page, '[data-testid="model-selector"]');
    const tools = await rect(page, ".oa-composer-tools");
    await record("08-composer-long-input-390", page, {
      composerReady, input, composer, send, model, tools,
      checks: {
        composerInsideViewport: inside(composer, { left: 0, top: 0, right: VW, bottom: VH }),
        toolsInsideComposer: inside(tools, composer),
        inputNoHorizontalOverflow: input ? input.right <= VW + 0.5 : null,
      },
    });
    await page.fill("#composer-input", "");
  }
  /* ---------- S9: full 30-session drawer ---------- */
  {
    const many = Array.from({ length: 30 }, (_, i) => ({
      id: `sess-full-${String(i).padStart(4, "0")}`,
      opencodeSessionId: `sess-full-${String(i).padStart(4, "0")}`,
      title: i % 7 === 0 ? "未命名会话" : `会话 ${i + 1}`,
      updatedAt: now - i * 60_000,
      jsonl: "",
    }));
    await page.evaluate((records) => {
      localStorage.setItem("oa.wave3.sessions.v1", JSON.stringify(records));
      localStorage.setItem("oa.wave3.active.v1", records[0].id);
      localStorage.setItem("__narrow_seeded", "1");
    }, many);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 45_000 });
    await page.waitForTimeout(800);
    await page.click('[data-testid="mobile-hamburger"]');
    await page.waitForTimeout(400);
    const panel = await page.evaluate(() => {
      const p = document.querySelector(".oa-tab-panel");
      const r = p.getBoundingClientRect();
      return { clientH: p.clientHeight, scrollH: p.scrollHeight, top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1), left: +r.left.toFixed(1), right: +r.right.toFixed(1) };
    });
    const rowCount = await page.locator(".oa-recent-row").count();
    const userRow = await rect(page, '[data-testid="user-row"]');
    const sidebar = await rect(page, ".oa-sidebar");
    await page.evaluate(() => { const p = document.querySelector(".oa-tab-panel"); p.scrollTop = p.scrollHeight; });
    await page.waitForTimeout(200);
    const lastIndex = rowCount - 1;
    await page.click(`[data-testid="recent-more-${lastIndex}"]`);
    await page.waitForTimeout(250);
    const menu = await rect(page, `[data-testid="recent-menu-${lastIndex}"]`);
    const dataDir = await page.getAttribute(`[data-testid="recent-menu-${lastIndex}"]`, "data-dir");
    await record("09-drawer-full-390", page, {
      panel, rowCount, userRow, sidebar, lastRowMenu: menu, lastRowMenuDir: dataDir,
      checks: {
        listScrolls: panel.scrollH > panel.clientH,
        userRowStillInsideSidebar: inside(userRow, sidebar),
        userRowInsideViewport: inside(userRow, { left: 0, top: 0, right: VW, bottom: VH }),
        lastRowMenuInsideScroller: inside(menu, panel),
        lastRowMenuInsideViewport: inside(menu, { left: 0, top: 0, right: VW, bottom: VH }),
      },
    });
  }
} catch (error) {
  results.errors.push(`fatal: ${error.stack || error.message}`);
  try { await snap(page, "99-fatal"); } catch {}
} finally {
  results.pageErrors = pageErrors;
  fs.writeFileSync(path.join(OUT, "dom-measurements.json"), JSON.stringify(results, null, 2));
  await browser.close();
  console.log(JSON.stringify({ states: Object.keys(results.states), errors: results.errors, pageErrors }, null, 2));
}
