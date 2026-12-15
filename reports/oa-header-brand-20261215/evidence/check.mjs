import { chromium } from "playwright";
import fs from "node:fs";

const URL_ = process.env.URL_ || "http://127.0.0.1:8941/";
const OUT = process.env.OUT;
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const errors = [];
function check(name, pass, detail = "") {
  results.push({ name, pass: Boolean(pass), detail: String(detail) });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
}

const browser = await chromium.launch();
try {
  for (const [label, viewport] of [["desktop", { width: 1280, height: 900 }], ["narrow", { width: 540, height: 900 }]]) {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    await page.addInitScript(() => {
      try {
        localStorage.clear();
        localStorage.setItem("oa.right.open", "0");
      } catch {}
    });
    await page.goto(URL_, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".oa-app", { timeout: 20000 });
    await page.waitForTimeout(600);

    // Header has no duplicate brand and no text; actions stay inside viewport.
    const headerInfo = await page.evaluate(() => {
      const header = document.querySelector(".oa-chat-header");
      const actions = document.querySelector(".oa-chat-actions");
      if (!header || !actions) return { ok: false, reason: "missing header/actions" };
      const hr = header.getBoundingClientRect();
      const ar = actions.getBoundingClientRect();
      const allButtons = [...header.querySelectorAll("button")];
      const visible = allButtons.filter((b) => {
        const cs = getComputedStyle(b);
        const r = b.getBoundingClientRect();
        return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
      });
      const buttons = visible.map((b) => {
        const r = b.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        return {
          id: b.getAttribute("data-testid") || b.getAttribute("aria-label"),
          aria: b.getAttribute("aria-label"),
          left: Math.round(r.left * 10) / 10,
          right: Math.round(r.right * 10) / 10,
          w: Math.round(r.width * 10) / 10,
          h: Math.round(r.height * 10) / 10,
          hit: Boolean(hit && (hit === b || b.contains(hit))),
          inViewport: r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.top >= 0 && r.bottom <= window.innerHeight + 0.5,
          text: (b.textContent || "").trim(),
        };
      });
      return {
        ok: true,
        h1: Boolean(header.querySelector("h1")),
        titleClass: Boolean(header.querySelector(".oa-chat-title")),
        text: (header.textContent || "").trim(),
        headerLeft: Math.round(hr.left * 10) / 10,
        headerRight: Math.round(hr.right * 10) / 10,
        actionsLeft: Math.round(ar.left * 10) / 10,
        actionsRight: Math.round(ar.right * 10) / 10,
        actionsScrollW: actions.scrollWidth,
        actionsClientW: actions.clientWidth,
        innerWidth: window.innerWidth,
        buttons,
      };
    });
    check(`${label}: header exists without duplicate title`, headerInfo.ok && !headerInfo.h1 && !headerInfo.titleClass, JSON.stringify({ h1: headerInfo.h1, titleClass: headerInfo.titleClass }));
    check(`${label}: header text carries no brand/copy`, headerInfo.ok && headerInfo.text === "", `text=${JSON.stringify(headerInfo.text)}`);
    check(`${label}: header fits viewport without overflow`, headerInfo.ok && headerInfo.headerLeft >= 0 && headerInfo.headerRight <= headerInfo.innerWidth + 0.5 && headerInfo.actionsLeft >= 0 && headerInfo.actionsRight <= headerInfo.innerWidth + 0.5 && headerInfo.actionsScrollW <= headerInfo.actionsClientW, JSON.stringify({ actionsLeft: headerInfo.actionsLeft, actionsRight: headerInfo.actionsRight, innerWidth: headerInfo.innerWidth, scrollW: headerInfo.actionsScrollW, clientW: headerInfo.actionsClientW }));
    const buttonIds = headerInfo.buttons.map((b) => b.id);
    const expectIds = label === "narrow"
      ? ["theme-toggle", "global-search-open", "mobile-hamburger", "right-toggle"]
      : ["theme-toggle", "global-search-open", "right-toggle"];
    check(`${label}: expected header icon buttons visible`, expectIds.every((id) => buttonIds.includes(id)), `visible=${buttonIds.join(",")}`);
    check(`${label}: every visible header icon button is named, sized and clickable`, headerInfo.buttons.every((b) => b.aria && b.w >= 28 && b.h >= 28 && b.inViewport && b.hit), JSON.stringify(headerInfo.buttons));

    // Sidebar brand is the single brand; desktop visible, narrow visible in drawer.
    if (label === "narrow") {
      await page.click('[data-testid="mobile-hamburger"]');
      await page.waitForTimeout(350);
    }
    const brandInfo = await page.evaluate(() => {
      const row = document.querySelector('[data-testid="sidebar-brand"]');
      const name = row?.querySelector(".oa-brand-name");
      const logo = row?.querySelector(".oa-logo");
      if (!row || !name || !logo) return { ok: false };
      const nr = name.getBoundingClientRect();
      const lr = logo.getBoundingClientRect();
      const sr = document.querySelector(".oa-sidebar").getBoundingClientRect();
      return {
        ok: true,
        nameText: (name.textContent || "").trim(),
        nameW: nr.width,
        logoAria: logo.getAttribute("aria-label"),
        logoTitle: logo.getAttribute("title"),
        logoW: lr.width,
        logoH: lr.height,
        logoLeft: lr.left,
        logoRight: lr.right,
        sidebarLeft: sr.left,
        sidebarRight: sr.right,
        innerWidth: window.innerWidth,
      };
    });
    check(`${label}: sidebar brand is the one one-agent mark`, brandInfo.ok && brandInfo.nameText === "one-agent" && brandInfo.nameW > 0 && brandInfo.logoAria === "one-agent" && brandInfo.logoTitle === "one-agent", JSON.stringify(brandInfo));
    check(`${label}: sidebar brand stays in viewport`, brandInfo.ok && brandInfo.logoLeft >= 0 && brandInfo.logoRight <= (label === "narrow" ? brandInfo.innerWidth : 1280), JSON.stringify({ logoLeft: brandInfo.logoLeft, logoRight: brandInfo.logoRight }));
    if (label === "narrow") {
      await page.screenshot({ path: `${OUT}/narrow-drawer.png` });
      await page.click('[data-testid="sidebar-close"]');
      await page.waitForTimeout(300);
    }

    // Theme toggle is icon-only with aria-label/title and toggles state.
    const themeBefore = await page.evaluate(() => {
      const app = document.querySelector('[data-testid="wave3-app"]');
      const btn = document.querySelector('[data-testid="theme-toggle"]');
      const svg = btn?.querySelector("svg");
      const r = btn?.getBoundingClientRect();
      const headerText = document.querySelector(".oa-chat-header")?.textContent || "";
      return {
        theme: app?.getAttribute("data-theme"),
        text: (btn?.textContent || "").trim(),
        aria: btn?.getAttribute("aria-label"),
        title: btn?.getAttribute("title"),
        value: btn?.getAttribute("data-theme-value"),
        target: btn?.getAttribute("data-target-theme"),
        icon: btn?.getAttribute("data-icon"),
        svgIcon: svg?.getAttribute("data-icon"),
        svgVisible: Boolean(svg && r && r.width > 0 && r.height > 0),
        headerText,
        btnClass: btn?.className,
      };
    });
    check(`${label}: theme toggle is pure icon button (no visible 深色/浅色)`, themeBefore.text === "" && themeBefore.svgVisible && themeBefore.svgIcon === themeBefore.target && !/深色|浅色/.test(themeBefore.headerText), JSON.stringify(themeBefore));
    check(`${label}: theme toggle exposes aria-label + tooltip + state`, Boolean(themeBefore.aria?.includes("切换到")) && themeBefore.title === themeBefore.aria && themeBefore.value === themeBefore.theme && themeBefore.target === (themeBefore.theme === "dark" ? "light" : "dark"), JSON.stringify({ aria: themeBefore.aria, title: themeBefore.title, value: themeBefore.value, target: themeBefore.target, icon: themeBefore.icon }));
    await page.screenshot({ path: `${OUT}/${label}-header-light.png` });
    await page.click('[data-testid="theme-toggle"]');
    await page.waitForTimeout(250);
    const themeAfter = await page.evaluate(() => {
      const app = document.querySelector('[data-testid="wave3-app"]');
      const btn = document.querySelector('[data-testid="theme-toggle"]');
      const svg = btn?.querySelector("svg");
      return {
        theme: app?.getAttribute("data-theme"),
        stored: localStorage.getItem("oa-theme"),
        text: (btn?.textContent || "").trim(),
        aria: btn?.getAttribute("aria-label"),
        title: btn?.getAttribute("title"),
        value: btn?.getAttribute("data-theme-value"),
        target: btn?.getAttribute("data-target-theme"),
        icon: btn?.getAttribute("data-icon"),
        svgIcon: svg?.getAttribute("data-icon"),
      };
    });
    check(`${label}: theme toggle click switches + persists state`, themeAfter.theme !== themeBefore.theme && themeAfter.stored === themeAfter.theme && themeAfter.text === "" && themeAfter.value === themeAfter.theme && themeAfter.icon === themeAfter.target && themeAfter.svgIcon === themeAfter.target && themeAfter.aria === `切换到${themeAfter.theme === "dark" ? "浅色" : "深色"}主题`, JSON.stringify(themeAfter));
    await page.screenshot({ path: `${OUT}/${label}-header-dark.png` });

    // Other header icon buttons are really clickable.
    await page.click('[data-testid="global-search-open"]');
    await page.waitForSelector('[data-testid="global-search-panel"]', { timeout: 5000 });
    check(`${label}: search icon opens global search`, true);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    await page.click('[data-testid="right-toggle"]');
    await page.waitForTimeout(250);
    const rightOpen = await page.evaluate(() => document.querySelector('[data-testid="wave3-app"]')?.getAttribute("data-right-open"));
    check(`${label}: settings icon opens right panel`, rightOpen === "true", `data-right-open=${rightOpen}`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    if (label === "narrow") {
      await page.click('[data-testid="mobile-hamburger"]');
      await page.waitForTimeout(250);
      const open = await page.evaluate(() => document.querySelector('[data-testid="wave3-app"]')?.getAttribute("data-drawer-open"));
      check(`${label}: hamburger opens sidebar drawer`, open === "true", `data-drawer-open=${open}`);
      await page.click('[data-testid="sidebar-close"]');
      await page.waitForTimeout(200);
    }

    // Desktop collapsed sidebar: logo stays visible and identifiable.
    if (label === "desktop") {
      await page.click('[data-testid="sidebar-collapse"]');
      await page.waitForTimeout(300);
      const collapsed = await page.evaluate(() => {
        const app = document.querySelector('[data-testid="wave3-app"]');
        const row = document.querySelector('[data-testid="sidebar-brand"]');
        const name = row?.querySelector(".oa-brand-name");
        const logo = row?.querySelector(".oa-logo");
        const sidebar = document.querySelector(".oa-sidebar");
        if (!app || !logo || !name || !sidebar) return { ok: false };
        const lr = logo.getBoundingClientRect();
        const sr = sidebar.getBoundingClientRect();
        const cs = getComputedStyle(logo);
        return {
          ok: true,
          collapsed: app.getAttribute("data-sidebar-collapsed"),
          nameDisplay: getComputedStyle(name).display,
          logoDisplay: cs.display,
          logoVisibility: cs.visibility,
          logoW: lr.width,
          logoH: lr.height,
          logoAria: logo.getAttribute("aria-label"),
          logoTitle: logo.getAttribute("title"),
          logoInsideSidebar: lr.left >= sr.left - 0.5 && lr.right <= sr.right + 0.5,
        };
      });
      check("desktop: collapsed sidebar keeps visible/identifiable one-agent logo", collapsed.ok && collapsed.collapsed === "true" && collapsed.nameDisplay === "none" && collapsed.logoDisplay !== "none" && collapsed.logoVisibility !== "hidden" && collapsed.logoW >= 26 && collapsed.logoH >= 26 && collapsed.logoAria === "one-agent" && collapsed.logoTitle === "one-agent" && collapsed.logoInsideSidebar, JSON.stringify(collapsed));
      await page.screenshot({ path: `${OUT}/desktop-sidebar-collapsed.png` });
      await page.click('[data-testid="sidebar-collapse"]');
      await page.waitForTimeout(250);
    }

    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | "));
    if (pageErrors.length) errors.push(...pageErrors);
    await ctx.close();
  }
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.pass);
fs.writeFileSync(`${OUT}/browser-verify.json`, JSON.stringify({ url: URL_, total: results.length, passed: results.length - failed.length, failed: failed.length, results, pageErrors: errors }, null, 2));
console.log(`RESULT ${results.length - failed.length}/${results.length} passed, pageErrors=${errors.length}`);
process.exit(failed.length ? 1 : 0);
