import test from 'node:test';
import assert from 'node:assert/strict';
import { getData } from './solution.mjs';
test('getData() 解析为 42', async () => { assert.equal(await getData(), 42); });
