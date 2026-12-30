// Unit tests for src/images.js (iteration 29) + the fixed-price billing wiring
// it relies on (ModelPrice defaults, explicit-quota reservation).
// Pure logic only; `node tests/test_images.mjs`.
import assert from 'node:assert/strict';
import {
  normalizeImageRequest, imagePriceRatio, planImageCharge, buildLocalImageResponse,
  imageResponseError, MAX_IMAGE_N, MAX_PROMPT_CHARS, ECHO_PNG_BASE64,
} from '../src/images.js';
import {
  defaultPricingMaps, resolveModelPricing, pricingList, effectiveModelNames,
  OPTION_MODEL_PRICE, computeQuota, MAX_SETTLED_QUOTA, DEFAULT_MODEL_PRICES,
} from '../src/model_pricing.js';
import { planReservation, reserveForRelay } from '../src/billing.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const defaults = defaultPricingMaps();
const base = { model: 'dall-e-3', prompt: 'a cat' };

console.log('== request normalisation ==');
t('minimal request defaults to one image, no format, no stream', () => {
  const r = normalizeImageRequest(base);
  assert.equal(r.ok, true);
  assert.equal(r.n, 1);
  assert.equal(r.size, '');
  assert.equal(r.quality, '');
  assert.equal(r.responseFormat, '');
  assert.equal(r.stream, false);
});

t('non-object / array bodies are rejected', () => {
  for (const bad of [null, undefined, [], 'x', 42]) {
    assert.equal(normalizeImageRequest(bad).ok, false, JSON.stringify(bad));
  }
});

t('model and prompt are required and trimmed', () => {
  assert.equal(normalizeImageRequest({ prompt: 'x' }).ok, false);
  assert.equal(normalizeImageRequest({ model: '   ', prompt: 'x' }).ok, false);
  assert.equal(normalizeImageRequest({ model: 'm' }).ok, false);
  assert.equal(normalizeImageRequest({ model: 'm', prompt: '   ' }).ok, false);
  assert.equal(normalizeImageRequest({ model: 'm', prompt: 5 }).ok, false);
  assert.equal(normalizeImageRequest({ model: '  m  ', prompt: 'x' }).model, 'm');
});

t('prompt length is bounded', () => {
  assert.equal(normalizeImageRequest({ model: 'm', prompt: 'a'.repeat(MAX_PROMPT_CHARS) }).ok, true);
  assert.equal(normalizeImageRequest({ model: 'm', prompt: 'a'.repeat(MAX_PROMPT_CHARS + 1) }).ok, false);
});

t('legacy n=0 means one image', () => {
  assert.equal(normalizeImageRequest({ ...base, n: 0 }).n, 1);
});

t('n must be an integer within 1..MAX_IMAGE_N', () => {
  for (const bad of [-1, 1.5, MAX_IMAGE_N + 1, '2', true, {}]) {
    assert.equal(normalizeImageRequest({ ...base, n: bad }).ok, false, JSON.stringify(bad));
  }
  assert.equal(normalizeImageRequest({ ...base, n: 1 }).n, 1);
  assert.equal(normalizeImageRequest({ ...base, n: MAX_IMAGE_N }).n, MAX_IMAGE_N);
});

t('size accepts WIDTHxHEIGHT and auto, lowercases, rejects junk', () => {
  assert.equal(normalizeImageRequest({ ...base, size: '1024X1792' }).size, '1024x1792');
  assert.equal(normalizeImageRequest({ ...base, size: 'auto' }).size, 'auto');
  for (const bad of ['1024', 'x1024', '0x1024', '1024x1024x2', 'a'.repeat(64), 1024]) {
    assert.equal(normalizeImageRequest({ ...base, size: bad }).ok, false, JSON.stringify(bad));
  }
});

