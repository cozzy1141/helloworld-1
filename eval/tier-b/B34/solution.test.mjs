import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAll } from './solution.mjs';
test('resolveAll 全部完成', async () => { assert.deepEqual(await resolveAll([1, 2, 3]), [2, 4, 6]); });
test('resolveAll 空数组', async () => { assert.deepEqual(await resolveAll([]), []); });
