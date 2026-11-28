// WorkBuddy-style UI shell — browser E2E for the rebuilt bundle.
//
// Serves an in-memory preview page (never public/index.html) from a local-only
// HTTP server and renders public/assets/wave3-app-*.js in real Chromium. Three
// viewports are exercised: 1920x1080, 1280x800 and 390x844. Evidence is written
// under eval/acceptance-evidence/ui-workbuddy-* .
//
// Run: PLAYWRIGHT_ROOT=/work/oa-ui-e2e node eval/e2e/ui-workbuddy.e2e.mjs \
//        [assets/wave3-app-<hash>.js]
import { createServer } from "node:http";
import { createReadStream, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const PW_ROOT = process.env.PLAYWRIGHT_ROOT || "/work/oa-ui-e2e";
const { chromium } = require(join(PW_ROOT, "node_modules", "playwright"));

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = normalize(join(HERE, "..", ".."));
const PUBLIC = join(REPO, "public");
const EVID = join(REPO, "eval", "acceptance-evidence");
mkdirSync(EVID, { recursive: true });

const BUNDLE =
  process.argv[2] ||
  process.env.OA_E2E_BUNDLE ||
  readdirSync(join(PUBLIC, "assets"))
    .filter((name) => /^wave3-app-.*\.js$/.test(name))
    .sort((a, b) => statSync(join(PUBLIC, "assets", b)).mtimeMs - statSync(join(PUBLIC, "assets", a)).mtimeMs)[0];

const PREVIEW_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>ui-workbuddy preview</title>
<style>html,body{margin:0;background:#fff}</style></head>
<body><div id="app"></div><script type="module" src="/${BUNDLE}"></script></body></html>`;

const MIME = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".map": "application/json",
  ".png": "image/png",
};

function startServer() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = req.url.split("?")[0];
      if (url === "/" || url === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(PREVIEW_HTML);
        return;
      }
      if (url === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.startsWith("/assets/")) {
        const rel = normalize(url.slice(1));
        if (!rel.startsWith("assets/") || rel.includes("..")) {
          res.writeHead(403);
          res.end("forbidden");
          return;
        }
        const abs = join(PUBLIC, rel);
        try {
          const st = statSync(abs);
          if (!st.isFile()) throw new Error("not file");
          res.writeHead(200, {
            "content-type": MIME[abs.slice(abs.lastIndexOf("."))] || "application/octet-stream",
            "content-length": st.size,
          });
          createReadStream(abs).pipe(res);
        } catch {
          res.writeHead(404);
          res.end("not found");
        }
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const results = {
  meta: { startedAt: new Date().toISOString(), bundle: BUNDLE, repo: REPO },
  viewports: {},
  console: [],
  pageErrors: [],
  failedRequests: [],
};

function check(scope, id, desc, pass, detail) {
  results.viewports[scope].checks.push({ id, desc, pass: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  [${scope}/${id}] ${desc}${detail ? " — " + detail : ""}`);
}

