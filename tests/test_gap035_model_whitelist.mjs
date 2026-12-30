// GAP-035 acceptance — unify token model whitelist enforcement.
//
// Before this gap the six single-protocol relays (embeddings, moderations,
// rerank, image edits, images, audio) each used a raw
// `token.model_limits.split(',').includes(model)`, while chat/anthropic/responses
// already went through `tokenModelAllowsModel`. That made the same token admit
// different models depending on the protocol: padded lists never matched the
// second entry, `-thinking`/`@thinking:on` variants were rejected, and wildcard
// entries only worked on some paths.
//
// This suite pins both halves of the fix:
//   1. static wiring — no bare split survives and all six handlers call the
//      shared matcher;
//   2. matching semantics — every name shape the six relays can now receive.
//
// usage: node tests/test_gap035_model_whitelist.mjs

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tokenModelAllowsModel } from '../src/model_limit.js';
import * as db from '../src/db.js';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { routeMjRequest } from '../src/relay/mjproxy.js';

let pass = 0, fail = 0;
const failures = [];
function t(name, fn) {
  try { fn(); pass++; console.log(`ok ${pass + fail} - ${name}`); }
  catch (e) { fail++; failures.push([name, e]); console.log(`not ok ${pass + fail} - ${name}\n  ${e?.message || e}`); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log(`ok ${pass + fail} - ${name}`); }
  catch (e) { fail++; failures.push([name, e]); console.log(`not ok ${pass + fail} - ${name}\n  ${e?.message || e}`); }
}

const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
// Comments quote the retired split() implementation as documentation; only
// executable code is relevant to the wiring assertion. Line-based filtering
// avoids treating path globs such as `/v1/*` as the start of a block comment.
const codeOnly = (text) => text.split('\n').filter((line) => {
  const t = line.trim();
  return !t.startsWith('//') && !t.startsWith('/*') && !t.startsWith('*');
}).join('\n');

console.log('== static wiring ==');

