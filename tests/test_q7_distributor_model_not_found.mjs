// Q7 · distributor channel exhaustion (F1) + exhausted key pool (F2).
//
// Upstream QuantumNous/new-api @ 185e1e5 (implprep 535a0b9):
//   service/channel_select.go:374-393  selection failures are 503;
//     no-available-channel carries code model_not_found.
//   middleware/utils.go:14-36          OpenAI shell error.message/type/code.
//   i18n/locales/en.yaml:25-27         "No available channel for model X
//     under group Y (distributor)".
//   middleware/distributor_test.go:386-392 pinned 503/new_api_error/model_not_found.
//
// Local contract pinned here:
//   - priced model + channels configured + no usable channel => 503 F1 face
//     per protocol shell (OpenAI code, Anthropic shell without code,
//     Gemini 503/UNAVAILABLE, completions via the shared pipeline);
//   - zero configured channels keeps the offline echo;
//   - unpriced unknown models keep the GAP-035=A 400 face;
//   - a fully disabled key pool keeps 503/service_unavailable and only gains
//     code channel:no_available_key (F2);
//   - exhaustion happens before bill(): quota wallets and the consume-log
//     table are unchanged in every failure face below.
//
// usage: node tests/test_q7_distributor_model_not_found.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as dbApi from '../src/db.js';
import {
  CHANNEL_NO_AVAILABLE_KEY_CODE, channelsConfigured, distributorExhaustion,
  distributorMessage, isDistributorExhausted,
} from '../src/relay_exhaustion.js';

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel) => readFileSync(join(here, '..', rel), 'utf8');
const SCHEMA_SQL = readSrc('schema.sql');

let pass = 0; let fail = 0;
const failures = [];
async function t(name, fn) {
  try { await fn(); pass++; console.log(`ok ${pass + fail} - ${name}`); }
  catch (e) {
    fail++; failures.push([name, e]);
    console.log(`not ok ${pass + fail} - ${name}\n  ${e?.message || e}`);
  }
}

const WCTX = { waitUntil() {}, passThroughOnException() {} };
const CHAT_MODEL = 'gpt-4o-mini'; // priced in src/catalog.js
const GEMINI_MODEL = 'gemini-2.5-flash'; // priced in src/catalog.js

// channels: [{ id, name, type, key, base_url, models, status, abilityEnabled,
//               multi_key_mode, multi_key_status }]
async function fixture({ channels = [], envExtra = {} } = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA_SQL);
  const env = { DB, JWT_SECRET: 'q7-secret', APP_NAME: 'NewAPI', ...envExtra };
  DB.prepare(
    "INSERT INTO users (id,username,password_hash,group_name,quota,used_quota,request_count,created_at,updated_at) "
    + "VALUES (1,'q7','x','default',1000000,0,0,1,1)"
  ).run();
  for (const ch of channels) {
    DB.prepare(
      `INSERT INTO channels (id,name,type,key,base_url,models,group_name,priority,weight,status,
        multi_key_mode,multi_key_status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,'default',0,0,?,?,?,1,1)`
    ).bind(
      ch.id, ch.name || `q7-ch-${ch.id}`, ch.type ?? 1, ch.key ?? 'sk-upstream',
      ch.base_url ?? 'https://upstream.test', ch.models ?? CHAT_MODEL, ch.status ?? 1,
      ch.multi_key_mode ?? 'random', ch.multi_key_status ?? '{}',
    ).run();
    for (const m of String(ch.models ?? CHAT_MODEL).split(',').map((s) => s.trim()).filter(Boolean)) {
      DB.prepare(
        'INSERT INTO abilities ("group",model,channel_id,enabled,priority,weight) VALUES (?,?,?, ?,0,0)'
      ).bind('default', m, ch.id, ch.abilityEnabled ?? (ch.status === 2 ? 0 : 1)).run();
    }
  }
  const { key, record } = await dbApi.createToken(DB, 1, {
    name: 'q7', remain_quota: 0, unlimited_quota: true, model_limits: '',
  });
  return { DB, env, key, tokenId: record.id };
}

async function snapshot(DB, tokenId) {
  const u = await DB.prepare('SELECT quota, used_quota FROM users WHERE id = 1').first();
  const tk = await DB.prepare('SELECT remain_quota FROM tokens WHERE id = ?').bind(tokenId).first();
  const logs = await DB.prepare('SELECT COUNT(*) AS n FROM logs').first();
  return { quota: u.quota, used: u.used_quota, remain: tk.remain_quota, logs: logs.n };
}

