import test from 'node:test';
import assert from 'node:assert/strict';
import { safeCall } from './solution.mjs';
test('safeCall 异常返回兜底', async () => { assert.equal(await safeCall(async () => { throw new Error('boom'); }, 'fallback'), 'fallback'); });
test('safeCall 正常返回', async () => { assert.equal(await safeCall(async () => 'ok', 'fallback'), 'ok'); });
