import test from 'node:test';
import assert from 'node:assert/strict';
import { safeParseInt } from './solution.mjs';
test('safeParseInt 合法', async () => { assert.equal(safeParseInt('42'), 42); });
test('safeParseInt 非法返回 null', async () => { assert.equal(safeParseInt('x'), null); });
