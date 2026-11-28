import test from 'node:test';
import assert from 'node:assert/strict';
import { stripTags } from './solution.mjs';
test('stripTags 去掉标签', async () => { assert.equal(stripTags('<b>hi</b>'), 'hi'); });
test('stripTags 纯文本不变', async () => { assert.equal(stripTags('plain'), 'plain'); });
