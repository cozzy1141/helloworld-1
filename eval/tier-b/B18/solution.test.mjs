import test from 'node:test';
import assert from 'node:assert/strict';
import { truncate } from './solution.mjs';
test('truncate case 1', async () => { assert.equal(truncate('hello',3), 'hel…'); });
test('truncate case 2', async () => { assert.equal(truncate('hi',5), 'hi'); });
