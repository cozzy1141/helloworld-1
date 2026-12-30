// Unit tests for src/gemini.js (iteration 30) — Gemini native /v1beta path
// parsing, request validation, usage normalisation and billing wiring.
// Pure logic only; `node tests/test_gemini.mjs`.
import assert from 'node:assert/strict';
import {
  parseGeminiPath, normalizeGeminiRequest, geminiPromptTokens, geminiMaxOutputTokens,
  geminiCandidateCount, usageFromGeminiMetadata, hasGeminiUsage,
  usageFromGeminiResponse, geminiCandidateText, lastGeminiUserText,
  buildLocalGeminiResponse, buildGeminiStream, geminiApiRoot, geminiUpstreamUrl,
  geminiStatusName, geminiModelList, mergeGeminiUsageMetadata,
  GEMINI_CHANNEL_TYPE, MAX_GEMINI_CANDIDATES,
} from '../src/gemini.js';
import { reserveCompletionTokens, planReservation } from '../src/billing.js';
import { computeQuota, defaultPricingMaps } from '../src/model_pricing.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const body = (extra = {}) => ({
  contents: [{ role: 'user', parts: [{ text: 'hello gemini' }] }],
  ...extra,
});

console.log('== path parsing ==');
t('model list path', () => {
  assert.deepEqual(parseGeminiPath('/v1beta/models'), {
    ok: true, kind: 'list', model: '', action: '', stream: false,
  });
});
t('generateContent / streamGenerateContent actions', () => {
  const a = parseGeminiPath('/v1beta/models/gemini-2.5-pro:generateContent');
  assert.equal(a.kind, 'chat');
  assert.equal(a.model, 'gemini-2.5-pro');
  assert.equal(a.stream, false);
  const b = parseGeminiPath('/v1beta/models/gemini-2.5-pro:streamGenerateContent');
  assert.equal(b.kind, 'chat');
  assert.equal(b.stream, true);
});
t('models/ prefix and percent-encoded model names are normalised', () => {
  assert.equal(parseGeminiPath('/v1beta/models/models/gemini-2.5-flash:generateContent').model,
    'gemini-2.5-flash');
  assert.equal(parseGeminiPath('/v1beta/models/gemini-2.5-pro%2Dexp:generateContent').model,
    'gemini-2.5-pro-exp');
});
t('countTokens is recognised (upstream returns 404)', () => {
  const p = parseGeminiPath('/v1beta/models/gemini-2.5-pro:countTokens');
  assert.equal(p.ok, true);
  assert.equal(p.kind, 'count_tokens');
});
t('embedContent / predict are explicit unimplemented actions', () => {
  assert.equal(parseGeminiPath('/v1beta/models/gemini-embedding-001:embedContent').kind, 'unimplemented');
  assert.equal(parseGeminiPath('/v1beta/models/imagen-3.0:batchEmbedContents').kind, 'unimplemented');
});
t('missing action / unknown action / blank model -> 404', () => {
  assert.equal(parseGeminiPath('/v1beta/models/gemini-2.5-pro').ok, false);
  assert.equal(parseGeminiPath('/v1beta/models/gemini-2.5-pro:generateAnswer').status, 404);
  assert.equal(parseGeminiPath('/v1beta/models/:generateContent').ok, false);
  assert.equal(parseGeminiPath('/v1beta/other').status, 404);
});
t('whitespace / control chars in the model are rejected', () => {
  assert.equal(parseGeminiPath('/v1beta/models/gemini%202:generateContent').status, 400);
});

