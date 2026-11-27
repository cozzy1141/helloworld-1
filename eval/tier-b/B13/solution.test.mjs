import test from 'node:test';
import assert from 'node:assert/strict';
import { caesar } from './solution.mjs';
test('caesar case 1', async () => { assert.equal(caesar('abc',1), 'bcd'); });
test('caesar case 2', async () => { assert.equal(caesar('xyz',3), 'abc'); });