t('no bare model_limits.split() survives in index.js', () => {
  assert.equal(src.match(/model_limits\.split\s*\(/g), null);
  // Guard the exact legacy shape too: the old check always paired split() with
  // includes(model), so a match here would mean a partially reverted relay.
  assert.equal(src.match(/\.split\(','\)\.includes\(model\)/g), null);
});

t('all six single-protocol handlers call the shared matcher', () => {
  const handlers = ['handleEmbeddings', 'handleModerations', 'handleRerank', 'handleImageEdits', 'handleImages', 'handleAudio'];
  for (const handler of handlers) {
    const start = src.indexOf(`async function ${handler}(`);
    assert.ok(start > 0, `${handler} not found`);
    const rest = src.slice(start + 10);
    const nextRelay = rest.search(/\nasync function handle(?:V1|AnthropicMessages|ToolProxy|Responses|Completions|Embeddings|Moderations|Rerank|ImageEdits|Images|Audio|Gemini|Token|User|Option)/);
    const body = nextRelay > 0 ? rest.slice(0, nextRelay) : rest;
    assert.match(body, /tokenModelAllowsModel\(token\.model_limits, model\)/, `${handler} still has a raw check`);
  }
});

t('every relay entry point (13 call sites) goes through the matcher', () => {
  const callSites = src.match(/!tokenModelAllowsModel\(token\.model_limits, model\)/g) || [];
  assert.ok(callSites.length >= 13, `expected >= 13 call sites, found ${callSites.length}`);
  // The old code denied with permission_error; the unified paths keep the same
  // status/code contract so clients do not see a behavioural change.
  assert.ok(src.includes("'permission_error'"), 'permission_error code preserved');
});

console.log('== non-primary relay entry points ==');

t('no executable model_limits.split() remains anywhere in src/', () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(root);
  const offenders = files.filter((f) => /model_limits\s*\.\s*split\s*\(/.test(codeOnly(readFileSync(f, 'utf8'))));
  assert.deepEqual(offenders.map((f) => f.slice(root.length)), [], 'a relay reintroduced the retired raw split()');
});

t('task relays (service + protocol engine) call the shared matcher', () => {
  for (const file of ['src/tasks/service.js', 'src/tasks/protocol_engine.js']) {
    const code = codeOnly(readSrc(file));
    assert.match(code, /import\s*\{[^}]*tokenModelAllowsModel[^}]*\}\s*from\s*['"]\.\.\/model_limit\.js['"]/, file);
    assert.match(code, /tokenModelAllowsModel\(token\.model_limits, model\)/, `${file} lost the whitelist gate`);
  }
  // Every submit path must go through one of those two gated engines.
  for (const file of ['src/tasks/http.js', 'src/tasks/http_gap003.js', 'src/tasks/routes_gap003.js']) {
    const code = codeOnly(readSrc(file));
    assert.match(code, /submitTask|submitTaskProtocol/, `${file} bypasses the gated submit engines`);
    assert.match(code, /token:\s*rc\.token/, `${file} does not pass the token to the gated engine`);
  }
});

t('realtime / Responses WebSockets delegate to the shared matcher', () => {
  for (const file of ['src/realtime_ws.js', 'src/responses_ws.js']) {
    const code = codeOnly(readSrc(file));
    assert.match(code, /import\s*\{[^}]*tokenModelAllowsModel[^}]*\}\s*from\s*['"]\.\/model_limit\.js['"]/, file);
    assert.match(code, /tokenAllowsModel:\s*\(\.\.\.args\)\s*=>\s*tokenModelAllowsModel\(\.\.\.args\)/, `${file} alias drifted`);
    assert.match(code, /tokenAllowsModel\(token\??\.model_limits,/, `${file} does not enforce the token whitelist`);
  }
});

t('MJ relay gates all three model-bearing /mj/* entry points', () => {
  const mj = codeOnly(readSrc('src/relay/mjproxy.js'));
  assert.match(mj, /import\s*\{[^}]*tokenModelAllowsModel[^}]*\}\s*from\s*['"]\.\.\/model_limit\.js['"]/);
  for (const fn of ['handleSubmit', 'handleSwap', 'handleUpload']) {
    const start = mj.indexOf(`async function ${fn}(`);
    assert.ok(start > 0, `${fn} not found`);
    const next = mj.indexOf('\nasync function ', start + 10);
    const body = next > 0 ? mj.slice(start, next) : mj.slice(start);
    const gate = body.indexOf('tokenAllowsMjModel(');
    const select = body.indexOf('selectChannel(');
    assert.ok(gate > 0, `${fn} has no model whitelist gate`);
    assert.ok(select > gate, `${fn} selects a channel before checking the whitelist`);
  }
  assert.equal((mj.match(/tokenModelAllowsModel\(effectiveModelLimits\(token\), modelName\)/g) || []).length, 1,
    'MJ must reuse the shared matcher + GAP-034 flag helper');
});

t('8 simple relay modules receive deniesModel from index.js (no local matcher)', () => {
  const modules = ['completions.js', 'edits.js', 'embeddings.js', 'moderations.js', 'rerank.js', 'images.js', 'audio.js'];
  for (const file of modules) {
    const code = codeOnly(readSrc(`src/relay/${file}`));
    assert.match(code, /deniesModel\(model\)/, `${file} lost the injected gate`);
    assert.doesNotMatch(code, /tokenModelAllowsModel/, `${file} grew a second matcher`);
  }
  const index = codeOnly(src);
  assert.equal((index.match(/deniesModel:\s*\(model\)\s*=>\s*!tokenModelAllowsModel\(token\.model_limits, model\)/g) || []).length, 8);
});

t('model-discovery entries and the Playground virtual token stay consistent', () => {
  const index = codeOnly(src);
  assert.equal((index.match(/allModels\.filter\(\(m\)\s*=>\s*tokenModelAllowsModel\(token\.model_limits, m\)\)/g) || []).length, 3,
    '/v1/models, /v1beta/openai/models and /v1/models/{model} must use the shared matcher');
  const pg = codeOnly(readSrc('src/playground.js'));
  assert.match(pg, /model_limits:\s*''/, 'Playground virtual token must stay unrestricted');
  assert.match(index, /relayChat:\s*\(req, auth\)\s*=>\s*handleV1\(/, 'Playground must delegate to the gated /v1 relay');
});

console.log('== matching semantics ==');

const allow = (limits, model) => tokenModelAllowsModel(limits, model);

t('empty configuration is unrestricted', () => assert.equal(allow('', 'anything'), true));
t('null configuration is unrestricted', () => assert.equal(allow(null, 'anything'), true));
t('undefined configuration is unrestricted', () => assert.equal(allow(undefined, 'anything'), true));
t('whitespace-only configuration denies everything (fail closed)', () => assert.equal(allow('  ', 'gpt-4o'), false));
t('a comma-only configuration denies everything', () => assert.equal(allow(',', 'gpt-4o'), false));

t('exact entry allows the model', () => assert.equal(allow('gpt-4o', 'gpt-4o'), true));
t('unlisted model is denied', () => assert.equal(allow('gpt-4o', 'gpt-4o-mini'), false));
t('padded list matches its second entry (old split() bug)', () => assert.equal(allow('gpt-4o, gpt-4o-mini', 'gpt-4o-mini'), true));
t('duplicate entries are harmless', () => assert.equal(allow('gpt-4o,gpt-4o', 'gpt-4o'), true));
t('entry order does not matter', () => assert.equal(allow('gpt-4o-mini,gpt-4o', 'gpt-4o'), true));
t('matching is case-sensitive like upstream map keys', () => assert.equal(allow('GPT-4o', 'gpt-4o'), false));
t('empty model name is denied', () => assert.equal(allow('gpt-4o', ''), false));
t('non-string model is denied', () => assert.equal(allow('gpt-4o', 5), false));

t('a * inside an entry is literal, not a glob', () => assert.equal(allow('gpt-4o-*', 'gpt-4o-mini'), false));

t('claude -thinking alias folds to the base entry', () => assert.equal(allow('claude-3-7-sonnet', 'claude-3-7-sonnet-thinking'), true));
t('gemini -thinking alias folds to the base entry', () => assert.equal(allow('gemini-2.5-pro', 'gemini-2.5-pro-thinking'), true));
t('non-claude/gemini -thinking names stay verbatim', () => assert.equal(allow('o1', 'o1-thinking'), false));

t('@thinking:on modifier is stripped', () => assert.equal(allow('qwen3-max', 'qwen3-max@thinking:on'), true));
t('a chain of @ modifiers is stripped', () => assert.equal(allow('qwen3-max', 'qwen3-max@thinking:on@temperature:0.2'), true));
t('unknown @ modifiers fail closed', () => assert.equal(allow('opaque', 'opaque@sha256:deadbeef'), false));
t('an entry carrying an unknown @ tail matches verbatim', () => assert.equal(allow('opaque@sha256:deadbeef', 'opaque@sha256:deadbeef'), true));

t('gemini thinking-budget suffix folds to the wildcard entry', () => assert.equal(allow('gemini-2.5-flash-thinking-*', 'gemini-2.5-flash-thinking-8192'), true));
t('gemini-2.5-flash-8b is not folded into the flash wildcard', () => assert.equal(allow('gemini-2.5-flash-*', 'gemini-2.5-flash-8b-thinking-8192'), false));
t('gpt-4o gizmo suffix folds to the gizmo wildcard', () => assert.equal(allow('gpt-4o-gizmo-*', 'gpt-4o-gizmo-abc'), true));
t('gpt-4 gizmo suffix folds to the gizmo wildcard', () => assert.equal(allow('gpt-4-gizmo-*', 'gpt-4-gizmo-xyz'), true));
t('gizmo wildcard does not admit the bare base model', () => assert.equal(allow('gpt-4o-gizmo-*', 'gpt-4o'), false));

t('surrounding whitespace on the request model is trimmed', () => assert.equal(allow('gpt-4o', ' gpt-4o '), true));
t('newlines around later entries are trimmed', () => assert.equal(allow('gpt-4o\n,gpt-4o-mini', 'gpt-4o-mini'), true));
t('trailing comma does not break the entry', () => assert.equal(allow('gpt-4o,', 'gpt-4o'), true));
t('alias and modifier combine (claude base + @thinking)', () => assert.equal(allow('claude-3-7-sonnet', 'claude-3-7-sonnet@thinking:on'), true));

t('non-string configuration fails closed', () => assert.equal(allow(['gpt-4o'], 'gpt-4o'), false));
t('numeric configuration fails closed', () => assert.equal(allow(0, 'gpt-4o'), false));
t('an entry that itself carries a modifier matches verbatim', () => assert.equal(allow('qwen3-max@thinking:on', 'qwen3-max@thinking:on'), true));

console.log('== /mj/* relay whitelist (live module, in-memory D1) ==');

const MJ_SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
async function mjWorld(limits, enabled = true) {
  const DB = createFakeD1();
  DB._exec(MJ_SCHEMA);
  const user = await db.createUser(DB, { username: 'gap035-mj', password_hash: 'x', quota: 10000000 });
  const { record, key } = await db.createToken(DB, user.id, {
    name: 'gap035', remain_quota: -1, unlimited_quota: true, model_limits: limits, allow_ips: '',
  });
  DB.prepare('UPDATE tokens SET model_limits_enabled = ? WHERE id = ?').bind(enabled ? 1 : 0, record.id).run();
  await db.createChannel(DB, {
    name: 'mj-channel', type: 2, key: 'mj-upstream-key', base_url: 'https://mj.test',
    models: '', group_name: 'default', weight: 1, priority: 0, status: 1,
    model_mapping: '', remark: '',
  });
  const calls = [];
  const deps = {
    fetch: async (rawUrl) => {
      calls.push(String(rawUrl));
      return new Response(JSON.stringify({ code: 1, description: 'OK', result: `task-${calls.length}` }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    },
  };
  const env = { DB, SSRF_ALLOW_PRIVATE_IP: 'false' };
  const call = (path, body) => routeMjRequest(new Request(`https://gw.test${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), env, {}, { deps, requestId: 'gap035' });
  return { call, calls };
}

await ta('MJ /submit/imagine: padded second entry is admitted (old split() would 403)', async () => {
  const h = await mjWorld('mj_imagine, swap_face, mj_upload');
  const res = await h.call('/mj/submit/imagine', { prompt: 'cat' });
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  assert.equal(h.calls.length, 1, 'allowed action must reach the upstream');
});

await ta('MJ /submit/describe: unlisted action is denied before upstream or quota', async () => {
  const h = await mjWorld('mj_imagine, swap_face, mj_upload');
  const res = await h.call('/mj/submit/describe', { prompt: 'cat' });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.description, 'model not allowed for this token');
  assert.equal(h.calls.length, 0, 'forbidden action must never dial the provider');
});

await ta('MJ /insight-face/swap and /submit/upload-discord-images use the same gate', async () => {
  const h = await mjWorld('mj_imagine, swap_face, mj_upload');
  const swap = await h.call('/mj/insight-face/swap', { sourceBase64: 'a', targetBase64: 'b' });
  assert.equal(swap.status, 200, JSON.stringify(await swap.json()));
  const upload = await h.call('/mj/submit/upload-discord-images', { images: ['https://cdn.test/a.png'] });
  assert.equal(upload.status, 200, JSON.stringify(await upload.json()));
  assert.equal(h.calls.length, 2);
});

await ta('MJ blank-only whitelist fails closed on all three entry points', async () => {
  const h = await mjWorld(' , ');
  for (const [path, body] of [
    ['/mj/submit/imagine', { prompt: 'cat' }],
    ['/mj/insight-face/swap', { sourceBase64: 'a', targetBase64: 'b' }],
    ['/mj/submit/upload-discord-images', { images: ['https://cdn.test/a.png'] }],
  ]) {
    const res = await h.call(path, body);
    assert.equal(res.status, 403, path);
  }
  assert.equal(h.calls.length, 0);
});

await ta('MJ respects model_limits_enabled=0 with a stale list (upstream flag parity)', async () => {
  const h = await mjWorld('mj_imagine', false);
  const res = await h.call('/mj/submit/imagine', { prompt: 'cat' });
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  assert.equal(h.calls.length, 1);
});

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) {
  for (const [name, e] of failures) console.error(`\n${name}\n${e?.stack || e}`);
  process.exit(1);
}
