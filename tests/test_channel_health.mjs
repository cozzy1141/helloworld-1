// Unit tests for iteration 23 channel health: connectivity probe + balance.
// Pure logic only (no Worker, no network); `node tests/test_channel_health.mjs`.
//
// Upstream references:
//   controller/channel-test.go    — probe request shape / auto disable+enable
//   controller/channel-billing.go — OpenAI-compatible balance math
//   setting/operation_setting     — default disable status codes & keywords
import assert from 'node:assert/strict';
import {
  normalizeBaseUrl, resolveTestEndpoint, pickTestModel, buildChannelTestRequest,
  extractUpstreamError, validateTestPayload, summarizeTestResult,
  parseStatusCodeRanges, statusMatchesRanges, parseKeywordList, shouldAutoDisable,
  shouldAutoEnable, parseBooleanFlag,
  supportsBalanceQuery, balanceDateRange, buildBalanceRequests,
  parseSubscriptionLimit, parseUsageCents, computeBalanceUsd, summarizeBalance,
  CHANNEL_STATUS_ENABLED, CHANNEL_STATUS_AUTO_DISABLED,
  TEST_MAX_TOKENS, ANTHROPIC_VERSION, DEFAULT_AUTO_DISABLE_STATUS_CODES,
  DEFAULT_AUTO_DISABLE_KEYWORDS, MAX_TEST_CHANNELS, MAX_BALANCE_CHANNELS,
} from '../src/channel_health.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const goodChannel = {
  id: 7, type: 1, key: 'sk-test-key', base_url: 'https://api.example.com',
  models: 'gpt-4o-mini,gpt-4o', test_model: '',
};
const anthropicChannel = {
  id: 8, type: 14, key: 'sk-ant-key', base_url: 'https://api.anthropic.com/',
  models: 'claude-sonnet-4-20250514',
};

console.log('== normalizeBaseUrl ==');
t('empty / whitespace base_url is a local error', () => {
  assert.match(normalizeBaseUrl('').error, /base_url/);
  assert.match(normalizeBaseUrl('   ').error, /base_url/);
  assert.match(normalizeBaseUrl(undefined).error, /base_url/);
});
t('rejects non-http protocols (no file:/javascript: fetches)', () => {
  assert.match(normalizeBaseUrl('file:///etc/passwd').error, /http/);
  assert.match(normalizeBaseUrl('javascript:alert(1)').error, /http|URL|合法/);
  assert.match(normalizeBaseUrl('ftp://host/x').error, /http/);
});
t('rejects embedded credentials and query/hash', () => {
  assert.match(normalizeBaseUrl('https://user:pass@host/v1').error, /账号密码/);
  assert.match(normalizeBaseUrl('https://host/v1?x=1').error, /查询串/);
  assert.match(normalizeBaseUrl('https://host/v1#frag').error, /锚点/);
});
t('normalizes trailing slashes but keeps the path verbatim', () => {
  assert.equal(normalizeBaseUrl('https://api.example.com/').base, 'https://api.example.com');
  assert.equal(normalizeBaseUrl('  https://api.example.com/v1//  ').base, 'https://api.example.com/v1');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:8799').base, 'http://127.0.0.1:8799');
});
t('rejects a malformed URL', () => {
  assert.match(normalizeBaseUrl('not a url').error, /合法/);
});

console.log('== resolveTestEndpoint ==');
t('explicit endpoint wins and is aliased', () => {
  assert.equal(resolveTestEndpoint(goodChannel, 'anthropic').endpoint, 'anthropic');
  assert.equal(resolveTestEndpoint(goodChannel, 'claude').endpoint, 'anthropic');
  assert.equal(resolveTestEndpoint(goodChannel, 'responses').endpoint, 'responses');
  assert.equal(resolveTestEndpoint(goodChannel, 'OpenAI').endpoint, 'openai');
});
t('unknown endpoint is rejected', () => {
  assert.match(resolveTestEndpoint(goodChannel, 'sora').error, /endpoint/);
});
t('gemini endpoint and channel type 24 are supported (iteration 36)', () => {
  assert.equal(resolveTestEndpoint(goodChannel, 'gemini').endpoint, 'gemini');
  assert.equal(resolveTestEndpoint(goodChannel, 'generateContent').endpoint, 'gemini');
  assert.equal(resolveTestEndpoint({ type: 24 }, '').endpoint, 'gemini');
  const req = buildChannelTestRequest(
    { type: 24, base_url: 'https://generativelanguage.googleapis.com', key: 'gk', models: 'gemini-2.5-pro' },
  );
  assert.equal(
    req.url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
  );
  assert.equal(req.init.headers['x-goog-api-key'], 'gk');
  assert.equal(req.init.headers.authorization, undefined);
  const body = JSON.parse(req.init.body);
  assert.equal(body.model, undefined);
  assert.equal(body.generationConfig.maxOutputTokens, 16);
  assert.deepEqual(validateTestPayload({ candidates: [{ content: {} }] }, 'gemini'), { ok: true, message: '' });
  assert.equal(validateTestPayload({ promptFeedback: {} }, 'gemini').ok, false);
});
t('channel type 14 defaults to anthropic, everything else openai', () => {
  assert.equal(resolveTestEndpoint(anthropicChannel, '').endpoint, 'anthropic');
  assert.equal(resolveTestEndpoint({ type: 1 }, undefined).endpoint, 'openai');
  assert.equal(resolveTestEndpoint({}, null).endpoint, 'openai');
});

