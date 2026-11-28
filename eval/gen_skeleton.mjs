// Generates the /eval skeleton: task manifest (Tier A 10 + Tier B 40),
// a browser-loadable tasks.js, and per-task stub + failing/passing test files.
//
// Phase 0 scope: this is a *skeleton*. Tier A tasks are real synthetic bugs with
// failing tests (fixable). Tier B entries are self-authored placeholders for the
// Aider polyglot JS subset (40: 20 baseline + 20 Wave 7) that can be replaced with the real corpus.
//
//   node eval/gen_skeleton.mjs
//
// Files use ESM (.mjs) so `node --test` works regardless of the repo package type.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TIER_B_WAVE7 } from './tier-b-wave7-specs.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));

// ── Tier A: 10 synthetic bugs (buggy source + a test that fails on the bug) ──
// `files` maps filename -> content. `entry` is the file under test.
const TIER_A = [
  {
    id: 'A01', category: 'off-by-one', title: 'sumRange 漏掉上界',
    files: {
      'solution.mjs': `export function sumRange(n) {
  let s = 0;
  for (let i = 1; i < n; i++) s += i; // BUG: 应为 i <= n
  return s;
}
`,
      'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { sumRange } from './solution.mjs';
test('sumRange(5) 应为 15', () => { assert.equal(sumRange(5), 15); });
test('sumRange(1) 应为 1', () => { assert.equal(sumRange(1), 1); });
`,
    },
  },
  {
    id: 'A02', category: 'off-by-one', title: 'takeFirst 多取一个',
    files: {
      'solution.mjs': `export function takeFirst(arr, n) {
  const out = [];
  for (let i = 0; i <= n; i++) out.push(arr[i]); // BUG: 应为 i < n
  return out;
}
`,
      'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { takeFirst } from './solution.mjs';
test('takeFirst 取前 2 个', () => { assert.deepEqual(takeFirst(['a','b','c'], 2), ['a','b']); });
test('takeFirst 返回长度等于 n', () => { assert.equal(takeFirst([1,2,3,4], 3).length, 3); });
`,
    },
  },
  {
    id: 'A03', category: 'off-by-one', title: 'range 区间右端错误',
    files: {
      'solution.mjs': `export function range(a, b) {
  const out = [];
  for (let i = a; i < b; i++) out.push(i); // BUG: 期望包含 b，应为 i <= b
  return out;
}
`,
      'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { range } from './solution.mjs';
test('range(1,4) 含右端', () => { assert.deepEqual(range(1, 4), [1,2,3,4]); });
`,
    },
  },
  {
    id: 'A04', category: 'wrong-operator', title: 'isEven 判等写错',
    files: {
      'solution.mjs': `export function isEven(n) {
  return n % 2 === 1; // BUG: 偶数应为 === 0
}
`,
      'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { isEven } from './solution.mjs';
test('4 是偶数', () => { assert.equal(isEven(4), true); });
test('3 不是偶数', () => { assert.equal(isEven(3), false); });
`,
    },
  },
  {
    id: 'A05', category: 'wrong-operator', title: 'max 返回了最小值',
    files: {
      'solution.mjs': `export function max(a, b) {
  return a < b ? a : b; // BUG: 三元方向反了，返回 min
}
`,
      'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { max } from './solution.mjs';
test('max(2,5)=5', () => { assert.equal(max(2, 5), 5); });
test('max(9,1)=9', () => { assert.equal(max(9, 1), 9); });
`,
    },
  },
  {
    id: 'A06', category: 'wrong-operator', title: 'average 用了乘法',
    files: {
      'solution.mjs': `export function average(xs) {
  const sum = xs.reduce((a, b) => a + b, 0);
  return sum * xs.length; // BUG: 应为 sum / xs.length
}
`,
      'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { average } from './solution.mjs';
test('average([2,4,6])=4', () => { assert.equal(average([2,4,6]), 4); });
`,
    },
  },
  {
    id: 'A07', category: 'missing-await', title: 'getData 忘了 await',
    files: {
      'solution.mjs': `export async function loadValue() { return 41; }
export async function getData() {
  const v = loadValue(); // BUG: 缺 await，v 是 Promise
  return v + 1;
}
`,
      'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { getData } from './solution.mjs';
test('getData() 解析为 42', async () => { assert.equal(await getData(), 42); });
`,
    },
  },
  {
    id: 'A08', category: 'missing-await', title: 'double 忘了 await',
    files: {
      'solution.mjs': `async function addAsync(a, b) { return a + b; }
export async function double(x) {
  const r = addAsync(x, x); // BUG: 缺 await
  return r * 2;
}
`,
      'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { double } from './solution.mjs';
test('double(5)=20', async () => { assert.equal(await double(5), 20); });
`,
    },
  },
  {
    id: 'A09', category: 'wrong-import', title: '导入了不存在的命名导出',
    files: {
      'math.mjs': `export function sum(a, b) { return a + b; }
`,
      'solution.mjs': `import { add } from './math.mjs'; // BUG: math 只导出 sum
export function total(a, b) { return add(a, b); }
`,
      'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { total } from './solution.mjs';
test('total(2,3)=5', () => { assert.equal(total(2, 3), 5); });
`,
    },
  },
  {
    id: 'A10', category: 'wrong-import', title: '导错文件路径',
    files: {
      'lib.mjs': `export const PI = 3.14159;
`,
      'solution.mjs': `import { PI } from './utils.mjs'; // BUG: 应为 ./lib.mjs
export function circumference(r) { return 2 * PI * r; }
`,
      'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { circumference } from './solution.mjs';
test('周长 r=1', () => { assert.ok(Math.abs(circumference(1) - 6.28318) < 1e-3); });
`,
    },
  },
];

