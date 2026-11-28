import test from 'node:test';
import assert from 'node:assert/strict';
import { tail } from './solution.mjs';
test('tail 去掉首项', async () => { assert.deepEqual(tail([1, 2, 3]), [2, 3]); });
test('tail 单项返回空数组', async () => { assert.deepEqual(tail([1]), []); });
