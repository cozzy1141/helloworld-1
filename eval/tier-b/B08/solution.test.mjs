import test from 'node:test';
import assert from 'node:assert/strict';
import { lcm } from './solution.mjs';
test('lcm case 1', async () => { assert.equal(lcm(4,6), 12); });
test('lcm case 2', async () => { assert.equal(lcm(5,7), 35); });
