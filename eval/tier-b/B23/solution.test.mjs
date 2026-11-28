import test from 'node:test';
import assert from 'node:assert/strict';
import { collapseSpaces } from './solution.mjs';
test('collapseSpaces 合并空白', async () => { assert.equal(collapseSpaces('  a  b\tc '), 'a b c'); });
test('collapseSpaces 空串', async () => { assert.equal(collapseSpaces('   '), ''); });
