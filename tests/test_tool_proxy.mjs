import assert from 'node:assert/strict';
import { parseToolProxyPath, toolProxyQuota, TOOL_PROXY_PATHS } from '../src/tool_proxy.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

t('accepts the three upstream tool paths', () => {
  for (const p of ['/v1/alpha/search', '/v1/tools/search', '/v1/tools/fetch']) assert.equal(parseToolProxyPath(p), p);
  assert.deepEqual([...TOOL_PROXY_PATHS], ['/v1/alpha/search', '/v1/tools/search', '/v1/tools/fetch']);
});
t('rejects other paths', () => {
  for (const p of ['/v1/chat/completions', '/v1/tools/search/', '', null]) assert.equal(parseToolProxyPath(p), null);
});
t('fixed per-call price', () => {
  const q = toolProxyQuota({ model: 'dall-e-3', body: { model: 'dall-e-3' }, groupRatio: 1 });
  assert.equal(q.fixed, true);
  assert.equal(q.quota, 20000);
});
t('group ratio scales fixed price', () => {
  assert.equal(toolProxyQuota({ model: 'dall-e-3', body: {}, groupRatio: 0.5 }).quota, 10000);
});
t('prompt estimate fallback', () => {
  const q = toolProxyQuota({ model: 'gpt-4o', body: { query: 'hello' } });
  assert.equal(q.fixed, false);
  assert.ok(q.promptTokens >= 1 && q.quota > 0);
});
t('larger body costs more', () => {
  const a = toolProxyQuota({ model: 'gpt-4o', body: { q: 'x' } });
  const b = toolProxyQuota({ model: 'gpt-4o', body: { q: 'x'.repeat(4000) } });
  assert.ok(b.promptTokens > a.promptTokens && b.quota > a.quota);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