// Append the six entry kinds absent from the default demo session, reaching
// the mounted service object through React's internal fiber (no app wiring is
// changed). A budget-demo click then forces the SessionTree to re-render.
const INJECT_ENTRIES = () => {
  const root = document.getElementById("app");
  if (!root) return "no root";
  const key = Object.keys(root).find((k) => k.startsWith("__reactContainer$"));
  if (!key) return "no react container";
  let services;
  const seen = new Set();
  const walk = (fiber) => {
    if (!fiber || seen.has(fiber)) return;
    seen.add(fiber);
    const props = fiber.memoizedProps;
    if (props && props.services && props.services.manager && props.services.budget) {
      services = props.services;
      return;
    }
    walk(fiber.child);
    walk(fiber.sibling);
  };
  walk(root[key]);
  if (!services) return "no services fiber";
  const ts = new Date().toISOString();
  // The four metadata kinds used to be seeded by the app as fake demo rows.
  // The E2E test now injects them itself, so the shipped UI stays honest.
  const extras = [
    { type: "compaction", summary: "E2E compaction summary", firstKeptEntryId: "none", tokensBefore: 12 },
    { type: "branch_summary", summary: "E2E branch summary", fromId: "none" },
    { type: "custom_message", customType: "note", content: "E2E custom message" },
    { type: "context_edit", targetId: "e2e-entry-4", replacement: "E2E replacement" },
    { type: "model_change", modelId: "hy4-flash-free" },
    { type: "session_info", name: "E2E session" },
    { type: "thinking_level_change", thinkingLevel: "high" },
    { type: "label", label: "e2e-entry-rendering" },
    { type: "custom", customType: "e2e.probe", data: { source: "browser e2e" } },
    { type: "system_checkpoint", message: { role: "system", content: "E2E checkpoint" } },
  ];
  let parentId = services.manager.leafId ?? null;
  for (const [index, extra] of extras.entries()) {
    const id = `e2e-entry-${index + 1}`;
    services.manager.append({ id, parentId, timestamp: ts, ...extra });
    parentId = id;
  }
  window.__oaUiServices = services;
  return "ok";
};

