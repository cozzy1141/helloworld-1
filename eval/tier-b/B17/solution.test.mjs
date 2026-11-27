import test from 'node:test';
import assert from 'node:assert/strict';
import { secondMax } from './solution.mjs';
test('secondMax case 1', async () => { assert.equal(secondMax([5,1,4,4]), 4); });
test('secondMax case 2', async () => { assert.equal(secondMax([1,1]), null); });
