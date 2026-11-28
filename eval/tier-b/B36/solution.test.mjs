import test from 'node:test';
import assert from 'node:assert/strict';
import { firstResolved } from './solution.mjs';
test('firstResolved 取最先完成', async () => { assert.equal(await firstResolved([Promise.resolve('a'), new Promise(() => {})]), 'a'); });
test('firstResolved 顺序优先', async () => { assert.equal(await firstResolved([Promise.resolve(1), Promise.resolve(2)]), 1); });