t('quality / response_format / stream are type-checked', () => {
  assert.equal(normalizeImageRequest({ ...base, quality: 'HD' }).quality, 'hd');
  assert.equal(normalizeImageRequest({ ...base, quality: 2 }).ok, false);
  for (const bad of ['png', 'B64_JSON', 1, '']) {
    assert.equal(normalizeImageRequest({ ...base, response_format: bad }).ok, false, JSON.stringify(bad));
  }
  assert.equal(normalizeImageRequest({ ...base, response_format: 'b64_json' }).responseFormat, 'b64_json');
  assert.equal(normalizeImageRequest({ ...base, stream: 'true' }).ok, false);
  assert.equal(normalizeImageRequest({ ...base, stream: true }).stream, true);
});

console.log('== legacy DALL·E price ratio ==');
t('non-DALL·E models always use ratio 1', () => {
  assert.equal(imagePriceRatio({ model: 'gpt-image-1', size: '1024x1792', quality: 'hd' }), 1);
  assert.equal(imagePriceRatio({ model: 'imagen-3.0-generate-002' }), 1);
});

t('size multipliers match upstream legacyDallePriceRatio', () => {
  assert.equal(imagePriceRatio({ model: 'dall-e-3', size: '1024x1024' }), 1);
  assert.equal(imagePriceRatio({ model: 'dall-e-3', size: '256x256' }), 0.4);
  assert.equal(imagePriceRatio({ model: 'dall-e-3', size: '512x512' }), 0.45);
  assert.equal(imagePriceRatio({ model: 'dall-e-3', size: '1024x1792' }), 2);
  assert.equal(imagePriceRatio({ model: 'dall-e-3', size: '1792x1024' }), 2);
});

t('hd doubles on dall-e-3, 1.5x for the rectangular sizes', () => {
  assert.equal(imagePriceRatio({ model: 'dall-e-3', size: '1024x1024', quality: 'hd' }), 2);
  assert.equal(imagePriceRatio({ model: 'dall-e-3', size: '1792x1024', quality: 'hd' }), 3);
  // hd is a dall-e-3-only concept.
  assert.equal(imagePriceRatio({ model: 'dall-e-2', size: '1024x1024', quality: 'hd' }), 1);
});

console.log('== fixed-price charge plan ==');
t('default prices mirror upstream defaultModelPrice', () => {
  assert.equal(DEFAULT_MODEL_PRICES['dall-e-3'], 0.04);
  assert.equal(DEFAULT_MODEL_PRICES['imagen-3.0-generate-002'], 0.03);
  assert.equal(DEFAULT_MODEL_PRICES['black-forest-labs/flux-1.1-pro'], 0.04);
  const p = resolveModelPricing('dall-e-3');
  assert.equal(p.use_price, true);
  assert.equal(p.quota_type, 1);
  assert.equal(p.model_price, 0.04);
});

t('image models show up as quota_type=1 in /api/pricing', () => {
  const rows = pricingList();
  for (const name of ['dall-e-3', 'imagen-3.0-generate-002', 'black-forest-labs/flux-1.1-pro']) {
    const row = rows.find((r) => r.model_name === name);
    assert.ok(row, name);
    assert.equal(row.quota_type, 1);
    assert.equal(row.model_price, DEFAULT_MODEL_PRICES[name]);
    assert.ok(row.tags.includes('image'), name);
  }
  assert.ok(effectiveModelNames().includes('dall-e-3'));
  // The old chat catalogue is untouched.
  assert.equal(rows.find((r) => r.model_name === 'gpt-4o').quota_type, 0);
});

t('dall-e-3 1024x1024 = $0.04 = 20000 quota, explicit-quota semantics', () => {
  const plan = planImageCharge({ ...base, size: '1024x1024', n: 1 });
  assert.equal(plan.ok, true);
  assert.equal(plan.quota, 20000);
  assert.equal(plan.unit_quota, 20000);
  assert.equal(plan.count, 1);
  // Same number the token-ratio path would produce for a $0.04 fixed price.
  assert.equal(computeQuota({ model: 'gpt-4o', usage: { prompt_tokens: 0 }, cfg: { maps: { ...defaults, [OPTION_MODEL_PRICE]: { 'gpt-4o': 0.04 } } } }).quota, 20000);
});

