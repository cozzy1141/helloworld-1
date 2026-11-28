// Wave 7 Tier B expansion specs (20 tasks: string/array/regex/async/error-handling).
//
// Each spec carries the exact reference solution and the exact assertions used
// by `solution.test.mjs`. Kept as data so gen_skeleton.mjs and the Wave 7
// delivery generator cannot drift apart. Authored for this repo; no third-party
// code.

export const TIER_B_WAVE7 = [
  // ----- string (4) -------------------------------------------------------
  {
    id: "B21", category: "string", name: "padLeft", desc: "(s,n,ch) => 左填充到长度 n",
    solution: `export function padLeft(s, n, ch) {
  return s.padStart(n, ch || ' ');
}
`,
    tests: [
      `test('padLeft 补零', async () => { assert.equal(padLeft('7', 3, '0'), '007'); });`,
      `test('padLeft 不缩短原串', async () => { assert.equal(padLeft('abcdef', 3, '-'), 'abcdef'); });`,
    ],
  },
  {
    id: "B22", category: "string", name: "countChars", desc: "(s,ch) => 统计字符出现次数",
    solution: `export function countChars(s, ch) {
  let count = 0;
  for (const c of s) if (c === ch) count++;
  return count;
}
`,
    tests: [
      `test('countChars 统计 a', async () => { assert.equal(countChars('banana', 'a'), 3); });`,
      `test('countChars 未出现返回 0', async () => { assert.equal(countChars('abc', 'z'), 0); });`,
    ],
  },
  {
    id: "B23", category: "string", name: "collapseSpaces", desc: "(s) => 合并空白并去首尾",
    solution: `export function collapseSpaces(s) {
  return s.trim().replace(/\\s+/g, ' ');
}
`,
    tests: [
      `test('collapseSpaces 合并空白', async () => { assert.equal(collapseSpaces('  a  b\\tc '), 'a b c'); });`,
      `test('collapseSpaces 空串', async () => { assert.equal(collapseSpaces('   '), ''); });`,
    ],
  },
  {
    id: "B24", category: "string", name: "containsIgnoreCase", desc: "(s,part) => 忽略大小写包含",
    solution: `export function containsIgnoreCase(s, part) {
  return s.toLowerCase().includes(part.toLowerCase());
}
`,
    tests: [
      `test('containsIgnoreCase 命中', async () => { assert.equal(containsIgnoreCase('Hello World', 'world'), true); });`,
      `test('containsIgnoreCase 未命中', async () => { assert.equal(containsIgnoreCase('abc', 'z'), false); });`,
    ],
  },

  // ----- array (4) --------------------------------------------------------
  {
    id: "B25", category: "array", name: "sumEven", desc: "(xs) => 偶数之和",
    solution: `export function sumEven(xs) {
  return xs.filter((x) => x % 2 === 0).reduce((a, b) => a + b, 0);
}
`,
    tests: [
      `test('sumEven 求和', async () => { assert.equal(sumEven([1, 2, 3, 4]), 6); });`,
      `test('sumEven 空数组', async () => { assert.equal(sumEven([]), 0); });`,
    ],
  },
  {
    id: "B26", category: "array", name: "tail", desc: "(xs) => 去掉首项",
    solution: `export function tail(xs) {
  return xs.slice(1);
}
`,
    tests: [
      `test('tail 去掉首项', async () => { assert.deepEqual(tail([1, 2, 3]), [2, 3]); });`,
      `test('tail 单项返回空数组', async () => { assert.deepEqual(tail([1]), []); });`,
    ],
  },
  {
    id: "B27", category: "array", name: "zip", desc: "(a,b) => 按下标配对",
    solution: `export function zip(a, b) {
  return a.map((x, i) => [x, b[i]]);
}
`,
    tests: [
      `test('zip 配对', async () => { assert.deepEqual(zip([1, 2], ['a', 'b']), [[1, 'a'], [2, 'b']]); });`,
    ],
  },
  {
    id: "B28", category: "array", name: "partition", desc: "(xs,predicate) => 命中/未命中两组",
    solution: `export function partition(xs, predicate) {
  const yes = [];
  const no = [];
  for (const x of xs) (predicate(x) ? yes : no).push(x);
  return [yes, no];
}
`,
    tests: [
      `test('partition 按谓词分组', async () => { assert.deepEqual(partition([1, 2, 3, 4], (x) => x % 2 === 0), [[2, 4], [1, 3]]); });`,
    ],
  },

  // ----- regex (4) --------------------------------------------------------
  {
    id: "B29", category: "regex", name: "extractDigits", desc: "(s) => 提取全部数字并拼接",
    solution: `export function extractDigits(s) {
  const m = s.match(/\\d+/g);
  return m ? m.join('') : '';
}
`,
    tests: [
      `test('extractDigits 拼接数字', async () => { assert.equal(extractDigits('a1b22'), '122'); });`,
      `test('extractDigits 无数字', async () => { assert.equal(extractDigits('abc'), ''); });`,
    ],
  },
  {
    id: "B30", category: "regex", name: "isEmailLike", desc: "(s) => 简单邮箱格式校验",
    solution: `export function isEmailLike(s) {
  return /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(s);
}
`,
    tests: [
      `test('isEmailLike 合法', async () => { assert.equal(isEmailLike('a@b.co'), true); });`,
      `test('isEmailLike 非法', async () => { assert.equal(isEmailLike('nope'), false); });`,
    ],
  },
  {
    id: "B31", category: "regex", name: "stripTags", desc: "(s) => 去掉 HTML 标签",
    solution: `export function stripTags(s) {
  return s.replace(/<[^>]*>/g, '');
}
`,
    tests: [
      `test('stripTags 去掉标签', async () => { assert.equal(stripTags('<b>hi</b>'), 'hi'); });`,
      `test('stripTags 纯文本不变', async () => { assert.equal(stripTags('plain'), 'plain'); });`,
    ],
  },
  {
    id: "B32", category: "regex", name: "matchWords", desc: "(s) => 提取小写单词数组",
    solution: `export function matchWords(s) {
  const m = s.toLowerCase().match(/[a-z]+/g);
  return m ? m : [];
}
`,
    tests: [
      `test('matchWords 提取单词', async () => { assert.deepEqual(matchWords('One two THREE'), ['one', 'two', 'three']); });`,
      `test('matchWords 无单词', async () => { assert.deepEqual(matchWords('123'), []); });`,
    ],
  },

  // ----- async (4) --------------------------------------------------------
  {
    id: "B33", category: "async", name: "asyncDouble", desc: "async (x) => 等待异步加法后翻倍",
    solution: `async function addSelf(x) { return x + x; }
export async function asyncDouble(x) {
  return await addSelf(x);
}
`,
    tests: [
      `test('asyncDouble(3)', async () => { assert.equal(await asyncDouble(3), 6); });`,
      `test('asyncDouble(0)', async () => { assert.equal(await asyncDouble(0), 0); });`,
    ],
  },
  {
    id: "B34", category: "async", name: "resolveAll", desc: "async (xs) => Promise.all 后每项翻倍",
    solution: `export async function resolveAll(xs) {
  return await Promise.all(xs.map(async (x) => x * 2));
}
`,
    tests: [
      `test('resolveAll 全部完成', async () => { assert.deepEqual(await resolveAll([1, 2, 3]), [2, 4, 6]); });`,
      `test('resolveAll 空数组', async () => { assert.deepEqual(await resolveAll([]), []); });`,
    ],
  },
  {
    id: "B35", category: "async", name: "withDelay", desc: "async (value,ms) => 延时后返回值",
    solution: `export async function withDelay(value, ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
  return value;
}
`,
    tests: [
      `test('withDelay 延时返回字符串', async () => { assert.equal(await withDelay('ok', 1), 'ok'); });`,
      `test('withDelay 零延时返回数字', async () => { assert.equal(await withDelay(7, 0), 7); });`,
    ],
  },
  {
    id: "B36", category: "async", name: "firstResolved", desc: "async (promises) => Promise.race",
    solution: `export async function firstResolved(promises) {
  return await Promise.race(promises);
}
`,
    tests: [
      `test('firstResolved 取最先完成', async () => { assert.equal(await firstResolved([Promise.resolve('a'), new Promise(() => {})]), 'a'); });`,
      `test('firstResolved 顺序优先', async () => { assert.equal(await firstResolved([Promise.resolve(1), Promise.resolve(2)]), 1); });`,
    ],
  },

  // ----- error-handling (4) -----------------------------------------------
  {
    id: "B37", category: "error-handling", name: "safeParseInt", desc: "(s) => 解析整数，失败返回 null",
    solution: `export function safeParseInt(s) {
  const n = Number.parseInt(s, 10);
  return Number.isNaN(n) ? null : n;
}
`,
    tests: [
      `test('safeParseInt 合法', async () => { assert.equal(safeParseInt('42'), 42); });`,
      `test('safeParseInt 非法返回 null', async () => { assert.equal(safeParseInt('x'), null); });`,
    ],
  },
  {
    id: "B38", category: "error-handling", name: "throwIfNegative", desc: "(n) => 负数抛 RangeError",
    solution: `export function throwIfNegative(n) {
  if (n < 0) throw new RangeError('negative not allowed');
  return n;
}
`,
    tests: [
      `test('throwIfNegative 抛 RangeError', async () => { assert.throws(() => throwIfNegative(-1), RangeError); });`,
      `test('throwIfNegative 正数原样返回', async () => { assert.equal(throwIfNegative(2), 2); });`,
    ],
  },
  {
    id: "B39", category: "error-handling", name: "safeCall", desc: "async (fn,fallback) => 捕获异常返回兜底",
    solution: `export async function safeCall(fn, fallback) {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}
`,
    tests: [
      `test('safeCall 异常返回兜底', async () => { assert.equal(await safeCall(async () => { throw new Error('boom'); }, 'fallback'), 'fallback'); });`,
      `test('safeCall 正常返回', async () => { assert.equal(await safeCall(async () => 'ok', 'fallback'), 'ok'); });`,
    ],
  },
  {
    id: "B40", category: "error-handling", name: "normalizeError", desc: "(err) => Error 取 message，否则 String",
    solution: `export function normalizeError(err) {
  return err instanceof Error ? err.message : String(err);
}
`,
    tests: [
      `test('normalizeError 取 Error.message', async () => { assert.equal(normalizeError(new Error('boom')), 'boom'); });`,
      `test('normalizeError 非 Error 转字符串', async () => { assert.equal(normalizeError('plain'), 'plain'); });`,
    ],
  },
];

export default TIER_B_WAVE7;
