import test from 'node:test';
import assert from 'node:assert/strict';
import { zip } from './solution.mjs';
test('zip 配对', async () => { assert.deepEqual(zip([1, 2], ['a', 'b']), [[1, 'a'], [2, 'b']]); });
