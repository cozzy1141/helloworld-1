// Unit tests for src/rate_limit.js (iteration 19 auth failure limiter).
// Pure logic only — no Worker runtime, no network. `node tests/test_rate_limit.mjs`.
import assert from 'node:assert/strict';
import {
  AUTH_FAILURE_LIMIT, AUTH_FAILURE_WINDOW,
  authRateLimitConfig, normalizeAuthIdentifier, authFailureKey, evaluateAuthFailure,
} from '../src/rate_limit.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

console.log('== authRateLimitConfig ==');
t('defaults match upstream (20 / 20 min)', () => {
  const c = authRateLimitConfig({});
  assert.equal(c.enabled, true);
  assert.equal(c.max, AUTH_FAILURE_LIMIT);
  assert.equal(c.duration, AUTH_FAILURE_WINDOW);
  assert.equal(c.max, 20);
  assert.equal(c.duration, 1200);
});
t('explicit numbers override', () => {
  const c = authRateLimitConfig({ AUTH_RATE_LIMIT_MAX: '5', AUTH_RATE_LIMIT_WINDOW: '60' });
  assert.deepEqual(c, { enabled: true, max: 5, duration: 60 });
});
t('numeric values (not just strings)', () => {
  const c = authRateLimitConfig({ AUTH_RATE_LIMIT_MAX: 7, AUTH_RATE_LIMIT_WINDOW: 90 });
  assert.equal(c.max, 7);
  assert.equal(c.duration, 90);
});
t('disable with false', () => {
  assert.equal(authRateLimitConfig({ AUTH_RATE_LIMIT_ENABLED: 'false' }).enabled, false);
});
t('disable aliases 0/off/no (case-insensitive)', () => {
  for (const v of ['0', 'off', 'OFF', 'no', 'No']) {
    assert.equal(authRateLimitConfig({ AUTH_RATE_LIMIT_ENABLED: v }).enabled, false, v);
  }
});
t('anything else keeps it enabled', () => {
  for (const v of ['true', '1', 'yes', 'on', '']) {
    assert.equal(authRateLimitConfig({ AUTH_RATE_LIMIT_ENABLED: v }).enabled, true, v);
  }
});
t('invalid / zero / negative numbers fall back to defaults', () => {
  for (const v of ['abc', '0', '-3', '', 'NaN']) {
    const c = authRateLimitConfig({ AUTH_RATE_LIMIT_MAX: v, AUTH_RATE_LIMIT_WINDOW: v });
    assert.equal(c.max, AUTH_FAILURE_LIMIT, v);
    assert.equal(c.duration, AUTH_FAILURE_WINDOW, v);
  }
});
t('max is clamped to 10000', () => {
  assert.equal(authRateLimitConfig({ AUTH_RATE_LIMIT_MAX: '999999' }).max, 10000);
});
t('window is clamped to 7 days', () => {
  assert.equal(authRateLimitConfig({ AUTH_RATE_LIMIT_WINDOW: '99999999' }).duration, 7 * 86400);
});
t('fractional values truncate', () => {
  const c = authRateLimitConfig({ AUTH_RATE_LIMIT_MAX: '5.9', AUTH_RATE_LIMIT_WINDOW: '60.8' });
  assert.equal(c.max, 5);
  assert.equal(c.duration, 60);
});
t('null/undefined env is safe', () => {
  assert.equal(authRateLimitConfig(null).max, AUTH_FAILURE_LIMIT);
  assert.equal(authRateLimitConfig(undefined).duration, AUTH_FAILURE_WINDOW);
});

console.log('== normalizeAuthIdentifier ==');
t('trim + lowercase', () => assert.equal(normalizeAuthIdentifier('  Admin  '), 'admin'));
t('strips control characters', () => assert.equal(normalizeAuthIdentifier('a\u0000b\tc\nd'), 'abcd'));
t('null/undefined -> empty', () => {
  assert.equal(normalizeAuthIdentifier(null), '');
  assert.equal(normalizeAuthIdentifier(undefined), '');
});
t('numbers are stringified', () => assert.equal(normalizeAuthIdentifier(42), '42'));
t('caps at 64 characters', () => {
  assert.equal(normalizeAuthIdentifier('A'.repeat(100)).length, 64);
});
t('does not collapse internal spaces (distinct identifiers stay distinct)', () => {
  assert.notEqual(normalizeAuthIdentifier('a b'), normalizeAuthIdentifier('ab'));
});