console.log('== request normalisation ==');
t('minimal request normalises', () => {
  const r = normalizeGeminiRequest(body(), { model: 'gemini-2.5-pro', action: 'generateContent' });
  assert.equal(r.ok, true);
  assert.equal(r.model, 'gemini-2.5-pro');
  assert.equal(r.stream, false);
  assert.equal(r.candidateCount, 1);
  assert.equal(r.maxOutputTokens, 0);
  assert.equal(r.promptTokens, 3); // ceil(12/4)
});
t('non-object / missing / empty contents are rejected', () => {
  for (const bad of [null, [], 'x', {}, { contents: [] }, { contents: 'x' }]) {
    assert.equal(normalizeGeminiRequest(bad, { model: 'm' }).ok, false);
  }
});
t('content roles and parts are validated', () => {
  assert.match(normalizeGeminiRequest({
    contents: [{ role: 'assistant', parts: [{ text: 'x' }] }],
  }, { model: 'm' }).message, /role/);
  assert.match(normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [] }],
  }, { model: 'm' }).message, /parts/);
  assert.match(normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{}] }],
  }, { model: 'm' }).message, /empty/);
  assert.match(normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ text: 5 }] }],
  }, { model: 'm' }).message, /text/);
});
t('inlineData requires mimeType and data; function calls require a name', () => {
  assert.match(normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ inlineData: { data: 'AA==' } }] }],
  }, { model: 'm' }).message, /mimeType/);
  assert.match(normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ functionCall: { args: {} } }] }],
  }, { model: 'm' }).message, /name/);
});
t('systemInstruction is part of the prompt estimate', () => {
  const r = normalizeGeminiRequest(body({
    systemInstruction: { parts: [{ text: '12345678' }] },
  }), { model: 'm' });
  assert.equal(r.ok, true);
  assert.equal(r.promptTokens, 5); // 3 + ceil(8/4)
});
t('generationConfig bounds', () => {
  const bad = [
    { maxOutputTokens: 0 },
    { maxOutputTokens: 2.5 },
    { candidateCount: 0 },
    { candidateCount: MAX_GEMINI_CANDIDATES + 1 },
    { temperature: 3 },
    { topP: 1.5 },
    { topK: 0 },
    { stopSequences: ['x', 1] },
    { thinkingConfig: { thinkingBudget: -2 } },
  ];
  for (const cfg of bad) {
    const r = normalizeGeminiRequest(body({ generationConfig: cfg }), { model: 'm' });
    assert.equal(r.ok, false, JSON.stringify(cfg));
  }
  const good = normalizeGeminiRequest(body({
    generationConfig: {
      maxOutputTokens: 512, candidateCount: 2, temperature: 0.2, topP: 0.9,
      stopSequences: ['END'], thinkingConfig: { thinkingBudget: -1, includeThoughts: true },
    },
  }), { model: 'm' });
  assert.equal(good.ok, true);
  assert.equal(good.maxOutputTokens, 512);
  assert.equal(good.candidateCount, 2);
});
t('tools / safetySettings shape is bounded', () => {
  assert.equal(normalizeGeminiRequest(body({
    tools: [{ functionDeclarations: [{ name: 'get_weather', parameters: { type: 'object' } }] }],
  }), { model: 'm' }).ok, true);
  assert.match(normalizeGeminiRequest(body({
    tools: [{ functionDeclarations: [{ parameters: {} }] }],
  }), { model: 'm' }).message, /name/);
  assert.match(normalizeGeminiRequest(body({ tools: 'x' }), { model: 'm' }).message, /tools/);
  assert.match(normalizeGeminiRequest(body({ safetySettings: ['x'] }), { model: 'm' }).message, /safetySettings/);
});
t('media parts use a fixed conservative estimate', () => {
  const r = normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [
      { text: '1234' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
    ] }],
  }, { model: 'm' });
  assert.equal(r.promptTokens, 1025);
});

console.log('== usage normalisation (upstream canonicalGeminiUsage) ==');
t('prompt + toolUse, candidates + thoughts, cached and total', () => {
  const u = usageFromGeminiMetadata({
    promptTokenCount: 100, toolUsePromptTokenCount: 7,
    candidatesTokenCount: 20, thoughtsTokenCount: 30,
    cachedContentTokenCount: 40, totalTokenCount: 157,
  });
  assert.equal(u.prompt_tokens, 107);
  assert.equal(u.completion_tokens, 50);
  assert.equal(u.total_tokens, 157);
  assert.equal(u.prompt_tokens_details.cached_tokens, 40);
  assert.equal(u.completion_tokens_details.reasoning_tokens, 30);
});
t('zero total is derived; completion is derived from total when missing', () => {
  assert.equal(usageFromGeminiMetadata({ promptTokenCount: 10, candidatesTokenCount: 5 }).total_tokens, 15);
  const u = usageFromGeminiMetadata({ promptTokenCount: 10, totalTokenCount: 40 });
  assert.equal(u.completion_tokens, 30);
  assert.equal(u.total_tokens, 40);
});
t('negative / non-numeric metadata clamps to zero', () => {
  const u = usageFromGeminiMetadata({ promptTokenCount: -1, candidatesTokenCount: 'x' });
  assert.equal(u.prompt_tokens, 0);
  assert.equal(u.completion_tokens, 0);
  assert.equal(u.total_tokens, 0);
});
t('hasGeminiUsage ignores all-zero metadata', () => {
  assert.equal(hasGeminiUsage({ promptTokenCount: 0 }), false);
  assert.equal(hasGeminiUsage({ promptTokenCount: 1 }), true);
  assert.equal(hasGeminiUsage(null), false);
});
t('missing usageMetadata falls back to request + output text', () => {
  const u = usageFromGeminiResponse({ candidates: [{ content: { parts: [{ text: '12345678' }] } }] },
    { fallbackPrompt: 3 });
  assert.equal(u.prompt_tokens, 3);
  assert.equal(u.completion_tokens, 2);
  assert.equal(u.total_tokens, 5);
});
t('thought parts are excluded from fallback output text', () => {
  const payload = { candidates: [{ content: { parts: [
    { text: 'visible' }, { text: 'hidden reasoning', thought: true },
  ] } }] };
  assert.equal(geminiCandidateText(payload), 'visible');
  assert.equal(geminiCandidateText(payload, { includeThoughts: true }), 'visiblehidden reasoning');
});
t('last user text ignores model turns and function-only contents', () => {
  assert.equal(lastGeminiUserText({ contents: [
    { role: 'user', parts: [{ text: 'first' }] },
    { role: 'model', parts: [{ text: 'answer' }] },
    { role: 'user', parts: [{ text: 'second' }] },
  ] }), 'second');
  assert.equal(lastGeminiUserText({ contents: [{ role: 'user', parts: [{}] }] }), '');
});