// ── Tier B baseline: 20 self-authored JS exercises (placeholders for Aider polyglot JS) ─
// Each stub throws "not implemented"; the test asserts the intended behavior.
// D group swaps these for the real Aider polyglot JS subset.
const TIER_B_SPECS = [
  ['b-sum-digits', 'sumDigits', '(n) => 数字各位之和', [['123', 6], ['9009', 18]]],
  ['b-reverse-string', 'reverseString', '(s) => 反转字符串', [["'abc'", "'cba'"], ["''", "''"]]],
  ['b-count-vowels', 'countVowels', '(s) => 元音个数', [["'hello'", 2], ["'xyz'", 0]]],
  ['b-is-palindrome', 'isPalindrome', '(s) => 是否回文', [["'abba'", true], ["'ab'", false]]],
  ['b-fizzbuzz', 'fizzbuzz', '(n) => FizzBuzz 串', [['15', "'FizzBuzz'"], ['3', "'Fizz'"], ['5', "'Buzz'"], ['7', "'7'"]]],
  ['b-factorial', 'factorial', '(n) => 阶乘', [['5', 120], ['0', 1]]],
  ['b-gcd', 'gcd', '(a,b) => 最大公约数', [['12,18', 6], ['7,13', 1]]],
  ['b-lcm', 'lcm', '(a,b) => 最小公倍数', [['4,6', 12], ['5,7', 35]]],
  ['b-max-array', 'maxOf', '(xs) => 最大值', [['[1,9,3]', 9], ['[-5,-1]', -1]]],
  ['b-uniq', 'uniq', '(xs) => 去重保持顺序', [['[1,1,2,3,3]', 'JSON.stringify([1,2,3])']]],
  ['b-flatten1', 'flattenOne', '(xs) => 扁平一层', [['[1,[2,3],[4]]', 'JSON.stringify([1,2,3,4])']]],
  ['b-chunk', 'chunk', '(xs,n) => 分块', [['[1,2,3,4,5],2', 'JSON.stringify([[1,2],[3,4],[5]])']]],
  ['b-caesar', 'caesar', '(s,k) => 凯撒位移', [["'abc',1", "'bcd'"], ["'xyz',3", "'abc'"]]],
  ['b-wordcount', 'wordCount', '(s) => 单词计数对象', [["'a b a'", 'JSON.stringify({a:2,b:1})']]],
  ['b-capitalize', 'capitalizeWords', '(s) => 每个单词首字母大写', [["'hello world'", "'Hello World'"]],],
  ['b-is-anagram', 'isAnagram', '(a,b) => 是否异位词', [["'listen','silent'", true], ["'a','b'", false]]],
  ['b-second-max', 'secondMax', '(xs) => 第二大', [['[5,1,4,4]', 4], ['[1,1]', 'null']]],
  ['b-title-case', 'truncate', '(s,n) => 超长截断加省略号', [["'hello',3", "'hel…'"], ["'hi',5", "'hi'"]]],
  ['b-array-product', 'product', '(xs) => 乘积', [['[2,3,4]', 24], ['[]', 1]]],
  ['b-range-sum', 'sumTo', '(n) => 1..n 之和', [['5', 15], ['1', 1]]],
];

