import test from 'node:test';
import assert from 'node:assert/strict';
import { asyncDouble } from './solution.mjs';
test('asyncDouble(3)', async () => { assert.equal(await asyncDouble(3), 6); });
test('asyncDouble(0)', async () => { assert.equal(await asyncDouble(0), 0); });
