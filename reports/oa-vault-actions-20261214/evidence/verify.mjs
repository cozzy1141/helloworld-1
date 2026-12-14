// Real-browser (Chromium) verification of the vault panel actions.
// Desktop 1440x900 and narrow 540x812, both on the locally built bundle.
import { chromium } from "playwright";
import fs from "node:fs";

const URL_ = "http://127.0.0.1:8899/";
const OUT = "/tmp/lane-oa-vault-actions/verify/evidence";
const FAKE_PASS = "local-verify-passphrase-1"; // throwaway, isolated profile only
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function note(name, obj) {
  results.push({ name, ...obj });
  console.log(JSON.stringify(results.at(-1)));
}

async function openPanel(page, narrow) {
  if (narrow) {
    await page.click('[data-testid="mobile-hamburger"]');
    await page.waitForTimeout(200);
  }
  await page.click('[data-testid="vault-details-summary"]');
  await page.waitForSelector('[data-testid="vault-unlock-panel"]', { state: "visible" });
  // Wait for the async empty-vault probe to settle into one of the two actions.
  await page
    .waitForFunction(
      () =>
        !!document.querySelector('[data-testid="vault-init-toggle"]') ||
        !!document.querySelector('[data-testid="vault-unlock-toggle"]'),
      null,
      { timeout: 5000 },
    )
    .catch(() => undefined);
  await page.waitForTimeout(300);
}

async function readPanel(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="vault-unlock-panel"]');
    const status = document.querySelector('[data-testid="vault-unlock-status"]');
    const btn = (id) => document.querySelector(`[data-testid="${id}"]`);
    const btnText = (id) => (btn(id) ? btn(id).textContent.trim() : null);
    return {
      visible: !!panel,
      status: status ? status.textContent.trim() : null,
      dataStatus: panel ? panel.getAttribute("data-vault-status") : null,
      buttons: {
        unlock: btnText("vault-unlock-toggle"),
        init: btnText("vault-init-toggle"),
        lock: btnText("vault-unlock-lock"),
      },
      panelText: panel ? panel.textContent.replace(/\s+/g, " ").trim() : null,
      summary: (() => {
        const s = document.querySelector('[data-testid="vault-details-summary"]');
        return s ? s.textContent.trim() : null;
      })(),
      geometry: (() => {
        if (!panel) return null;
        const r = panel.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const btns = [...panel.querySelectorAll("button")].map((b) => {
          const br = b.getBoundingClientRect();
          return {
            text: b.textContent.trim(),
            inViewport: br.left >= 0 && br.right <= vw && br.top >= 0 && br.bottom <= vh,
            w: Math.round(br.width),
            h: Math.round(br.height),
          };
        });
        return {
          viewport: [vw, vh],
          panel: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          panelInsideViewport: r.left >= 0 && r.right <= vw && r.top >= 0 && r.bottom <= vh,
          docScrollW: document.documentElement.scrollWidth,
          btns,
        };
      })(),
      unlockForm: !!document.querySelector('[data-testid="vault-unlock-form"]'),
      initForm: !!document.querySelector('[data-testid="vault-init-form"]'),
      hasVaultPrefix: panel ? /vault\s*[:：]/.test(panel.textContent) : null,
    };
  });
}

async function createVault(page) {
  await page.click('[data-testid="vault-init-toggle"]');
  await page.fill('[data-testid="vault-init-input"]', FAKE_PASS);
  await page.fill('[data-testid="vault-init-confirm-input"]', FAKE_PASS);
  await page.click('[data-testid="vault-init-submit"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="vault-unlock-panel"]')?.getAttribute("data-vault-status") === "unlocked",
    null,
    { timeout: 20000 },
  );
  await page.waitForTimeout(300);
}

const browser = await chromium.launch();
const errors = [];
try {
  // ---------- desktop ----------
  const ctxD = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pageD = await ctxD.newPage();
  pageD.on("pageerror", (e) => errors.push(`desktop pageerror: ${e.message}`));
  await pageD.goto(URL_, { waitUntil: "domcontentloaded" });
  await pageD.waitForSelector('[data-testid="vault-details-summary"]', { timeout: 20000 });
  await pageD.waitForTimeout(1500);

  await openPanel(pageD, false);
  note("desktop/未设置", await readPanel(pageD));
  await pageD.screenshot({ path: `${OUT}/desktop-1-unset.png`, fullPage: false });

  await createVault(pageD);
  note("desktop/已解锁(刚设置)", await readPanel(pageD));
  await pageD.screenshot({ path: `${OUT}/desktop-2-unlocked.png`, fullPage: false });

  await pageD.reload({ waitUntil: "domcontentloaded" });
  await pageD.waitForSelector('[data-testid="vault-details-summary"]', { timeout: 20000 });
  await pageD.waitForTimeout(1500);
  await openPanel(pageD, false);
  note("desktop/已锁定(已设置)", await readPanel(pageD));
  await pageD.screenshot({ path: `${OUT}/desktop-3-locked.png`, fullPage: false });

  // click 解锁 once to prove the one visible action opens the unlock form
  await pageD.click('[data-testid="vault-unlock-toggle"]');
  await pageD.waitForTimeout(250);
  note("desktop/已锁定·展开解锁表单", await readPanel(pageD));
  await pageD.screenshot({ path: `${OUT}/desktop-4-unlock-form.png`, fullPage: false });
  await ctxD.close();

  // ---------- narrow ~540px ----------
  const ctxN = await browser.newContext({ viewport: { width: 540, height: 812 }, isMobile: false });
  const pageN = await ctxN.newPage();
  pageN.on("pageerror", (e) => errors.push(`narrow pageerror: ${e.message}`));
  await pageN.goto(URL_, { waitUntil: "domcontentloaded" });
  await pageN.waitForSelector('[data-testid="mobile-hamburger"]', { timeout: 20000 });
  await pageN.waitForTimeout(1500);

  await openPanel(pageN, true);
  note("narrow540/未设置", await readPanel(pageN));
  await pageN.screenshot({ path: `${OUT}/narrow540-1-unset.png`, fullPage: false });

  await createVault(pageN);
  note("narrow540/已解锁(刚设置)", await readPanel(pageN));
  await pageN.screenshot({ path: `${OUT}/narrow540-2-unlocked.png`, fullPage: false });

  await pageN.reload({ waitUntil: "domcontentloaded" });
  await pageN.waitForSelector('[data-testid="mobile-hamburger"]', { timeout: 20000 });
  await pageN.waitForTimeout(1500);
  await openPanel(pageN, true);
  note("narrow540/已锁定(已设置)", await readPanel(pageN));
  await pageN.screenshot({ path: `${OUT}/narrow540-3-locked.png`, fullPage: false });
  await ctxN.close();
} finally {
  await browser.close();
  fs.writeFileSync(`${OUT}/results.json`, JSON.stringify({ results, errors }, null, 2));
  console.log("errors:", JSON.stringify(errors));
}
