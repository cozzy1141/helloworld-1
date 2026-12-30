import assert from 'node:assert/strict';
import { imageEditFields, normalizeImageRequest, planImageCharge } from '../src/images.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
function fd(entries) {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.set(k, v);
  return f;
}

t('extracts scalar fields and detects image', () => {
  const out = imageEditFields(fd({
    model: 'dall-e-3', prompt: 'add a hat', n: '2', size: '1024x1024',
    quality: 'hd', response_format: 'b64_json', image: new Blob(['x'], { type: 'image/png' }),
  }));
  assert.equal(out.model, 'dall-e-3');
  assert.equal(out.prompt, 'add a hat');
  assert.equal(out.n, 2);
  assert.equal(out.size, '1024x1024');
  assert.equal(out.quality, 'hd');
  assert.equal(out.response_format, 'b64_json');
  assert.equal(out.hasImage, true);
});
t('defaults n to 1 and reports missing image', () => {
  const out = imageEditFields(fd({ model: 'm', prompt: 'p' }));
  assert.equal(out.n, 1);
  assert.equal(out.hasImage, false);
});
t('invalid n becomes NaN and normalize rejects it', () => {
  const out = imageEditFields(fd({ model: 'm', prompt: 'p', n: 'abc', image: 'x' }));
  assert.ok(Number.isNaN(out.n));
  assert.equal(normalizeImageRequest(out).ok, false);
});
t('normalized edit request can be priced', () => {
  const out = imageEditFields(fd({ model: 'dall-e-3', prompt: 'p', n: '1', image: 'x' }));
  const norm = normalizeImageRequest(out);
  assert.equal(norm.ok, true);
  const plan = planImageCharge({ model: norm.model, size: norm.size, quality: norm.quality, n: norm.n });
  assert.equal(plan.ok, true);
  assert.equal(plan.count, 1);
  assert.equal(plan.quota, 20000);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
