import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeError } from './solution.mjs';
test('normalizeError 取 Error.message', async () => { assert.equal(normalizeError(new Error('boom')), 'boom'); });
test('normalizeError 非 Error 转字符串', async () => { assert.equal(normalizeError('plain'), 'plain'); });
