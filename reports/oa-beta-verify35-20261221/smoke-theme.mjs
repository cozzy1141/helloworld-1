import { chromium } from "playwright";

const BASE = process.env.BASE_URL || "http://127.0.0.1:8935/";
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail === undefined ? "" : JSON.stringify(detail)}`);
};

const browser = await chromium.launch();

async function open({ colorScheme = "light", stored } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme });
  const page = await context.newPage();
  const errs = [];
  page.on("console", (m) => { if (m.type() === "error") errs.push("CONSOLE " + m.text()); });
  page.on("pageerror", (e) => errs.push("PAGEERROR " + e.message));
  if (stored !== undefined) {
    await context.addInitScript((v) => {
      if (v === null) localStorage.removeItem("oa-theme");
      else localStorage.setItem("oa-theme", v);
    }, stored);
  }
  await page.goto(BASE, { waitUntil: "load" });
  await page.locator('[data-testid="theme-toggle"]').waitFor({ state: "visible", timeout: 30000 });
  return { context, page, errs };
}

async function state(page) {
  return page.evaluate(() => {
    const html = document.documentElement;
    const btn = document.querySelector('[data-testid="theme-toggle"]');
    return {
      attr: html.dataset.theme,
      colorScheme: html.style.colorScheme,
      stored: localStorage.getItem("oa-theme"),
      toggleValue: btn?.getAttribute("data-theme-value"),
      target: btn?.getAttribute("data-target-theme"),
      aria: btn?.getAttribute("aria-label"),
      icon: btn?.getAttribute("data-icon"),
    };
  });
}

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- 1. No stored choice, system light: light, then explicit dark survives reload + system dark.
{
  const { context, page, errs } = await open({ colorScheme: "light" });
  let s = await state(page);
  check("initial/system-light", s.attr === "light" && s.stored === null && s.toggleValue === "light" && s.target === "dark" && s.aria === "切换到深色主题", s);

  await page.locator('[data-testid="theme-toggle"]').click();
  s = await state(page);
  check("click->dark persists", s.attr === "dark" && s.stored === "dark" && s.toggleValue === "dark" && s.target === "light" && s.aria === "切换到浅色主题" && s.colorScheme === "dark", s);

  await page.reload({ waitUntil: "load" });
  await page.locator('[data-testid="theme-toggle"]').waitFor({ state: "visible", timeout: 30000 });
  s = await state(page);
  check("reload keeps stored dark over system light", s.attr === "dark" && s.stored === "dark" && s.toggleValue === "dark", s);

  // Explicit light choice, then system flips dark: stored choice must win.
  await page.locator('[data-testid="theme-toggle"]').click();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  s = await state(page);
  check("system change ignored after explicit choice", s.attr === "light" && s.stored === "light", s);

  check("no console/page errors (ctx1)", errs.length === 0, errs);
  await context.close();
}

// --- 2. No stored choice, system dark at boot: dark, then live-follow to light.
{
  const { context, page, errs } = await open({ colorScheme: "dark" });
  let s = await state(page);
  check("initial/system-dark", s.attr === "dark" && s.stored === null && s.toggleValue === "dark" && s.target === "light", s);

  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(300);
  s = await state(page);
  check("live-follow system dark->light with no stored choice", s.attr === "light" && s.stored === null, s);

  check("no console/page errors (ctx2)", errs.length === 0, errs);
  await context.close();
}

// --- 3. No stored choice, system light at boot: live-follow to dark.
{
  const { context, page, errs } = await open({ colorScheme: "light" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  const s = await state(page);
  check("live-follow system light->dark with no stored choice", s.attr === "dark" && s.stored === null && s.toggleValue === "dark", s);
  check("no console/page errors (ctx3)", errs.length === 0, errs);
  await context.close();
}

// --- 4. Corrupt stored value falls back to system preference.
{
  const { context, page, errs } = await open({ colorScheme: "dark", stored: "blue" });
  const s = await state(page);
  check("invalid stored value falls back to system dark", s.attr === "dark" && s.stored === "blue", s);
  check("no console/page errors (ctx4)", errs.length === 0, errs);
  await context.close();
}

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`SUMMARY ${results.length - failed.length}/${results.length} pass, ${failed.length} fail`);
process.exit(failed.length ? 1 : 0);