async function relay(env, path, { key = '', headers = {}, body = {} } = {}) {
  const h = { 'content-type': 'application/json', ...headers };
  if (key) h.authorization = `Bearer ${key}`;
  const res = await worker.fetch(new Request(`http://gw.test${path}`, {
    method: 'POST', headers: h, body: JSON.stringify(body),
  }), env, WCTX);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, data, text };
}

async function withFetchSpy(fn) {
  const prev = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('upstream must not be called in Q7 faces'); };
  try { return { out: await fn(), calls }; }
  finally { globalThis.fetch = prev; }
}

const chatBody = (model = CHAT_MODEL) => ({
  model, messages: [{ role: 'user', content: 'hi' }],
});
const distributorText = (model) => distributorMessage(model, 'default');

function assertUnchanged(before, after) {
  assert.deepEqual(after, before, 'quota wallets / consume logs must be unchanged');
}

// ---------------------------------------------------------------- module ---

await t('module: F1/F2 constants, distributor copy and the single predicate', async () => {
  const face = distributorExhaustion({ model: CHAT_MODEL, group: 'default' });
  assert.equal(face.status, 503);
  assert.equal(face.type, 'new_api_error');
  assert.equal(face.code, 'model_not_found');
  assert.equal(face.anthropicType, 'api_error');
  assert.equal(face.geminiStatus, 'UNAVAILABLE');
  assert.equal(
    face.message,
    `No available channel for model ${CHAT_MODEL} under group default (distributor)`,
  );
  assert.equal(CHANNEL_NO_AVAILABLE_KEY_CODE, 'channel:no_available_key');
  assert.equal(isDistributorExhausted(true, true), true);
  assert.equal(isDistributorExhausted(true, false), false);
  assert.equal(isDistributorExhausted(false, true), false);
  assert.equal(isDistributorExhausted(true, undefined), false);

  const empty = await fixture();
  assert.equal(await channelsConfigured(empty.env), false);
  const configured = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 2 }],
  });
  assert.equal(await channelsConfigured(configured.env), true, 'a disabled channel still counts as configured');
});

// ------------------------------------------------------------- chat faces ---

await t('chat face 渠道为空: zero channels keeps the offline echo', async () => {
  const { DB, env, key, tokenId } = await fixture();
  const { out: r, calls } = await withFetchSpy(() => relay(env, '/v1/chat/completions', {
    key, body: chatBody(),
  }));
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /echo: hi/);
  assert.equal(calls, 0);
  void tokenId;
});

await t('chat face 全部禁用: disabled channel for a priced model => 503 model_not_found, no bill', async () => {
  const { DB, env, key, tokenId } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 2 }],
  });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetchSpy(() => relay(env, '/v1/chat/completions', {
    key, body: chatBody(),
  }));
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.type, 'new_api_error', r.text);
  assert.equal(r.data.error.code, 'model_not_found', r.text);
  assert.ok(r.data.error.message.includes(distributorText(CHAT_MODEL)), r.text);
  assert.equal('param' in r.data.error, false, r.text);
  assert.equal(calls, 0);
  assertUnchanged(before, await snapshot(DB, tokenId));
});

await t('chat face 渠道不匹配模型: configured channel for another model => same 503', async () => {
  const { DB, env, key, tokenId } = await fixture({
    channels: [{ id: 7, models: 'text-embedding-ada-002', status: 1 }],
  });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetchSpy(() => relay(env, '/v1/chat/completions', {
    key, body: chatBody(),
  }));
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.type, 'new_api_error', r.text);
  assert.equal(r.data.error.code, 'model_not_found', r.text);
  assert.equal(calls, 0);
  assertUnchanged(before, await snapshot(DB, tokenId));
});

await t('chat face 未知模型: unpriced model keeps the GAP-035 400 face', async () => {
  const { DB, env, key, tokenId } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 1 }],
  });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetchSpy(() => relay(env, '/v1/chat/completions', {
    key, body: chatBody('q7-no-such-model'),
  }));
  assert.equal(r.status, 400, r.text);
  assert.equal(r.data.error.type, 'invalid_request_error', r.text);
  assert.equal(r.data.error.message.includes('unknown model: q7-no-such-model'), true, r.text);
  assert.equal(calls, 0);
  assertUnchanged(before, await snapshot(DB, tokenId));
});

// ------------------------------------------------------- protocol entries ---

await t('Anthropic face: distributor 503 in the type:error shell, no code field, no bill', async () => {
  const { DB, env, key, tokenId } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 2 }],
  });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetchSpy(() => relay(env, '/v1/messages', {
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: { model: CHAT_MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  }));
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.type, 'error', r.text);
  assert.equal(r.data.error.type, 'api_error', r.text);
  assert.ok(r.data.error.message.includes(distributorText(CHAT_MODEL)), r.text);
  assert.equal('code' in r.data.error, false, `Anthropic shell must not carry code: ${r.text}`);
  assert.equal(calls, 0);
  assertUnchanged(before, await snapshot(DB, tokenId));
});

