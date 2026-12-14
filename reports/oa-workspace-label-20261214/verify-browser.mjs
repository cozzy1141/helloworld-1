import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const REPO = "/work/one-agent-workspace-label-20261214-2332";
const PUBLIC = path.join(REPO, "public");
const EVID = process.env.EVID || "/tmp/lane-oa-workspace-label/evidence";
mkdirSync(EVID, { recursive: true });
const require = createRequire(import.meta.url);
const { chromium } = require("/tmp/lane-oa-workspace-label/pw/node_modules/playwright");

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm" };
const server = createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (urlPath.startsWith("/api/")) { res.writeHead(404); res.end("no api"); return; }
  let file = path.join(PUBLIC, urlPath === "/" ? "index.html" : urlPath);
  if (!file.startsWith(PUBLIC) || !existsSync(file) || statSync(file).isDirectory()) {
    res.writeHead(404); res.end("not found"); return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}/`;

const results = { meta: { url: base, time: new Date().toISOString(), checks: [] } };
const check = (id, desc, pass, detail = "") => {
  results.meta.checks.push({ id, desc, pass: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} [${id}] ${desc}${detail ? " — " + detail : ""}`);
};

const browser = await chromium.launch({ headless: true });
try {
  for (const cfg of [
    { name: "desktop", width: 1280, height: 860 },
    { name: "narrow540", width: 540, height: 900 },
  ]) {
    const ctx = await browser.newContext({ viewport: { width: cfg.width, height: cfg.height } });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    await page.goto(base, { waitUntil: "load" });
    await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 20000 });
    await page.waitForTimeout(400);

    const rightOpen0 = await page.locator('[data-testid="wave3-app"]').getAttribute("data-right-open");
    check(`${cfg.name}:right-panel-start-closed`, "right panel starts collapsed", rightOpen0 === "false", `data-right-open=${rightOpen0}`);

    // header settings entry exists and is singular in header
    const headerSettingsCount = await page.locator('[data-testid="right-toggle"]').count();
    check(`${cfg.name}:header-settings-entry`, "header has single settings toggle", headerSettingsCount === 1, `count=${headerSettingsCount}`);
    const toggleLabel = await page.locator('[data-testid="right-toggle"]').getAttribute("aria-label");

    // open + more menu
    await page.click('[data-testid="composer-plus"]');
    await page.waitForSelector('[data-testid="composer-plus-menu"]');
    const menuText = (await page.locator('[data-testid="composer-plus-menu"]').innerText()).replace(/\s+/g, " ").trim();
    const menuItems = await page.locator('[data-testid="composer-plus-menu"] button').allInnerTexts();
    check(`${cfg.name}:menu-no-workspace-entry`, "more menu has no 打开工作区 / 工作区 entry", !/打开工作区|工作区/.test(menuText), `menuText="${menuText}"`);
    check(`${cfg.name}:menu-no-settings-entry`, "more menu has no duplicated settings entry", !/设置/.test(menuText), `menuText="${menuText}"`);
    check(`${cfg.name}:menu-only-new-task`, "more menu contains only 新建任务", menuItems.length === 1 && /新建任务/.test(menuItems[0]), `items=${JSON.stringify(menuItems)}`);
    await page.screenshot({ path: path.join(EVID, `${cfg.name}-plus-menu.png`), fullPage: false });

    // click the remaining item: should start a new session (not open settings)
    const beforeRight = await page.locator('[data-testid="wave3-app"]').getAttribute("data-right-open");
    await page.click('[data-testid="plus-new-task"]');
    await page.waitForTimeout(300);
    const afterNewRight = await page.locator('[data-testid="wave3-app"]').getAttribute("data-right-open");
    const menuGone = (await page.locator('[data-testid="composer-plus-menu"]').count()) === 0;
    const newTaskOnlyCloses = afterNewRight === beforeRight && menuGone;
    check(`${cfg.name}:new-task-behavior`, "新建任务 closes menu and does not open right panel", newTaskOnlyCloses, `right ${beforeRight}->${afterNewRight}, menuGone=${menuGone}`);

    // open settings via header toggle -> target is settings panel
    await page.click('[data-testid="right-toggle"]');
    await page.waitForTimeout(300);
    const rightOpen1 = await page.locator('[data-testid="wave3-app"]').getAttribute("data-right-open");
    check(`${cfg.name}:settings-opens-right-panel`, "header settings toggle opens right panel", rightOpen1 === "true", `data-right-open=${rightOpen1} aria-label="${toggleLabel}"`);
    const panel = page.locator('aside.oa-right');
    const panelLabel = await panel.getAttribute("aria-label");
    const panelHeader = (await panel.locator("header strong").first().innerText()).trim();
    const panelText = (await panel.innerText()).replace(/\s+/g, " ");
    check(`${cfg.name}:panel-is-settings`, "right panel is the settings panel (header 设置, 模型与网关/开发者模式)", panelLabel === "设置面板" && panelHeader === "设置" && panelText.includes("模型与网关") && panelText.includes("开发者模式"), `aria-label=${panelLabel}, header=${panelHeader}, has网关=${panelText.includes("模型与网关")}, has开发者=${panelText.includes("开发者模式")}`);
    check(`${cfg.name}:no-workspace-mislabel`, "settings panel carries no 工作区 header/label", !panelText.includes("工作区"), panelText.slice(0, 120));
    await page.screenshot({ path: path.join(EVID, `${cfg.name}-settings-panel.png`), fullPage: false });
    check(`${cfg.name}:no-page-errors`, "no page errors", pageErrors.length === 0, pageErrors.join("; "));
    await ctx.close();
  }
} finally {
  await browser.close();
  server.close();
}
const failed = results.meta.checks.filter((c) => !c.pass);
results.meta.passed = results.meta.checks.length - failed.length;
results.meta.failed = failed.length;
writeFileSync(path.join(EVID, "results.json"), JSON.stringify(results, null, 2) + "\n");
console.log(`SUMMARY passed=${results.meta.passed} failed=${results.meta.failed}`);
process.exit(failed.length ? 2 : 0);
