import test from 'node:test';
import assert from 'node:assert/strict';
import { uniq } from './solution.mjs';
test('uniq case 1', async () => { assert.deepEqual(uniq([1,1,2,3,3]), [1,2,3]); });