console.log('== authFailureKey ==');
t('stable composition', () =>
  assert.equal(authFailureKey('login', '203.0.113.7', 'Admin'), 'login|203.0.113.7|admin'));
t('missing ip -> unknown', () => assert.equal(authFailureKey('login', '', 'admin'), 'login|unknown|admin'));
t('missing identifier -> unknown', () => assert.equal(authFailureKey('login', '1.2.3.4', ''), 'login|1.2.3.4|unknown'));
t('missing scope -> auth', () => assert.equal(authFailureKey('', '1.2.3.4', 'x'), 'auth|1.2.3.4|x'));
t('scope is sanitized', () => assert.equal(authFailureKey('lo gin!', '1.2.3.4', 'x'), 'login|1.2.3.4|x'));
t('ip is lowercased/trimmed', () => assert.equal(authFailureKey('login', ' 2001:DB8::1 ', 'x'), 'login|2001:db8::1|x'));
t('scope/ip/identifier all separate keys', () => {
  const a = authFailureKey('login', '1.1.1.1', 'alice');
  assert.notEqual(a, authFailureKey('reset', '1.1.1.1', 'alice'));
  assert.notEqual(a, authFailureKey('login', '2.2.2.2', 'alice'));
  assert.notEqual(a, authFailureKey('login', '1.1.1.1', 'bob'));
});
t('key length is bounded', () => {
  assert.ok(authFailureKey('x'.repeat(100), 'y'.repeat(300), 'z'.repeat(300)).length <= 200);
});

console.log('== evaluateAuthFailure ==');
t('no row -> allowed', () => {
  assert.deepEqual(evaluateAuthFailure(null, 1000, 20, 1200), { allowed: true, count: 0, retry_after: 0 });
});
t('fresh row below limit -> allowed', () => {
  assert.deepEqual(evaluateAuthFailure({ window_start: 900, count: 3 }, 1000, 20, 1200),
    { allowed: true, count: 3, retry_after: 0 });
});
t('count at limit -> blocked with remaining seconds', () => {
  assert.deepEqual(evaluateAuthFailure({ window_start: 900, count: 20 }, 1000, 20, 1200),
    { allowed: false, count: 20, retry_after: 1100 });
});
t('count above limit -> blocked', () => {
  assert.equal(evaluateAuthFailure({ window_start: 900, count: 99 }, 1000, 20, 1200).allowed, false);
});
t('expired window -> allowed', () => {
  assert.equal(evaluateAuthFailure({ window_start: 100, count: 20 }, 1400, 20, 1200).allowed, true);
});
t('exact window boundary -> allowed', () => {
  assert.equal(evaluateAuthFailure({ window_start: 1, count: 20 }, 1201, 20, 1200).allowed, true);
});
t('last second of window -> retry_after 1', () => {
  const v = evaluateAuthFailure({ window_start: 1, count: 20 }, 1200, 20, 1200);
  assert.equal(v.allowed, false);
  assert.equal(v.retry_after, 1);
});
t('future window (clock skew) -> allowed', () => {
  assert.equal(evaluateAuthFailure({ window_start: 2000, count: 20 }, 1000, 20, 1200).allowed, true);
});
t('numeric strings are coerced', () => {
  assert.deepEqual(evaluateAuthFailure({ window_start: '900', count: '20' }, 1000, 20, 1200),
    { allowed: false, count: 20, retry_after: 1100 });
});
t('invalid row values are treated as empty', () => {
  assert.equal(evaluateAuthFailure({ window_start: 'x', count: 'y' }, 1000, 20, 1200).allowed, true);
});
t('invalid max/duration fall back safely', () => {
  const v = evaluateAuthFailure({ window_start: 990, count: 19 }, 1000, 0, 0);
  assert.equal(v.allowed, true); // fallback max=20
  assert.equal(evaluateAuthFailure({ window_start: 990, count: 20 }, 1000, 0, 0).allowed, false);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