await t('Gemini face: distributor 503/UNAVAILABLE shell, no bill', async () => {
  const { DB, env, key, tokenId } = await fixture({
    channels: [{ id: 7, type: 24, models: GEMINI_MODEL, status: 2 }],
  });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetchSpy(() => relay(
    env, `/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      key,
      body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    },
  ));
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.code, 503, r.text);
  assert.equal(r.data.error.status, 'UNAVAILABLE', r.text);
  assert.ok(r.data.error.message.includes(distributorText(GEMINI_MODEL)), r.text);
  assert.equal(calls, 0);
  assertUnchanged(before, await snapshot(DB, tokenId));
});

await t('completions face: shared pipeline returns the F1 OpenAI face, no bill', async () => {
  const { DB, env, key, tokenId } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 2 }],
  });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetchSpy(() => relay(env, '/v1/completions', {
    key, body: { model: CHAT_MODEL, prompt: 'hi' },
  }));
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.type, 'new_api_error', r.text);
  assert.equal(r.data.error.code, 'model_not_found', r.text);
  assert.ok(r.data.error.message.includes(distributorText(CHAT_MODEL)), r.text);
  assert.equal(calls, 0);
  assertUnchanged(before, await snapshot(DB, tokenId));
});

// ---------------------------------------------------------------- F2 pool ---

const poolChannel = {
  id: 7, models: CHAT_MODEL, status: 1, key: 'k1\nk2',
  multi_key_status: JSON.stringify({ 0: { status: 2 }, 1: { status: 2 } }),
};

await t('F2 pool face (completions/pipeline): 503 keeps local type, gains channel:no_available_key', async () => {
  const { DB, env, key, tokenId } = await fixture({ channels: [poolChannel] });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetchSpy(() => relay(env, '/v1/completions', {
    key, body: { model: CHAT_MODEL, prompt: 'hi' },
  }));
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.type, 'service_unavailable', r.text);
  assert.equal(r.data.error.code, CHANNEL_NO_AVAILABLE_KEY_CODE, r.text);
  assert.equal(calls, 0);
  assertUnchanged(before, await snapshot(DB, tokenId));
});

await t('F2 pool face (chat): 503 keeps local type/message, gains channel:no_available_key', async () => {
  const { DB, env, key, tokenId } = await fixture({ channels: [poolChannel] });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetchSpy(() => relay(env, '/v1/chat/completions', {
    key, body: chatBody(),
  }));
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.type, 'service_unavailable', r.text);
  assert.equal(r.data.error.code, CHANNEL_NO_AVAILABLE_KEY_CODE, r.text);
  assert.match(r.data.error.message, /没有可用密钥/);
  assert.equal(calls, 0);
  assertUnchanged(before, await snapshot(DB, tokenId));
});

// ---------------------------------------------------------- cleanup order ---

await t('static: chat F1 gate sits after plugin/baseUrl faces and before unknown/echo, releasing first', () => {
  const src = readSrc('src/index.js');
  const gate = src.indexOf('isDistributorExhausted(rr.noChannel');
  assert.ok(gate > 0, 'chat F1 gate not found');
  const pluginAt = src.indexOf('if (out.pluginRouteFace)');
  const baseUrlAt = src.indexOf('if (out.baseUrlRejected)');
  const unknownAt = src.indexOf('if (out.localError || (rr.noChannel && !modelPriced))');
  const echoAt = src.indexOf('const echo = rr.noChannel || out.echo;');
  assert.ok(pluginAt > 0 && pluginAt < gate, 'gate must follow the Q6 plugin face');
  assert.ok(baseUrlAt > 0 && baseUrlAt < gate, 'gate must follow the baseUrlRejected face');
  assert.ok(unknownAt > gate, 'gate must precede the unknown-model face');
  assert.ok(echoAt > gate, 'gate must precede the echo face');
  const block = src.slice(gate, src.indexOf('unknown model', gate));
  const releaseAt = block.indexOf('await releaseReservation()');
  const rateAt = block.indexOf('await rateLease?.fail()');
  const returnAt = block.indexOf('return relayErrorEnvelope(face.message');
  assert.ok(releaseAt > 0 && rateAt > releaseAt && returnAt > rateAt,
    'failure cleanup (reservation + rate lease) must precede the 503 return');
});

// ------------------------------------------------------------------ report ---

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) {
  for (const [name, e] of failures) console.error(`FAIL ${name}\n  ${e?.stack || e}`);
  process.exit(1);
}