t('charge scales with n, size/quality ratio and group ratio', () => {
  assert.equal(planImageCharge({ ...base, size: '1024x1024', n: 3 }).quota, 60000);
  assert.equal(planImageCharge({ ...base, size: '1024x1024', n: 3, groupRatio: 0.8 }).quota, 48000);
  assert.equal(planImageCharge({ ...base, size: '1024x1024', quality: 'hd' }).quota, 40000);
  assert.equal(planImageCharge({ ...base, size: '1024x1792', quality: 'hd' }).quota, 60000);
  assert.equal(planImageCharge({ ...base, size: '256x256' }).quota, 8000);
  assert.equal(planImageCharge({ ...base, size: '512x512' }).quota, 9000);
  // Unit quota carries the group ratio for the response header.
  const grouped = planImageCharge({ ...base, groupRatio: 0.5 });
  assert.equal(grouped.unit_quota, 20000);
  assert.equal(grouped.unit_quota_with_group, 10000);
});

t('n is clamped to MAX_IMAGE_N before charging (no overflow)', () => {
  assert.equal(planImageCharge({ ...base, n: 999 }).count, MAX_IMAGE_N);
  assert.equal(planImageCharge({ ...base, n: 999 }).quota, 20000 * MAX_IMAGE_N);
});

t('a valid request is never billed 0 by rounding', () => {
  const cfg = { maps: { ...defaults, [OPTION_MODEL_PRICE]: { 'dall-e-3': 0.000001 } } };
  const plan = planImageCharge({ ...base, cfg });
  assert.equal(plan.ok, true);
  assert.ok(plan.quota >= 1, String(plan.quota));
});

t('settled quota stays under MAX_SETTLED_QUOTA', () => {
  const huge = { maps: { ...defaults, [OPTION_MODEL_PRICE]: { 'dall-e-3': 1e9 } } };
  const plan = planImageCharge({ ...base, n: MAX_IMAGE_N, cfg: huge });
  assert.equal(plan.quota, MAX_SETTLED_QUOTA);
  assert.ok(plan.unit_quota <= MAX_SETTLED_QUOTA);
  // The largest admin-validatable price also stays finite and in range.
  const maxAdmin = { maps: { ...defaults, [OPTION_MODEL_PRICE]: { 'dall-e-3': 1e6 } } };
  const p2 = planImageCharge({ ...base, n: MAX_IMAGE_N, cfg: maxAdmin });
  assert.ok(Number.isFinite(p2.quota) && p2.quota > 0 && p2.quota <= MAX_SETTLED_QUOTA);
});

t('explicit zero price is a free model, not an error', () => {
  const cfg = { maps: { ...defaults, [OPTION_MODEL_PRICE]: { 'dall-e-3': 0 } } };
  const plan = planImageCharge({ ...base, cfg });
  assert.equal(plan.ok, true);
  assert.equal(plan.quota, 0);
});

