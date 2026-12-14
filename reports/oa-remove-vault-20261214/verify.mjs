import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("/tmp/lane-oa-vault-actions/verify/node_modules/playwright");

const BASE = "http://127.0.0.1:8971/";
const GATEWAY = "https://gateway.verify.example/v1";
const KEY = "sk-verify-not-a-real-key-0001";
const SETTINGS_KEY = "oa-wave3-settings-v1";
const results = { base: BASE, runs: [] };

function rec(run, check, ok, detail = "") {
  run.checks.push({ check, ok, detail });
  if (!ok) run.failed = (run.failed ?? 0) + 1;
}

async function openPanel(page) {
  const visible = await page.locator('[data-testid="api-key"]').isVisible().catch(() => false);
  if (!visible) await page.click('[data-testid="right-toggle"]');
  await page.waitForSelector('[data-testid="api-key"]', { state: "visible", timeout: 10000 });
}

const browser = await chromium.launch({
  executablePath: "/tmp/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome",
  args: ["--no-sandbox"],
});

for (const [label, width, height] of [["desktop", 1280, 860], ["narrow-540", 540, 900]]) {
  const run = { label, width, height, checks: [], consoleErrors: [], pageErrors: [] };
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  page.on("console", (m) => { if (m.type() === "error") run.consoleErrors.push(m.text().slice(0, 300)); });
  page.on("pageerror", (e) => run.pageErrors.push(String(e).slice(0, 300)));

  await page.goto(BASE, { waitUntil: "load" });
  await page.waitForSelector('[data-testid="right-toggle"]', { timeout: 30000 });
  await page.waitForTimeout(1500);

  const shell = await page.locator("body").innerText();
  rec(run, "no 金库 wording in shell", !/金库/.test(shell));
  rec(run, "no VAULT_LOCKED code in shell", !/VAULT_LOCKED|VAULT-UNAVAILABLE/.test(shell));

  // Empty config: send disabled + one short hint.
  const composer = page.locator("textarea[aria-label='Message']");
  rec(run, "composer disabled while unconfigured", await composer.isDisabled());
  const reason = page.locator('[data-testid="send-disabled-reason"]');
  const reasonText = (await reason.innerText()).trim();
  rec(run, "disabled hint names gateway+key", /未配置网关地址和 API key/.test(reasonText), reasonText);
  rec(run, "hint mentions no passphrase", !/口令|解锁|金库/.test(reasonText), reasonText);

  // Settings panel: type gateway + key, no passphrase step.
  await openPanel(page);
  const panelText = await page.locator('[data-testid="generation-settings"]').innerText();
  rec(run, "settings panel has no passphrase unlock UI", !/口令|解锁|金库/.test(panelText), panelText.replace(/\n+/g, " | ").slice(0, 200));
  rec(run, "no vault details block", (await page.locator('[data-testid="vault-details"]').count()) === 0);

  await page.fill('[data-testid="gateway-base"]', GATEWAY);
  await page.fill('[data-testid="api-key"]', KEY);
  await page.waitForTimeout(400);
  rec(run, "composer enabled right after filling", await composer.isEnabled());
  rec(run, "disabled hint gone", (await page.locator('[data-testid="send-disabled-reason"]').count()) === 0);

  const stored = await page.evaluate((k) => localStorage.getItem(k), SETTINGS_KEY);
  const parsed = JSON.parse(stored ?? "{}");
  rec(run, "gateway persisted in site storage", parsed.baseUrl === GATEWAY, String(parsed.baseUrl));
  rec(run, "api key persisted in site storage", parsed.apiKey === KEY, parsed.apiKey ? "present" : "missing");
  const lsKeys = await page.evaluate(() => Object.keys(localStorage));
  rec(run, "no vault keys in storage", !lsKeys.some((k) => /secret-vault|passphrase/.test(k)), lsKeys.join(","));
  const bodyAfter = await page.locator("body").innerText();
  rec(run, "key not echoed as page text", !bodyAfter.includes(KEY));
  await page.screenshot({ path: `/tmp/lane-oa-remove-vault/verify/${label}-configured.png` });

  // Legacy encrypted leftovers in storage must be ignored silently, and the
  // saved settings must survive the reload.
  await page.evaluate(() => {
    localStorage.setItem("oa.secret-vault.14c2.v1.index", "not-json-at-all");
    localStorage.setItem("oa.secret-vault.14c2.v1.entry.deadbeef", JSON.stringify({ ct: "garbage" }));
  });
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector('[data-testid="right-toggle"]', { timeout: 30000 });
  await page.waitForTimeout(1500);
  rec(run, "no prompt after reload with legacy data", (await page.locator('[role="dialog"]').count()) === 0);
  rec(run, "composer still enabled after reload", await page.locator("textarea[aria-label='Message']").isEnabled());
  await openPanel(page);
  const gwAfter = await page.inputValue('[data-testid="gateway-base"]');
  const keyAfter = await page.inputValue('[data-testid="api-key"]');
  rec(run, "gateway survives refresh", gwAfter === GATEWAY, gwAfter);
  rec(run, "key survives refresh", keyAfter === KEY, keyAfter ? "present" : "missing");
  const bodyReload = await page.locator("body").innerText();
  rec(run, "no 金库 after reload", !/金库/.test(bodyReload));
  rec(run, "no error banner after legacy data", (await page.locator('[role="alert"]').count()) === 0);
  await page.screenshot({ path: `/tmp/lane-oa-remove-vault/verify/${label}-after-reload.png` });

  // Sending immediately after a refresh must reach the gateway (no passphrase gate).
  let proxyBody = null;
  await page.route("**/api/proxy", async (route) => {
    proxyBody = route.request().postData() ?? "";
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      body: "data: {\"type\":\"done\"}\n\n",
    });
  });
  await page.fill("textarea[aria-label='Message']", "OA settings probe");
  await page.keyboard.press("Enter");
  for (let i = 0; i < 100 && proxyBody === null; i += 1) await page.waitForTimeout(50);
  rec(run, "send after refresh reaches the gateway with no unlock", proxyBody !== null);
  const hit = proxyBody === null ? "no-body" : (proxyBody.match(/.{0,80}(passphrase|vault|VAULT).{0,80}/i)?.[0] ?? "");
  rec(run, "proxy body carries no passphrase/vault fields", proxyBody !== null && hit === "", hit);
  await page.unroute("**/api/proxy");

  // Clearing the key disables send again with the short hint (narrow width too).
  await page.fill('[data-testid="api-key"]', "");
  await page.waitForTimeout(400);
  rec(run, "composer disabled again when key cleared", await page.locator("textarea[aria-label='Message']").isDisabled());
  const hintAgain = (await page.locator('[data-testid="send-disabled-reason"]').innerText()).trim();
  rec(run, "short hint for missing key", /未配置 API key/.test(hintAgain) && hintAgain.length < 40, hintAgain);
  await page.screenshot({ path: `/tmp/lane-oa-remove-vault/verify/${label}-key-missing.png` });

  run.consoleErrors = run.consoleErrors.filter((t) => !/logs|ingest|api\/proxy|favicon|Unsupported method|501/i.test(t));
  results.runs.push(run);
  await context.close();
}

await browser.close();
writeFileSync("/tmp/lane-oa-remove-vault/verify/evidence.json", JSON.stringify(results, null, 2));
for (const run of results.runs) {
  console.log(`\n== ${run.label} (${run.width}x${run.height}) failed=${run.failed ?? 0}`);
  for (const c of run.checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.check}${c.detail ? `  [${c.detail}]` : ""}`);
  console.log("console errors:", run.consoleErrors.length, run.consoleErrors.slice(0, 3));
  console.log("page errors:", run.pageErrors.length, run.pageErrors.slice(0, 3));
}
process.exit(results.runs.some((r) => r.failed) ? 1 : 0);
