import test from 'node:test';
import assert from 'node:assert/strict';
import { throwIfNegative } from './solution.mjs';
test('throwIfNegative 抛 RangeError', async () => { assert.throws(() => throwIfNegative(-1), RangeError); });
test('throwIfNegative 正数原样返回', async () => { assert.equal(throwIfNegative(2), 2); });