console.log('== stream usage merge (upstream MergeGeminiUsageMetadataNonZero) ==');
t('later frames that omit prompt tokens do not erase them', () => {
  const first = { promptTokenCount: 12, cachedContentTokenCount: 5 };
  const last = { candidatesTokenCount: 9, thoughtsTokenCount: 3, totalTokenCount: 24 };
  const merged = mergeGeminiUsageMetadata(first, last);
  assert.equal(merged.promptTokenCount, 12);
  assert.equal(merged.cachedContentTokenCount, 5);
  assert.equal(merged.candidatesTokenCount, 9);
  assert.equal(merged.thoughtsTokenCount, 3);
  assert.equal(merged.totalTokenCount, 24);
  const u = usageFromGeminiMetadata(merged);
  assert.equal(u.prompt_tokens, 12);
  assert.equal(u.completion_tokens, 12);
  assert.equal(u.prompt_tokens_details.cached_tokens, 5);
  assert.equal(u.completion_tokens_details.reasoning_tokens, 3);
});
t('a candidates frame owns thoughts (zero clears a stale value)', () => {
  const merged = mergeGeminiUsageMetadata(
    { promptTokenCount: 4, thoughtsTokenCount: 8 },
    { candidatesTokenCount: 2, thoughtsTokenCount: 0 },
  );
  assert.equal(merged.thoughtsTokenCount, 0);
  assert.equal(merged.candidatesTokenCount, 2);
});
t('a thoughts-only frame keeps the previous candidates count', () => {
  const merged = mergeGeminiUsageMetadata(
    { promptTokenCount: 4, candidatesTokenCount: 6 },
    { thoughtsTokenCount: 2 },
  );
  assert.equal(merged.candidatesTokenCount, 6);
  assert.equal(merged.thoughtsTokenCount, 2);
});
t('total never falls below the merged component sum', () => {
  const merged = mergeGeminiUsageMetadata(
    { promptTokenCount: 10, totalTokenCount: 10 },
    { candidatesTokenCount: 5 },
  );
  assert.equal(merged.totalTokenCount, 15);
});
t('missing / zero snapshots are tolerated', () => {
  assert.equal(mergeGeminiUsageMetadata(null, null), null);
  assert.deepEqual(mergeGeminiUsageMetadata(null, { promptTokenCount: 3 }).promptTokenCount, 3);
  assert.equal(mergeGeminiUsageMetadata({ promptTokenCount: 3 }, null).promptTokenCount, 3);
  assert.equal(hasGeminiUsage(mergeGeminiUsageMetadata(null, { promptTokenCount: 0 })), false);
});

console.log('== model catalogue envelope ==');
t('gemini model list uses upstream controller.ListModels(Gemini) shape', () => {
  assert.deepEqual(geminiModelList(['gemini-2.5-pro']) , {
    models: [{ name: 'gemini-2.5-pro', displayName: 'gemini-2.5-pro' }], nextPageToken: null,
  });
  assert.deepEqual(geminiModelList([]), { models: [], nextPageToken: null });
  assert.deepEqual(geminiModelList(undefined), { models: [], nextPageToken: null });
});