const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}`;
results.meta.base = base;

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM || undefined,
  args: ["--no-sandbox"],
});

const VIEWPORTS = [
  { scope: "desktop-1920x1080", width: 1920, height: 1080 },
  { scope: "desktop-1280x800", width: 1280, height: 800 },
  { scope: "mobile-390x844", width: 390, height: 844 },
];
const ALL_ENTRY_TYPES = [
  "message", "compaction", "branch_summary", "custom_message", "context_edit",
  "model_change", "thinking_level_change", "label", "session_info", "custom",
  "system_checkpoint",
];

try {
  for (const vp of VIEWPORTS) {
    const scope = vp.scope;
    results.viewports[scope] = { viewport: { width: vp.width, height: vp.height }, checks: [] };
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    page.on("console", (msg) => results.console.push({ scope, type: msg.type(), text: msg.text() }));
    page.on("pageerror", (err) => results.pageErrors.push(`${scope}: ${String(err)}`));
    page.on("requestfailed", (req) =>
      results.failedRequests.push({ scope, url: req.url(), failure: req.failure()?.errorText || "unknown" }),
    );

    const resp = await page.goto(`${base}/`, { waitUntil: "networkidle", timeout: 30000 });
    check(scope, "nav", "preview page served 200", resp?.status() === 200, `status=${resp?.status()}`);
    await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 15000 });

    // Shell / three zones -------------------------------------------------
    check(scope, "shell", "wave3-app root mounted", await page.locator('[data-testid="wave3-app"]').isVisible());
    const sidebar = page.locator('[data-testid="wave3-app"] .wb-sidebar');
    const main = page.locator('[data-testid="wave3-app"] .wb-main');
    check(scope, "main", "center conversation column present", await main.isVisible());
    check(scope, "no-topbar", "no global top bar", (await page.locator('[data-testid="wave3-app"] > header').count()) === 0);
    check(scope, "title", "20px conversation title present", await page.locator(".wb-chat-title").isVisible());
    check(scope, "composer", "floating composer visible", await page.locator('[data-testid="composer"]').isVisible());
    const sidebarBg = await sidebar.evaluate((el) => getComputedStyle(el).backgroundColor);
    check(scope, "sidebar-color", "sidebar uses warm #F7F7F5", sidebarBg === "rgb(247, 247, 245)", `bg=${sidebarBg}`);
    const centerMax = await page.locator('.wb-center').evaluate((el) => getComputedStyle(el).maxWidth);
    check(scope, "center-cap", "conversation column capped at 935px", centerMax === "935px", `maxWidth=${centerMax}`);
    const bodyFont = await page.locator('[data-testid="wave3-app"]').evaluate((el) => getComputedStyle(el).fontSize);
    check(scope, "body-font", "body copy is 15px", bodyFont === "15px", `fontSize=${bodyFont}`);
    const radius = await page.locator('[data-testid="composer"]').evaluate((el) => getComputedStyle(el).borderRadius);
    check(scope, "composer-radius", "composer uses 24px capsule radius", radius === "24px", `radius=${radius}`);
    // P0 de-faking: none of the audited decorative controls may exist.
    for (const fake of [
      ["wave3-banner", '[data-testid="wave3-banner"]'],
      ["sidebar-search", '[data-testid="sidebar-search"]'],
      ["recent-more", '[data-testid="recent-more"]'],
      ["bell-badge", ".wb-bell-badge"],
      ["search-overlay", '[data-testid="search-overlay"]'],
      ["dead-plus-label", '[data-testid="composer-plus-menu"]'],
    ]) {
      check(scope, `no-fake-${fake[0]}`, `${fake[0]} removed`, (await page.locator(fake[1]).count()) === 0);
    }
    check(scope, "honest-empty", "empty state explains setup instead of seeded chat", await page.locator('[data-testid="empty-state"]').isVisible());

    // Sidebar / drawer ----------------------------------------------------
    if (vp.width < 768) {
      const xBefore = await sidebar.evaluate((el) => el.getBoundingClientRect().x);
      check(scope, "drawer-hidden", "sidebar off-screen before hamburger", xBefore < -50, `x=${Math.round(xBefore)}`);
      await page.locator('[data-testid="mobile-hamburger"]').click();
      await page.waitForTimeout(250);
      const xAfter = await sidebar.evaluate((el) => el.getBoundingClientRect().x);
      check(scope, "drawer-open", "hamburger opens sidebar drawer", xAfter >= -1, `x=${Math.round(xAfter)}`);
      const fullWidth = await page.locator('[data-testid="composer"]').evaluate((el) => el.getBoundingClientRect().width);
      check(scope, "mobile-composer-width", "composer spans mobile width", fullWidth > vp.width - 40, `width=${Math.round(fullWidth)}`);
      await page.screenshot({ path: join(EVID, `ui-workbuddy-${vp.width}x${vp.height}-drawer.png`), fullPage: false });
      await page.locator('[data-testid="drawer-backdrop"]').click({ position: { x: vp.width - 12, y: 120 } });
      await page.waitForTimeout(250);
      check(scope, "drawer-close", "backdrop closes drawer", (await sidebar.evaluate((el) => el.getBoundingClientRect().x)) < -50);
    } else {
      check(scope, "sidebar-280", "sidebar is 280px wide", Math.round((await sidebar.boundingBox()).width) === 280);
      const brandVisible = await page.locator(".wb-brand-name").isVisible();
      check(scope, "sidebar-brand", "brand/user row visible", brandVisible && (await page.locator('[data-testid="user-row"]').isVisible()));
      await page.locator('[data-testid="sidebar-collapse"]').click();
      await page.waitForTimeout(220);
      const collapsedWidth = Math.round((await sidebar.boundingBox()).width);
      check(scope, "sidebar-collapse", "collapse icon narrows sidebar to 64px", collapsedWidth === 64, `width=${collapsedWidth}`);
      await page.locator('[data-testid="sidebar-collapse"]').click();
      await page.waitForTimeout(220);
    }

    // Composer interaction -------------------------------------------------
    const beforeEntries = await page.locator('[data-testid="session-tree-meta"]').textContent();
    await page.locator('[data-testid="composer"] textarea').fill(`ui-workbuddy probe ${scope}`);
    await page.locator('[data-testid="composer"] textarea').press("Enter");
    await page.waitForTimeout(250);
    const afterEntries = await page.locator('[data-testid="session-tree-meta"]').textContent();
    check(scope, "composer-send", "Enter sends and grows the session", beforeEntries !== afterEntries, `${beforeEntries?.trim()} -> ${afterEntries?.trim()}`);
    check(scope, "user-bubble", "user message rendered as right bubble", (await page.locator('[data-role="user"] .wb-user-bubble').count()) > 0);

    // 11 entry kinds -------------------------------------------------------
    const inject = await page.evaluate(INJECT_ENTRIES);
    check(scope, "entry-inject", "all 11 entry kinds present in session", inject === "ok", `inject=${inject}`);
    // Any parent state update re-projects SessionTree over the injected entries.
    await page.locator('[data-testid="composer"] textarea').fill('entry probe');
    await page.locator('[data-testid="composer"] textarea').press('Enter');
    await page.waitForTimeout(250);
    const foundTypes = await page.locator('[data-testid="session-tree"] [data-testid="tree-node"]').evaluateAll(
      (nodes) => Array.from(new Set(nodes.map((n) => n.getAttribute("data-type")))).sort(),
    );
    const missing = ALL_ENTRY_TYPES.filter((t) => !foundTypes.includes(t));
    check(scope, "entries-11", "all 11 entry kinds render in SessionTree", missing.length === 0, `found=${foundTypes.length} missing=${missing.join(",") || "none"}`);
    const fallback = await page.locator('[data-testid="tree-node"] span').filter({ hasText: /^\?$/ }).count();
    check(scope, "entries-no-fallback", "no '?' fallback marker", fallback === 0, `fallback=${fallback}`);

    // Right panel surfaces -------------------------------------------------
    if (vp.width < 768 && (await page.locator('[data-testid="drawer-backdrop"]').count()) > 0) {
      await page.locator('[data-testid="drawer-backdrop"]').click({ position: { x: vp.width - 12, y: 120 } });
      await page.waitForTimeout(200);
    }
    await page.locator('[data-testid="right-toggle"]').click();
    await page.waitForTimeout(200);
    check(scope, "right-panel", "right panel opens on demand", await page.locator(".wb-right").isVisible());
    const rightBox = await page.locator(".wb-right").boundingBox();
    if (vp.width < 768) {
      check(scope, "right-bottom-sheet", "narrow screen uses a <=62vh bottom sheet", rightBox.height <= vp.height * 0.62 + 2 && rightBox.y >= vp.height * 0.37, `h=${Math.round(rightBox.height)} y=${Math.round(rightBox.y)}`);
    } else {
      check(scope, "right-width", "desktop workspace panel is 320-380px", rightBox.width >= 320 && rightBox.width <= 380, `w=${Math.round(rightBox.width)}`);
    }
    const surfaceChecks = [
      ["budget", '[data-testid="budget-gate"]'],
      ["mcp", '[data-testid="mcp-tools"]'],
      ["terminal", '[data-testid="terminal"]'],
      ["approval", '[data-testid="approval"]'],
      ["diff", '[data-testid="diff-preview"]'],
      ["cron", 'section[aria-label="Cron schedules"]'],
      ["tasks", 'section[aria-label="Task ledger"]'],
    ];
    for (const [name, selector] of surfaceChecks) {
      check(scope, `surface-${name}`, `${name} surface visible in right panel`, await page.locator(selector).isVisible());
    }
    await page.locator('[data-testid="terminal-input"]').fill("echo ui-workbuddy");
    await page.locator('[data-testid="terminal-run"]').click();
    await page.waitForTimeout(250);
    for (let i = 0; i < 6; i++) {
      const approve = page.locator('[data-testid="approval-item"] [data-testid="approval-approve"]');
      if ((await approve.count()) === 0) break;
      await approve.first().click();
      await page.waitForTimeout(120);
    }
    const termText = (await page.locator('[data-testid="terminal-history"]').textContent()) || "";
    check(scope, "terminal-usable", "Terminal accepts commands", /ui-workbuddy/.test(termText), termText.slice(-80).replace(/\s+/g, " "));
    const budgetBefore = (await page.locator('[data-testid="budget-row"][data-dimension="toolCalls"] [data-testid="budget-value"]').textContent()) || "";
    await page.locator('[data-testid="budget-demo"]').click();
    await page.waitForTimeout(150);
    const budgetAfter = (await page.locator('[data-testid="budget-row"][data-dimension="toolCalls"] [data-testid="budget-value"]').textContent()) || "";
    check(scope, "budget-usable", "budget gate reacts to tool calls", budgetBefore !== budgetAfter, `${budgetBefore.trim()} -> ${budgetAfter.trim()}`);
    check(scope, "mcp-empty", "MCP read-only gate shows empty state", await page.locator('[data-testid="mcp-empty"]').isVisible());
    await page.screenshot({ path: join(EVID, `ui-workbuddy-${vp.width}x${vp.height}-right.png`), fullPage: false });
    await page.locator('[data-testid="right-close"]').click();
    await page.waitForTimeout(150);
    check(scope, "right-close", "right panel collapses", !(await page.locator(".wb-right").isVisible()));

    // Fenced assistant code must render as a code card, never as literal backticks.
    await page.evaluate(() => {
      const services = window.__oaUiServices;
      services.manager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: '```python\nif __name__ == "__main__":\n    print("ok")\n```' }],
        timestamp: new Date().toISOString(),
      });
    });
    await page.locator('[data-testid="composer"] textarea').fill("render code block");
    await page.locator('[data-testid="composer"] textarea').press("Enter");
    await page.waitForTimeout(250);
    const codeText = (await page.locator('[data-testid="code-block"] .wb-code-pre code').textContent()) || "";
    check(scope, "code-literal", "fenced code renders __main__ verbatim", codeText.includes('if __name__ == "__main__":'), codeText.split("\n").find((line) => line.includes("__main__")) || "");
    check(scope, "code-language", "code card has a language header", (await page.locator('[data-testid="code-block"]').getAttribute("data-language")) === "python");
    await page.locator('[data-testid="code-copy"]').click();
    const copyLabel = (await page.locator('[data-testid="code-copy"]').textContent()) || "";
    check(scope, "copy-feedback", "copy button reports a result", /已复制|复制失败/.test(copyLabel), copyLabel);
    const bodyHTML = await page.locator("body").innerHTML();
    check(scope, "code-no-entity", "no &#8203; or zero-width char in code", !bodyHTML.includes("&#8203;") && !codeText.includes("\u200b"));
    check(scope, "code-no-raw-fence", "no raw fence markers in message body", !((await page.locator(".wb-assistant-body").last().textContent()) || "").includes("```"));

    // ＋新建任务 must create a real session, not just focus the composer.
    if (vp.width < 768) {
      await page.locator('[data-testid="mobile-hamburger"]').click();
      await page.waitForTimeout(200);
    }
    const sessionBefore = (await page.locator('[data-testid="active-session-id"]').textContent()) || "";
    await page.locator('[data-testid="new-task"]').click();
    await page.waitForTimeout(200);
    const sessionAfter = (await page.locator('[data-testid="active-session-id"]').textContent()) || "";
    check(scope, "new-session", "new task creates a fresh session id", sessionAfter !== sessionBefore, `${sessionBefore.trim()} -> ${sessionAfter.trim()}`);
    check(scope, "new-session-empty", "new session starts with an empty conversation", await page.locator('[data-testid="empty-state"]').isVisible());

    await page.screenshot({ path: join(EVID, `ui-workbuddy-${vp.width}x${vp.height}.png`), fullPage: false });
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
}

results.meta.finishedAt = new Date().toISOString();
const all = Object.values(results.viewports).flatMap((v) => v.checks);
results.summary = {
  total: all.length,
  passed: all.filter((c) => c.pass).length,
  failed: all.filter((c) => !c.pass).map((c) => c.id),
  pageErrors: results.pageErrors.length,
  failedRequests: results.failedRequests.length,
};
writeFileSync(join(EVID, "ui-workbuddy-results.json"), JSON.stringify(results, null, 2));
console.log("\n=== SUMMARY ===");
console.log(JSON.stringify(results.summary, null, 2));
process.exit(results.summary.failed.length === 0 && results.pageErrors.length === 0 && results.failedRequests.length === 0 ? 0 : 2);