console.log('== pickTestModel ==');
t('requested model wins, then channel.test_model, then first of models', () => {
  assert.equal(pickTestModel(goodChannel, 'custom').model, 'custom');
  assert.equal(pickTestModel({ ...goodChannel, test_model: 'stored' }, '').model, 'stored');
  assert.equal(pickTestModel(goodChannel, '').model, 'gpt-4o-mini');
});
t('channel without any model is a clear local error', () => {
  assert.match(pickTestModel({ models: '' }, '').error, /models/);
});
t('model names with whitespace / control chars / overlong are rejected', () => {
  assert.match(pickTestModel(goodChannel, 'a b').error, /不合法/);
  assert.match(pickTestModel(goodChannel, 'a\nb').error, /不合法/);
  assert.match(pickTestModel(goodChannel, 'm'.repeat(101)).error, /过长/);
});

console.log('== buildChannelTestRequest ==');
t('openai probe mirrors the relay URL and body', () => {
  const spec = buildChannelTestRequest(goodChannel, {});
  assert.equal(spec.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(spec.init.method, 'POST');
  assert.equal(spec.init.headers.authorization, 'Bearer sk-test-key');
  const body = JSON.parse(spec.init.body);
  assert.equal(body.model, 'gpt-4o-mini');
  assert.equal(body.max_tokens, TEST_MAX_TOKENS);
  assert.equal(body.stream, false);
  assert.equal(body.messages[0].role, 'user');
});
t('anthropic probe uses x-api-key + anthropic-version and never bearer', () => {
  const spec = buildChannelTestRequest(anthropicChannel, {});
  assert.equal(spec.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(spec.endpoint, 'anthropic');
  assert.equal(spec.init.headers['x-api-key'], 'sk-ant-key');
  assert.equal(spec.init.headers['anthropic-version'], ANTHROPIC_VERSION);
  assert.equal(spec.init.headers.authorization, undefined);
  const body = JSON.parse(spec.init.body);
  assert.equal(body.max_tokens, TEST_MAX_TOKENS);
  assert.equal(body.messages[0].content, 'hi');
});
t('responses probe targets /v1/responses with input', () => {
  const spec = buildChannelTestRequest(goodChannel, { endpoint: 'responses', model: 'gpt-4o' });
  assert.equal(spec.url, 'https://api.example.com/v1/responses');
  const body = JSON.parse(spec.init.body);
  assert.equal(body.model, 'gpt-4o');
  assert.equal(body.input, 'hi');
  assert.equal(body.max_output_tokens, TEST_MAX_TOKENS);
});
t('empty channel key sends no auth header (keyless proxy)', () => {
  const spec = buildChannelTestRequest({ ...goodChannel, key: '' }, {});
  assert.equal(spec.init.headers.authorization, undefined);
});
t('base_url errors propagate instead of throwing', () => {
  assert.match(buildChannelTestRequest({ ...goodChannel, base_url: '' }, {}).error, /base_url/);
});

console.log('== extractUpstreamError ==');
t('reads every common error envelope', () => {
  assert.equal(extractUpstreamError('{"error":{"message":"bad key"}}'), 'bad key');
  assert.equal(extractUpstreamError('{"error":"plain"}'), 'plain');
  assert.equal(extractUpstreamError('{"message":"m"}'), 'm');
  assert.equal(extractUpstreamError('{"msg":"one-api"}'), 'one-api');
  assert.equal(extractUpstreamError('<html>502 Bad Gateway</html>'), '<html>502 Bad Gateway</html>');
  assert.equal(extractUpstreamError(''), '');
});

console.log('== validateTestPayload ==');
t('accepts the three protocol success shapes', () => {
  assert.equal(validateTestPayload({ choices: [{ index: 0 }] }, 'openai').ok, true);
  assert.equal(validateTestPayload({ type: 'message', content: [] }, 'anthropic').ok, true);
  assert.equal(validateTestPayload({ object: 'response', output: [] }, 'responses').ok, true);
});
t('rejects empty choice arrays / wrong protocol shapes', () => {
  assert.equal(validateTestPayload({ choices: [] }, 'openai').ok, false);
  assert.equal(validateTestPayload({ content: [] }, 'openai').ok, false);
  assert.equal(validateTestPayload({ object: 'response' }, 'openai').ok, false);
  assert.equal(validateTestPayload(null, 'openai').ok, false);
  assert.equal(validateTestPayload([1, 2], 'openai').ok, false);
});
t('an error envelope inside HTTP 200 still fails', () => {
  const v = validateTestPayload({ error: { message: 'quota exceeded' } }, 'openai');
  assert.equal(v.ok, false);
  assert.match(v.message, /quota exceeded/);
});

console.log('== summarizeTestResult ==');
t('status 0 (fetch threw) is a local network failure with latency', () => {
  const r = summarizeTestResult({ status: 0, body: '', latencyMs: 12.6, endpoint: 'openai' });
  assert.equal(r.ok, false);
  assert.equal(r.http_status, 0);
  assert.equal(r.response_time_ms, 13);
  assert.match(r.message, /无法连接/);
});
t('non-2xx carries the upstream error text', () => {
  const r = summarizeTestResult({
    status: 401, body: '{"error":{"message":"Incorrect API key provided"}}',
    latencyMs: 40, endpoint: 'openai',
  });
  assert.equal(r.ok, false);
  assert.equal(r.http_status, 401);
  assert.match(r.message, /HTTP 401/);
  assert.match(r.message, /Incorrect API key/);
});
t('2xx + valid payload passes', () => {
  const r = summarizeTestResult({
    status: 200, body: '{"choices":[{"index":0}]}', latencyMs: 88, endpoint: 'openai',
  });
  assert.deepEqual(r, { ok: true, http_status: 200, response_time_ms: 88, message: '' });
});
t('2xx + non-JSON body fails (HTML gateway)', () => {
  const r = summarizeTestResult({ status: 200, body: '<html>ok</html>', latencyMs: 5, endpoint: 'openai' });
  assert.equal(r.ok, false);
  assert.match(r.message, /非 JSON/);
});
t('error messages are capped', () => {
  const r = summarizeTestResult({
    status: 500, body: JSON.stringify({ error: { message: 'x'.repeat(2000) } }),
    latencyMs: 1, endpoint: 'openai',
  });
  assert.ok(r.message.length < 340, String(r.message.length));
});

console.log('== auto disable / enable (upstream ShouldDisableChannel) ==');
t('default ranges come from upstream (401 only)', () => {
  assert.deepEqual(parseStatusCodeRanges(DEFAULT_AUTO_DISABLE_STATUS_CODES), [[401, 401]]);
  const ranges = parseStatusCodeRanges('401, 403,500-599');
  assert.deepEqual(ranges, [[401, 401], [403, 403], [500, 599]]);
  assert.equal(statusMatchesRanges(550, ranges), true);
  assert.equal(statusMatchesRanges(404, ranges), false);
  assert.equal(statusMatchesRanges(0, ranges), false);
});
t('ignores malformed, inverted and non-3-digit entries', () => {
  assert.deepEqual(parseStatusCodeRanges('abc,,600-500, 99, 099'), [[99, 99]]);
  assert.deepEqual(parseStatusCodeRanges(''), []);
  assert.deepEqual(parseStatusCodeRanges(null), []);
});
t('keywords are trimmed/lowercased and default to the upstream list', () => {
  const kw = parseKeywordList(undefined);
  assert.equal(kw.length, DEFAULT_AUTO_DISABLE_KEYWORDS.length);
  assert.ok(kw.includes('you exceeded your current quota'));
  assert.deepEqual(parseKeywordList(' A ,, b\nC '), ['a', 'b', 'c']);
});
t('successful probe never disables', () => {
  assert.equal(shouldAutoDisable({ ok: true, http_status: 200, message: '' }), false);
});
t('401 disables by status code even without a keyword', () => {
  assert.equal(shouldAutoDisable({
    ok: false, http_status: 401, message: 'HTTP 401',
    statusRanges: [[401, 401]], keywords: [],
  }), true);
});
t('quota keyword disables even on 200 + error envelope', () => {
  assert.equal(shouldAutoDisable({
    ok: false, http_status: 200,
    message: 'You exceeded your current quota, please check your plan',
    statusRanges: [[401, 401]], keywords: parseKeywordList(undefined),
  }), true);
});
t('timeouts / local errors do not disable', () => {
  assert.equal(shouldAutoDisable({
    ok: false, http_status: 0, message: '无法连接上游（网络错误或超时）: TimeoutError',
    statusRanges: [[401, 401]], keywords: parseKeywordList(undefined),
  }), false);
});
t('only status 3 (auto-disabled) is auto-enabled by a passing probe', () => {
  assert.equal(shouldAutoEnable(CHANNEL_STATUS_AUTO_DISABLED, true), true);
  assert.equal(shouldAutoEnable(CHANNEL_STATUS_AUTO_DISABLED, false), false);
  assert.equal(shouldAutoEnable(CHANNEL_STATUS_ENABLED, true), false);
  assert.equal(shouldAutoEnable(2, true), false);
});
t('boolean flag parsing honours explicit values and defaults', () => {
  assert.equal(parseBooleanFlag('true'), true);
  assert.equal(parseBooleanFlag('1'), true);
  assert.equal(parseBooleanFlag('false'), false);
  assert.equal(parseBooleanFlag('off'), false);
  assert.equal(parseBooleanFlag(undefined, true), true);
  assert.equal(parseBooleanFlag('garbage', false), false);
});

console.log('== balance query (upstream channel-billing.go) ==');
t('only OpenAI-compatible channels with a base_url are supported', () => {
  assert.equal(supportsBalanceQuery(goodChannel).base, 'https://api.example.com');
  assert.match(supportsBalanceQuery(anthropicChannel).error, /不支持/);
  assert.match(supportsBalanceQuery({ type: 1, base_url: '' }).error, /base_url/);
});
t('date range is the upstream 100-day UTC window', () => {
  const ts = Date.UTC(2026, 10, 18, 12, 0, 0) / 1000; // 2026-11-18T12:00Z
  assert.deepEqual(balanceDateRange(ts), { start: '2026-08-10', end: '2026-11-18' });
});
t('balance requests hit the dashboard endpoints with bearer auth', () => {
  const spec = buildBalanceRequests(goodChannel, Date.UTC(2026, 10, 18) / 1000);
  assert.equal(spec.subscription.url, 'https://api.example.com/v1/dashboard/billing/subscription');
  assert.equal(spec.subscription.init.method, 'GET');
  assert.equal(spec.subscription.init.headers.authorization, 'Bearer sk-test-key');
  assert.equal(
    spec.usage.url,
    'https://api.example.com/v1/dashboard/billing/usage?start_date=2026-08-10&end_date=2026-11-18'
  );
});
t('subscription limit accepts the upstream field aliases', () => {
  assert.equal(parseSubscriptionLimit({ hard_limit_usd: 100 }), 100);
  assert.equal(parseSubscriptionLimit({ system_hard_limit_usd: 18 }), 18);
  assert.equal(parseSubscriptionLimit({ soft_limit_usd: 5 }), 5);
  assert.equal(parseSubscriptionLimit({}), null);
  assert.equal(parseSubscriptionLimit({ error: { message: 'nope' } }), null);
});
t('usage total is read from total_usage (cents), incl. nested data', () => {
  assert.equal(parseUsageCents({ total_usage: 5750 }), 5750);
  assert.equal(parseUsageCents({ data: { total_usage: 100 } }), 100);
  assert.equal(parseUsageCents({ total_usage: 'x' }), null);
  assert.equal(parseUsageCents(null), null);
});
t('balance = hard_limit_usd - total_usage/100', () => {
  assert.equal(computeBalanceUsd(100, 5750), 42.5);
  assert.equal(computeBalanceUsd(18, 0), 18);
  assert.equal(computeBalanceUsd(0, 200), -2);
  assert.equal(computeBalanceUsd('x', 1), null);
});
t('summarizeBalance requires both calls and surfaces the failed one', () => {
  assert.deepEqual(summarizeBalance({
    subscriptionStatus: 200, subscriptionPayload: { hard_limit_usd: 100 },
    usageStatus: 200, usagePayload: { total_usage: 5750 },
  }), { ok: true, balance: 42.5 });
  assert.match(summarizeBalance({
    subscriptionStatus: 401, subscriptionPayload: { error: { message: 'bad key' } },
    usageStatus: 200, usagePayload: { total_usage: 1 },
  }).error, /订阅接口 HTTP 401/);
  assert.match(summarizeBalance({
    subscriptionStatus: 200, subscriptionPayload: { hard_limit_usd: 100 },
    usageStatus: 500, usagePayload: null,
  }).error, /用量接口 HTTP 500/);
  assert.match(summarizeBalance({
    subscriptionStatus: 200, subscriptionPayload: { hard_limit_usd: 100 },
    usageStatus: 200, usagePayload: {},
  }).error, /total_usage/);
  assert.match(summarizeBalance({
    subscriptionStatus: 0, subscriptionPayload: null, usageStatus: 0, usagePayload: null,
  }).error, /无法连接/);
});

console.log('== Cloudflare Workers bounds ==');
t('fan-out per invocation stays inside the subrequest budget', () => {
  assert.ok(MAX_TEST_CHANNELS > 0 && MAX_TEST_CHANNELS <= 10, String(MAX_TEST_CHANNELS));
  assert.ok(MAX_BALANCE_CHANNELS > 0 && MAX_BALANCE_CHANNELS <= 5, String(MAX_BALANCE_CHANNELS));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