console.log('== local echo + SSE ==');
t('local echo honours candidateCount and reports usageMetadata', () => {
  const r = buildLocalGeminiResponse({
    model: 'gemini-2.5-pro', text: 'hello', promptTokens: 3, candidateCount: 2,
  });
  assert.equal(r.candidates.length, 2);
  assert.equal(r.candidates[1].index, 1);
  assert.equal(r.candidates[0].content.role, 'model');
  assert.equal(r.candidates[0].finishReason, 'STOP');
  assert.equal(r.usageMetadata.promptTokenCount, 3);
  // ceil(5/4)=2 per candidate
  assert.equal(r.usageMetadata.candidatesTokenCount, 4);
  assert.equal(r.usageMetadata.totalTokenCount, 7);
});
await ta('SSE stream carries role, text, finishReason and usageMetadata', async () => {
  const stream = buildGeminiStream({
    model: 'gemini-2.5-pro', text: 'hello world', promptTokens: 3,
    candidateCount: 1,
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 3, totalTokenCount: 6 },
  });
  const raw = await new Response(stream).text();
  const frames = raw.split('\n\n').filter(Boolean).map((line) => JSON.parse(line.slice(6)));
  assert.equal(frames[0].candidates[0].content.role, 'model');
  assert.ok(frames.some((f) => f.candidates?.[0]?.content?.parts?.[0]?.text === 'hello wo'));
  const last = frames[frames.length - 1];
  assert.equal(last.candidates[0].finishReason, 'STOP');
  assert.equal(last.usageMetadata.totalTokenCount, 6);
  assert.equal(raw.includes('[DONE]'), false);
});

console.log('== upstream URL ==');
t('base URL version is never duplicated', () => {
  assert.equal(geminiApiRoot('https://example.com'), 'https://example.com/v1beta');
  assert.equal(geminiApiRoot('https://example.com/'), 'https://example.com/v1beta');
  assert.equal(geminiApiRoot('https://example.com/v1beta/'), 'https://example.com/v1beta');
  assert.equal(geminiApiRoot(''), '');
});
t('model path is percent-encoded per segment; alt=sse only when streaming', () => {
  assert.equal(geminiUpstreamUrl('https://g.test', 'gemini-2.5-pro', 'generateContent'),
    'https://g.test/v1beta/models/gemini-2.5-pro:generateContent');
  assert.equal(geminiUpstreamUrl('https://g.test/v1beta', 'gemini-2.5-pro', 'streamGenerateContent', true),
    'https://g.test/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
  assert.equal(geminiUpstreamUrl('https://g.test', 'tunedModels/a b', 'generateContent'),
    'https://g.test/v1beta/tunedModels/a%20b:generateContent');
});

console.log('== billing wiring ==');
t('generationConfig.maxOutputTokens reserves completion budget', () => {
  assert.equal(reserveCompletionTokens({ generationConfig: { maxOutputTokens: 123 } }), 123);
  assert.equal(reserveCompletionTokens({ generationConfig: { maxOutputTokens: 0 } }), 0);
  assert.equal(reserveCompletionTokens({ max_tokens: 10, generationConfig: { maxOutputTokens: 99 } }), 10);
});
t('Gemini reservation uses the Gemini model ratio + completion ratio', () => {
  const cfg = { maps: defaultPricingMaps() };
  const plan = planReservation({
    model: 'gemini-2.5-pro',
    body: { contents: [{ role: 'user', parts: [{ text: '12345678' }] }],
      generationConfig: { maxOutputTokens: 100 } },
    cfg,
  });
  // The reservation itself serialises the whole body; just prove the explicit
  // maxOutputTokens is what drove a non-zero completion hold.
  assert.ok(plan.completion_tokens === 100, String(plan.completion_tokens));
  assert.ok(plan.quota > computeQuota({ model: 'gemini-2.5-pro',
    usage: { prompt_tokens: plan.prompt_tokens, completion_tokens: 0 }, cfg }).quota);
});
t('Gemini usage quotes the upstream oracle: 100/40 cached/50 out = 313', () => {
  const cfg = { maps: defaultPricingMaps() };
  const u = usageFromGeminiMetadata({
    promptTokenCount: 100, cachedContentTokenCount: 40,
    candidatesTokenCount: 20, thoughtsTokenCount: 30, totalTokenCount: 150,
  });
  const q = computeQuota({ model: 'gemini-2.5-pro', usage: u, cfg });
  // base 60*0.625 + cached 40*0.625*1 + completion 50*0.625*8 = 312.5 -> 313
  assert.equal(q.quota, 313);
  assert.equal(q.usage.completion, 50);
  assert.equal(q.usage.reasoning, 30);
});
t('Gemini channel type matches upstream constant 24', () => {
  assert.equal(GEMINI_CHANNEL_TYPE, 24);
  assert.equal(geminiStatusName(429), 'RESOURCE_EXHAUSTED');
  assert.equal(geminiStatusName(404), 'NOT_FOUND');
  assert.equal(geminiStatusName(502), 'INTERNAL');
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
