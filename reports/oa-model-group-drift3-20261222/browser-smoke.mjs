// OA-MODEL-GROUP-DRIFT3-20261222 real-browser smoke evidence.
// Requires an ad-hoc Playwright install (not a repo dependency) and a local
// wrangler dev server serving the built bundle:
//   npm exec --package=playwright@1.49.1 -- playwright install chromium
//   ./node_modules/.bin/wrangler dev --ip 127.0.0.1 --port 8791
//   node reports/oa-model-group-drift3-20261222/browser-smoke.mjs
// Seeds settings with an unknown persisted model, verifies its row is reachable
// in the picker, then selects a catalog OpenAI model and asserts the provider
// section header counts do not drift.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const UNKNOWN_KEY = 'openai/legacy-custom-model-removed-2020';
const SETTINGS_KEY = 'oa-wave3-settings-v1';
const MENU = '[data-testid="model-menu"]';

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e)));

async function openPicker() {
  if (!(await page.locator(MENU).count())) {
    await page.locator('[data-testid="model-selector"]').click();
    await page.locator(MENU).waitFor({ state: 'visible', timeout: 15000 });
  }
}

async function ensureSection(provider) {
  const head = page.locator(`[data-testid="model-section-${provider}"]`);
  await head.waitFor({ state: 'visible', timeout: 15000 });
  if ((await head.getAttribute('data-expanded')) !== 'true') {
    await head.click();
    await page.locator(`[data-provider="${provider}"] .oa-model-row[data-model-id]`).first().waitFor({ state: 'visible' });
  }
}

async function readCounts() {
  await openPicker();
  const sections = page.locator(`${MENU} .oa-model-section[data-provider]`);
  const n = await sections.count();
  const counts = {};
  for (let i = 0; i < n; i++) {
    const s = sections.nth(i);
    const provider = await s.getAttribute('data-provider');
    counts[provider] = Number((await s.locator('.oa-model-section-count').innerText()).trim());
  }
  return counts;
}

const total = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);

try {
  await page.addInitScript(
    ({ key, modelId }) => {
      localStorage.setItem(
        key,
        JSON.stringify({
          provider: 'openai',
          modelId,
          baseUrl: '',
          thinkingLevel: 'off',
          apiKey: '',
        }),
      );
    },
    { key: SETTINGS_KEY, modelId: UNKNOWN_KEY.split('/')[1] },
  );
  await page.goto('http://127.0.0.1:8791/', { waitUntil: 'load', timeout: 30000 });
  await page.locator('[data-testid="model-selector"]').waitFor({ state: 'visible', timeout: 20000 });

  const before = await readCounts();
  await openPicker();
  await ensureSection('openai');
  await page.locator(`${MENU} [data-model-id="${UNKNOWN_KEY}"]`).waitFor({ state: 'visible', timeout: 15000 });

  const openaiRows = page.locator('[data-provider="openai"] .oa-model-row[data-model-id]');
  const rowCount = await openaiRows.count();
  let target = null;
  for (let i = 0; i < rowCount; i++) {
    const key = await openaiRows.nth(i).getAttribute('data-model-id');
    if (key && key !== UNKNOWN_KEY) {
      target = key;
      break;
    }
  }
  assert.ok(target, 'a catalog OpenAI row exists');
  await page.locator(`[data-provider="openai"] .oa-model-row[data-model-id="${target}"]`).click();
  await page.locator(MENU).waitFor({ state: 'detached', timeout: 15000 });

  const after = await readCounts();
  console.log('BROWSER_COUNTS_BEFORE', JSON.stringify(before), 'total', total(before));
  console.log('BROWSER_COUNTS_AFTER_CATALOG', JSON.stringify(after), 'total', total(after));
  console.log('PAGE_ERRORS', JSON.stringify(pageErrors.slice(0, 5)));
  assert.equal(total(after), total(before), 'total provider count must not depend on the current model');
  assert.deepEqual(after, before, 'provider section counts must not depend on the current model');
  console.log('BROWSER_SMOKE_PASS');
} finally {
  await browser.close();
}
