// GAP-054 acceptance — relay skeleton convergence and protocol file split.
// The backtest is the behavioural oracle; these checks pin the structural
// contract so a future edit cannot silently re-duplicate the skeleton.
// usage: node tests/test_gap054_relay_pipeline.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  keyLogSuffix, relayJsonError, relayLogDetail, relayUpstreamErrorResponse, runRelayPipeline,
} from '../src/relay/pipeline.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const index = read('src/index.js');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`ok ${pass + fail} - ${name}`); }
  catch (e) { fail++; console.log(`not ok ${pass + fail} - ${name}\n  ${e?.message || e}`); }
}

console.log('== relay skeleton ==');

await t('runRelayPipeline is exported from one shared module', () => {
  assert.equal(typeof runRelayPipeline, 'function');
});

await t('the shared quota helpers are imported from the facade that exports them', async () => {
  const pipeline = read('src/relay/pipeline.js');
  assert.match(pipeline, /import \* as billing from '\.\.\/billing\.js'/);
  const billing = await import('../src/billing.js');
  for (const name of ['reserveForRelay', 'releaseForRelay', 'settleForRelay']) {
    assert.equal(typeof billing[name], 'function', `${name} is not exported by src/billing.js`);
  }
});

await t('the router keeps the eight named handlers with their original signatures', () => {
  const names = [
    'handleCompletions', 'handleEdits', 'handleEmbeddings', 'handleModerations', 'handleRerank',
    'handleImageEdits', 'handleImages', 'handleAudio',
  ];
  for (const name of names) {
    const m = index.match(new RegExp(`async function ${name}\\(([^)]*)\\)`));
    assert.ok(m, `${name} wrapper missing`);
    assert.ok(m[1].includes('pricingCfg, groupCtx, rateLease'), `${name} signature changed: ${m[1]}`);
  }
});

await t('protocol modules contain no second copy of select/reserve/log', () => {
  for (const name of ['completions', 'edits', 'embeddings', 'moderations', 'rerank', 'images', 'audio']) {
    const src = read(`src/relay/${name}.js`);
    for (const pattern of ['db.selectChannel(', 'billing.reserveForRelay(', 'db.addLog(', 'channelKeyForRelay(']) {
      assert.equal(src.includes(pattern), false, `${name}.js still calls ${pattern}`);
    }
  }
});

await t('every wrapper injects the shared token whitelist decision', () => {
  assert.equal((index.match(/deniesModel: \(model\) => !tokenModelAllowsModel\(token\.model_limits, model\)/g) || []).length, 8);
});

await t('GAP-025 normalizeChannel delegation is untouched', () => {
  assert.match(index, /export function normalizeChannel|function normalizeChannel\(/);
  assert.match(index, /channelGap025\.normalizeChannelExtras\(body, \{ partial \}\)/);
});

await t('every protocol module imports the helpers it calls', () => {
  for (const name of ['completions', 'edits', 'embeddings', 'moderations', 'rerank', 'images', 'audio']) {
    const src = read(`src/relay/${name}.js`);
    if (/\bjson\(/.test(src)) {
      assert.match(src, /import \{ json \} from '\.\.\/lib\.js'/, `${name}.js uses json() without importing it`);
    }
  }
});

await t('audio refinement reads the quota stored on the shared plan context', () => {
  const src = read('src/relay/audio.js');
  assert.equal(src.includes('ctx.audio'), false);
  assert.match(src, /ctx\.plan\.audio\.settledQuota/);
});

await t('non-relay helpers that lived between the moved handlers are kept', () => {
  for (const name of [
    'modelChannelClaims', 'channelClaimsModel', 'responsesOutputText',
    'anthropicStreamHeaders', 'estimateTokens', 'extractLastUser',
  ]) {
    assert.match(index, new RegExp(`function ${name}\\(`), `${name} was lost with the handler bodies`);
  }
});

console.log('== shared helpers keep the wire format ==');

const headers = { 'x-newapi-channel': 'ch#1' };
await t('keyLogSuffix marks only pool keys', () => {
  assert.equal(keyLogSuffix({ isMulti: true, index: 3 }), ' | 密钥: #3');
  assert.equal(keyLogSuffix({ isMulti: false, index: 3 }), '');
});

await t('consume-log detail keeps the original field order', () => {
  assert.equal(relayLogDetail({
    model: 'm', channelLabel: 'ch#1', group: 'g', ratio: 2,
    segments: ['向量: 2条'], keyNote: ' | 密钥: #1', note: '/2维',
  }), '模型: m | 渠道: ch#1 | 分组: g(x2) | 向量: 2条 | 密钥: #1/2维');
});

await t('error envelope keeps type/code and adds the request id only when asked', async () => {
  const res = relayJsonError(headers, 'bad', 400, 'permission_error', 'ACCESS_DENIED');
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), {
    error: { message: 'bad', type: 'permission_error', code: 'ACCESS_DENIED' },
  });
});

await t('upstream error passthrough preserves status, body, content-type and retry-after', async () => {
  const r = new Response(JSON.stringify({ error: { message: 'upstream' } }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '5' },
  });
  const res = relayUpstreamErrorResponse(headers, r, await r.text(), { withRequestId: false });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '5');
  assert.equal(res.headers.get('x-newapi-channel'), 'ch#1');
  assert.deepEqual(await res.json(), { error: { message: 'upstream' } });
});

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
