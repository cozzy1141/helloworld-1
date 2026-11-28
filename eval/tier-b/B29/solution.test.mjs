import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDigits } from './solution.mjs';
test('extractDigits 拼接数字', async () => { assert.equal(extractDigits('a1b22'), '122'); });
test('extractDigits 无数字', async () => { assert.equal(extractDigits('abc'), ''); });