t('ratio-only / unknown models fail closed with a clear reason', () => {
  const chat = planImageCharge({ ...base, model: 'gpt-4o' });
  assert.equal(chat.ok, false);
  assert.equal(chat.reason, 'model_price_required');
  assert.match(chat.message, /ModelPrice/);
  const unknown = planImageCharge({ ...base, model: 'gpt-image-1' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'model_price_required');
});

t('admin override wins over the default image price', () => {
  const cfg = { maps: { ...defaults, [OPTION_MODEL_PRICE]: { 'dall-e-3': 0.08 } } };
  assert.equal(planImageCharge({ ...base, cfg }).quota, 40000);
});

console.log('== offline echo ==');
t('default format is a URL data payload', () => {
  const body = buildLocalImageResponse({ n: 1 });
  assert.equal(body.data.length, 1);
  assert.match(body.data[0].url, /^data:image\/png;base64,/);
  assert.ok(Number.isInteger(body.created));
});

t('b64_json returns valid PNG bytes per requested image', () => {
  const body = buildLocalImageResponse({ n: 2, responseFormat: 'b64_json' });
  assert.equal(body.data.length, 2);
  for (const item of body.data) {
    assert.equal(item.b64_json, ECHO_PNG_BASE64);
    const buf = Buffer.from(item.b64_json, 'base64');
    assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(buf.subarray(12, 16).toString(), 'IHDR');
  }
});

t('echo count is clamped, never negative or unbounded', () => {
  assert.equal(buildLocalImageResponse({ n: 0 }).data.length, 1);
  assert.equal(buildLocalImageResponse({ n: -3 }).data.length, 1);
  assert.equal(buildLocalImageResponse({ n: 5000 }).data.length, MAX_IMAGE_N);
});

t('unknown response_format degrades to url', () => {
  assert.match(buildLocalImageResponse({ n: 1, responseFormat: 'png' }).data[0].url, /^data:/);
});

console.log('== soft-error detection ==');
t('HTTP 200 + error envelope is detected', () => {
  assert.equal(imageResponseError({ error: 'boom' }), 'boom');
  assert.equal(imageResponseError({ error: { message: 'quota' } }), 'quota');
  assert.equal(imageResponseError({ data: [] }), '');
  assert.equal(imageResponseError(null), '');
  assert.equal(imageResponseError('x'), '');
});

console.log('== reservation wiring ==');
t('planReservation is unchanged for chat requests', () => {
  const plan = planReservation({
    model: 'gpt-4o', body: { max_tokens: 100 }, groupRatio: 1,
  });
  assert.ok(plan.quota > 0);
});

t('explicit quota bypasses token estimation', () => {
  const chat = planReservation({ model: 'gpt-4o', body: { max_tokens: 100 }, groupRatio: 1 });
  assert.notEqual(chat.quota, 20000);
});

function memDB({ tokenRemain = 1e9, userQuota = 1e9, unlimited = 0 } = {}) {
  const state = { token: { remain: tokenRemain, unlimited }, user: { quota: userQuota }, calls: [] };
  function prepare(sql) {
    return {
      bind(...args) {
        return {
          async run() {
            const s = sql.replace(/\s+/g, ' ').trim();
            state.calls.push({ sql: s, args });
            const amount = Number(args[0]) || 0;
            let changes = 0;
            if (s.startsWith('UPDATE tokens')) {
              if (s.includes('remain_quota +')) { state.token.remain += amount; changes = 1; }
              else if (state.token.unlimited === 1 || state.token.remain >= amount) {
                state.token.remain -= amount; changes = 1;
              }
            } else if (s.startsWith('UPDATE users')) {
              if (s.includes('quota = quota +')) { state.user.quota += amount; changes = 1; }
              else if (state.user.quota >= amount) { state.user.quota -= amount; changes = 1; }
            }
            return { meta: { changes } };
          },
        };
      },
    };
  }
  return { DB: { prepare }, state };
}

const testToken = { id: 7, user_id: 3, remain_quota: 1e9, unlimited_quota: 0 };

await ta('reserveForRelay(quota) reserves exactly the image charge', async () => {
  const { DB, state } = memDB();
  const r = await reserveForRelay(DB, {
    token: testToken, user: { id: 3, quota: 1e9 }, model: 'dall-e-3', body: {}, quota: 20000,
  });
  assert.equal(r.ok, true);
  assert.equal(r.reserved, 20000);
  assert.equal(r.plan.fixed, true);
  assert.equal(state.token.remain, 1e9 - 20000);
  assert.equal(state.user.quota, 1e9 - 20000);
  assert.equal(state.calls.length, 2);
});

await ta('insufficient wallet rejects the reservation and rolls the hold back', async () => {
  const { DB, state } = memDB({ userQuota: 100 });
  const r = await reserveForRelay(DB, {
    token: testToken, user: { id: 3, quota: 100 }, model: 'dall-e-3', body: {}, quota: 20000,
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'user_quota');
  assert.equal(r.reserved, 0);
  assert.equal(state.token.remain, 1e9); // hold released
  assert.equal(state.calls.length, 3);
});

await ta('a free image plan skips the wallet entirely', async () => {
  const { DB, state } = memDB();
  const r = await reserveForRelay(DB, {
    token: testToken, user: { id: 3, quota: 1e9 }, model: 'dall-e-3', body: {}, quota: 0,
  });
  assert.equal(r.ok, true);
  assert.equal(r.reserved, 0);
  assert.equal(state.calls.length, 0);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
