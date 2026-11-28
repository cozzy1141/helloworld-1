import test from 'node:test';
import assert from 'node:assert/strict';
import { withDelay } from './solution.mjs';
test('withDelay 延时返回字符串', async () => { assert.equal(await withDelay('ok', 1), 'ok'); });
test('withDelay 零延时返回数字', async () => { assert.equal(await withDelay(7, 0), 7); });
