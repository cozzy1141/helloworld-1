// OA-MODEL-GROUP-DRIFT-20261222 real-browser smoke evidence.
// Requires an ad-hoc Playwright install (not a repo dependency) and a local
// wrangler dev server serving the built bundle:
//   npm exec --package=playwright@1.49.1 -- playwright install chromium
//   ./node_modules/.bin/wrangler dev --ip 127.0.0.1 --port 8791
//   node reports/oa-model-group-drift-20261222/browser-smoke.mjs
// The script seeds six OpenRouter recents, then selects an OpenAI model and
// asserts the provider section header counts do not drift.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e)));

const MENU = '[data-testid="model-menu"]';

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
  await page.goto('http://127.0.0.1:8791/', { waitUntil: 'load', timeout: 30000 });
  await page.locator('[data-testid="model-selector"]').waitFor({ state: 'visible', timeout: 20000 });

  // Seed a full recent list from OpenRouter catalog group rows (their data-model-id is the entry key).
  await openPicker();
  await ensureSection('openrouter');
  const rows = page.locator('[data-provider="openrouter"] .oa-model-row[data-model-id]');
  const seed = [];
  for (let i = 0; i < 6; i++) seed.push(await rows.nth(i).getAttribute('data-model-id'));
  assert.equal(new Set(seed).size, 6, 'six distinct openrouter recent keys');
  await page.evaluate((s) => localStorage.setItem('oa.modelPicker.recent.v1', JSON.stringify(s)), seed);
  console.log('SEEDED_RECENTS', JSON.stringify(seed));

  await page.reload({ waitUntil: 'load' });
  await page.locator('[data-testid="model-selector"]').waitFor({ state: 'visible', timeout: 20000 });

  const before = await readCounts();
  await openPicker();
  await ensureSection('openai');
  await page.locator('[data-provider="openai"] .oa-model-row[data-model-id]').first().click();
  await page.locator(MENU).waitFor({ state: 'detached', timeout: 15000 });

  const after = await readCounts();
  console.log('BROWSER_COUNTS_BEFORE', JSON.stringify(before), 'total', total(before));
  console.log('BROWSER_COUNTS_AFTER_OPENAI', JSON.stringify(after), 'total', total(after));
  console.log('PAGE_ERRORS', JSON.stringify(pageErrors.slice(0, 5)));
  assert.equal(total(after), total(before), 'total provider count must not drift');
  assert.deepEqual(after, before, 'provider section counts must not drift');
  console.log('BROWSER_SMOKE_PASS');
} finally {
  await browser.close();
}
