import { chromium } from "playwright";

const BASE = process.env.BASE_URL || "http://127.0.0.1:8851";
const OUT = process.env.OUT_DIR || ".";
const log = (...a) => console.log(...a);

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const pageErrors = [];
const consoleErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });

async function openMcpPanel() {
  await page.waitForSelector('[data-testid="right-toggle"]');
  const right = page.locator("aside.oa-right");
  if (!(await right.isVisible())) await page.click('[data-testid="right-toggle"]');
  const dev = page.locator('[data-testid="dev-mode-toggle"]');
  if (!(await dev.isChecked())) await dev.check();
  await page.waitForSelector('[data-testid="dev-mode-state"][data-on="true"]');
  const details = page.locator('[data-testid="advanced-panel"]');
  if ((await details.getAttribute("open")) === null) await details.locator("summary").click();
  await page.waitForSelector('[data-testid="mcp-server-config"]');
}

const statusOf = (id) => page.locator(`[data-testid="mcp-config-item"][data-server="${id}"] [data-testid="mcp-server-status"]`);
const countText = () => page.locator('[data-testid="mcp-count"]').innerText();
const toolNames = () => page.locator('[data-testid="mcp-tool-name"]').allInnerTexts();

await page.goto(BASE, { waitUntil: "load" });
await openMcpPanel();

log("mcp initial count:", await countText());
log("mcp config empty:", await page.locator('[data-testid="mcp-config-empty"]').innerText());

await page.fill('[data-testid="mcp-config-name"]', "verify32");
await page.fill('[data-testid="mcp-config-url"]', "https://mcp.deepwiki.com/mcp");
await page.click('[data-testid="mcp-config-save"]');
const item = page.locator('[data-testid="mcp-config-item"][data-server="verify32"]');
await item.waitFor({ timeout: 15000 });
await page.waitForFunction(
  () => document.querySelector('[data-testid="mcp-config-item"][data-server="verify32"] [data-testid="mcp-server-status"]')?.getAttribute("data-state") === "connected",
  null,
  { timeout: 90000 },
);
log("status after add:", await statusOf("verify32").innerText());
await page.waitForFunction(
  () => !(document.querySelector('[data-testid="mcp-count"]')?.textContent || "").trim().startsWith("0 "),
  null,
  { timeout: 90000 },
);
log("mcp count after add:", await countText());
log("tool names:", JSON.stringify(await toolNames()));

// search filter
await page.fill('[data-testid="mcp-tool-search"]', "wiki");
log("search 'wiki' tools:", await page.locator('[data-testid="mcp-tool"]').count());
await page.fill('[data-testid="mcp-tool-search"]', "zzz-no-such-tool");
log("search no-match empty:", await page.locator('[data-testid="mcp-search-empty"]').innerText());
await page.fill('[data-testid="mcp-tool-search"]', "");

// write-tool approval gate: cancel sends nothing
const li = page.locator('[data-testid="mcp-tool"]').filter({ hasText: "read_wiki_structure" }).first();
await li.locator('[data-testid="mcp-tool-args"]').fill(JSON.stringify({ repoName: "facebook/react" }));
await li.locator('[data-testid="mcp-call-write"]').click();
await page.waitForSelector('[data-testid="mcp-write-approval"]');
log("approval modal tool:", await page.locator('[data-testid="mcp-write-approval"]').innerText());
await page.screenshot({ path: `${OUT}/01-approval.png`, fullPage: false });
await page.click('[data-testid="mcp-approval-cancel"]');
log("after cancel results:", await li.locator('[data-testid="mcp-call-result"]').count());

// confirm: real call through Worker -> DeepWiki
await li.locator('[data-testid="mcp-call-write"]').click();
await page.click('[data-testid="mcp-approval-confirm"]');
const result = li.locator('[data-testid="mcp-call-result"]');
await result.waitFor({ timeout: 90000 });
log("call result status:", await result.getAttribute("data-status"));
log("call result text:", (await result.innerText()).slice(0, 300).replace(/\n/g, "\\n"));
await page.screenshot({ path: `${OUT}/02-call-result.png`, fullPage: false });

// reload: config persists; does the catalogue come back?
await page.reload({ waitUntil: "load" });
await openMcpPanel();
await item.waitFor({ timeout: 15000 });
log("after reload status:", await statusOf("verify32").getAttribute("data-state"), "|", await statusOf("verify32").innerText());
log("after reload count:", await countText());
await page.click('[data-testid="mcp-server-test"]');
await page.waitForFunction(
  () => document.querySelector('[data-testid="mcp-config-item"][data-server="verify32"] [data-testid="mcp-server-status"]')?.getAttribute("data-state") === "connected",
  null,
  { timeout: 90000 },
);
log("after 连接测试 status:", await statusOf("verify32").innerText());
try {
  await page.waitForFunction(
    () => !(document.querySelector('[data-testid="mcp-count"]')?.textContent || "").trim().startsWith("0 "),
    null,
    { timeout: 90000 },
  );
} catch { log("after 连接测试 count wait: TIMEOUT"); }
log("after 连接测试 count:", await countText());
log("after 连接测试 tool names:", JSON.stringify(await toolNames()));
await page.screenshot({ path: `${OUT}/03-after-reload-test.png`, fullPage: false });

// delete
await item.locator('[data-testid="mcp-server-delete"]').click();
await item.locator('[data-testid="mcp-server-delete-confirm"]').click();
log("after delete config empty:", await page.locator('[data-testid="mcp-config-empty"]').innerText());
log("after delete count:", await countText());

log("subtitle elements:", await page.locator('[class*="subtitle"]').count());
log("pageErrors:", JSON.stringify(pageErrors));
log("consoleErrors:", JSON.stringify(consoleErrors));
await browser.close();
