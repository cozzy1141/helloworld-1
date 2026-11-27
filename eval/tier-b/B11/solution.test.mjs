import test from 'node:test';
import assert from 'node:assert/strict';
import { flattenOne } from './solution.mjs';
test('flattenOne case 1', async () => { assert.deepEqual(flattenOne([1,[2,3],[4]]), [1,2,3,4]); });
