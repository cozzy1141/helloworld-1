import test from 'node:test';
import assert from 'node:assert/strict';
import { partition } from './solution.mjs';
test('partition 按谓词分组', async () => { assert.deepEqual(partition([1, 2, 3, 4], (x) => x % 2 === 0), [[2, 4], [1, 3]]); });