function tierBFiles(name, spec) {
  // spec[2] is a human description; spec[3] is [[argsExpr, expectedExpr], ...]
  const cases = spec[3];
  const asserts = cases
    .map((c, i) => {
      const [args, exp] = c;
      // expected may already be a JS expression string (e.g. JSON.stringify(...))
      const expectedExpr = /^([']|JSON\.|true$|false$|null$|-?\d)/.test(exp) ? exp : JSON.stringify(exp);
      return `test('${name} case ${i + 1}', async () => { assert.equal(${name}(${args}), ${expectedExpr}); });`;
    })
    .join('\n');
  return {
    'solution.mjs': `// ${spec[2]}\nexport function ${name}(/* args */) {\n  throw new Error('not implemented');\n}\n`,
    'solution.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { ${name} } from './solution.mjs';
${asserts}
`,
  };
}

function writeTask(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
}

function main() {
  const tasks = [];

  for (const t of TIER_A) {
    const rel = path.join('tier-a', t.id);
    writeTask(path.join(DIR, rel), t.files);
    tasks.push({
      id: t.id,
      tier: 'A',
      category: t.category,
      language: 'js',
      dir: rel,
      entry: 'solution.mjs',
      test: 'solution.test.mjs',
      testCmd: `node --test ${rel}/solution.test.mjs`,
      buggy: true,
      title: t.title,
      prompt: `修复 ${rel}/solution.mjs 中的 bug，使 ${rel}/solution.test.mjs 全部通过；不要改测试。`,
      expect: '当前测试失败 → 修复后通过',
    });
  }

  for (let i = 0; i < TIER_B_SPECS.length; i++) {
    const id = 'B' + String(i + 1).padStart(2, '0');
    const spec = TIER_B_SPECS[i];
    const rel = path.join('tier-b', id);
    writeTask(path.join(DIR, rel), tierBFiles(spec[1], spec));
    tasks.push({
      id,
      tier: 'B',
      category: 'aider-polyglot-js-stub',
      language: 'js',
      dir: rel,
      entry: 'solution.mjs',
      test: 'solution.test.mjs',
      testCmd: `node --test ${rel}/solution.test.mjs`,
      buggy: false,
      title: `${spec[1]} — ${spec[2]}`,
      prompt: `实现 ${rel}/solution.mjs 中的 ${spec[1]}，使 ${rel}/solution.test.mjs 通过。`,
      expect: 'stub 抛 not implemented → 实现后通过',
      placeholder: true,
    });
  }

  // Wave 7: five categories x 4 exercises, with reference solutions in references.mjs.
  for (const spec of TIER_B_WAVE7) {
    const rel = path.join('tier-b', spec.id);
    writeTask(path.join(DIR, rel), {
      'solution.mjs': `// ${spec.desc}\nexport function ${spec.name}(/* args */) {\n  throw new Error('not implemented');\n}\n`,
      'solution.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${spec.name} } from './solution.mjs';\n${spec.tests.join('\n')}\n`,
    });
    tasks.push({
      id: spec.id,
      tier: 'B',
      category: spec.category,
      language: 'js',
      dir: rel,
      entry: 'solution.mjs',
      test: 'solution.test.mjs',
      testCmd: `node --test ${rel}/solution.test.mjs`,
      buggy: false,
      title: `${spec.name} — ${spec.desc}`,
      prompt: `实现 ${rel}/solution.mjs 中的 ${spec.name}，使 ${rel}/solution.test.mjs 通过。`,
      expect: 'stub 抛 not implemented → 实现后通过',
      placeholder: true,
    });
  }

  const manifest = {
    version: 1,
    generated: '2026-11-28',
    note: 'Tier A = 10 synthetic bugs (off-by-one/wrong-operator/missing-await/wrong-import). Tier B = 40 JS exercises: 20 baseline + Wave 7 string/array/regex/async/error-handling (4 each).',
    tiers: {
      A: { label: '合成 bug（自家）', count: 10, categories: ['off-by-one', 'wrong-operator', 'missing-await', 'wrong-import'] },
      B: { label: 'JS 练习（20 基线 + Wave 7 五类各 4）', count: 40, categories: ['aider-polyglot-js-stub', 'string', 'array', 'regex', 'async', 'error-handling'] },
    },
    tasks,
  };

  fs.writeFileSync(path.join(DIR, 'tasks.json'), JSON.stringify(manifest, null, 2) + '\n');
  // Browser-loadable mirror so index.html works from file:// with no fetch.
  fs.writeFileSync(path.join(DIR, 'tasks.js'), 'window.EVAL_TASKS = ' + JSON.stringify(manifest) + ';\n');

  console.log(`wrote eval/tasks.json (${tasks.length} tasks) + eval/tasks.js`);
  console.log(`Tier A: ${tasks.filter((t) => t.tier === 'A').length}, Tier B: ${tasks.filter((t) => t.tier === 'B').length}`);
}

main();