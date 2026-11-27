import test from 'node:test';
import assert from 'node:assert/strict';
import { double } from './solution.mjs';
test('double(5)=20', async () => { assert.equal(await double(5), 20); });
