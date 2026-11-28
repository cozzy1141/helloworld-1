// Reference ("golden") solutions for the eval corpus.
//
// These are the patches a correct agent is expected to produce. The runner
// overlays them onto a temp copy of each task to prove the dataset is solvable
// and to establish the reproducibility baseline; agent-driven runs overlay the
// agent's own edits instead (see eval/runner.mjs --mode patch).
//
// Tier A: fixes for the 10 synthetic bugs.
// Tier B: implementations for the 40 JS exercises (20 baseline + 20 Wave 7).
//
// LICENSE: authored for this repo (no third-party code).

export const REFERENCES = {
  // ----- Tier A: synthetic bugs -------------------------------------------
  A01: `export function sumRange(n) {
  let s = 0;
  for (let i = 1; i <= n; i++) s += i;
  return s;
}
`,
  A02: `export function takeFirst(arr, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(arr[i]);
  return out;
}
`,
  A03: `export function range(a, b) {
  const out = [];
  for (let i = a; i <= b; i++) out.push(i);
  return out;
}
`,
  A04: `export function isEven(n) {
  return n % 2 === 0;
}
`,
  A05: `export function max(a, b) {
  return a < b ? b : a;
}
`,
  A06: `export function average(xs) {
  const sum = xs.reduce((a, b) => a + b, 0);
  return sum / xs.length;
}
`,
  A07: `export async function loadValue() { return 41; }
export async function getData() {
  const v = await loadValue();
  return v + 1;
}
`,
  A08: `async function addAsync(a, b) { return a + b; }
export async function double(x) {
  const r = await addAsync(x, x);
  return r * 2;
}
`,
  A09: `import { sum } from './math.mjs';
export function total(a, b) { return sum(a, b); }
`,
  A10: `import { PI } from './lib.mjs';
export function circumference(r) { return 2 * PI * r; }
`,

  // ----- Tier B: JS exercises ---------------------------------------------
  B01: `export function sumDigits(n) {
  let s = 0;
  for (const ch of String(Math.abs(n))) s += Number(ch);
  return s;
}
`,
  B02: `export function reverseString(s) {
  return [...s].reverse().join('');
}
`,
  B03: `export function countVowels(s) {
  const m = s.match(/[aeiou]/gi);
  return m ? m.length : 0;
}
`,
  B04: `export function isPalindrome(s) {
  return s === [...s].reverse().join('');
}
`,
  B05: `export function fizzbuzz(n) {
  if (n % 15 === 0) return 'FizzBuzz';
  if (n % 3 === 0) return 'Fizz';
  if (n % 5 === 0) return 'Buzz';
  return String(n);
}
`,
  B06: `export function factorial(n) {
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}
`,
  B07: `function gcd2(a, b) {
  while (b) { [a, b] = [b, a % b]; }
  return a;
}
export function gcd(a, b) {
  return gcd2(Math.abs(a), Math.abs(b));
}
`,
  B08: `function gcd2(a, b) {
  while (b) { [a, b] = [b, a % b]; }
  return a;
}
export function lcm(a, b) {
  return Math.abs(a * b) / gcd2(a, b);
}
`,
  B09: `export function maxOf(xs) {
  return Math.max(...xs);
}
`,
  B10: `export function uniq(xs) {
  return [...new Set(xs)];
}
`,
  B11: `export function flattenOne(xs) {
  return xs.flat();
}
`,
  B12: `export function chunk(xs, n) {
  const out = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}
`,
  B13: `export function caesar(s, k) {
  const shift = ((k % 26) + 26) % 26;
  return s.replace(/[a-z]/gi, (ch) => {
    const base = ch >= 'a' && ch <= 'z' ? 97 : 65;
    return String.fromCharCode(((ch.charCodeAt(0) - base + shift) % 26) + base);
  });
}
`,
  B14: `export function wordCount(s) {
  const out = {};
  for (const w of s.split(/\\s+/).filter(Boolean)) out[w] = (out[w] || 0) + 1;
  return out;
}
`,
  B15: `export function capitalizeWords(s) {
  return s.split(' ').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}
`,
  B16: `export function isAnagram(a, b) {
  const norm = (s) => [...s.toLowerCase()].sort().join('');
  return norm(a) === norm(b);
}
`,
  B17: `export function secondMax(xs) {
  const distinct = [...new Set(xs)].sort((a, b) => b - a);
  return distinct.length >= 2 ? distinct[1] : null;
}
`,
  B18: `export function truncate(s, n) {
  return s.length > n ? s.slice(0, n) + '…' : s;
}
`,
  B19: `export function product(xs) {
  return xs.reduce((a, b) => a * b, 1);
}
`,
  B20: `export function sumTo(n) {
  return (n * (n + 1)) / 2;
}
`,

  // ----- Tier B Wave 7: string / array / regex / async / error-handling -----
  B21: `export function padLeft(s, n, ch) {
  return s.padStart(n, ch || ' ');
}
`,
  B22: `export function countChars(s, ch) {
  let count = 0;
  for (const c of s) if (c === ch) count++;
  return count;
}
`,
  B23: `export function collapseSpaces(s) {
  return s.trim().replace(/\\s+/g, ' ');
}
`,
  B24: `export function containsIgnoreCase(s, part) {
  return s.toLowerCase().includes(part.toLowerCase());
}
`,
  B25: `export function sumEven(xs) {
  return xs.filter((x) => x % 2 === 0).reduce((a, b) => a + b, 0);
}
`,
  B26: `export function tail(xs) {
  return xs.slice(1);
}
`,
  B27: `export function zip(a, b) {
  return a.map((x, i) => [x, b[i]]);
}
`,
  B28: `export function partition(xs, predicate) {
  const yes = [];
  const no = [];
  for (const x of xs) (predicate(x) ? yes : no).push(x);
  return [yes, no];
}
`,
  B29: `export function extractDigits(s) {
  const m = s.match(/\\d+/g);
  return m ? m.join('') : '';
}
`,
  B30: `export function isEmailLike(s) {
  return /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(s);
}
`,
  B31: `export function stripTags(s) {
  return s.replace(/<[^>]*>/g, '');
}
`,
  B32: `export function matchWords(s) {
  const m = s.toLowerCase().match(/[a-z]+/g);
  return m ? m : [];
}
`,
  B33: `async function addSelf(x) { return x + x; }
export async function asyncDouble(x) {
  return await addSelf(x);
}
`,
  B34: `export async function resolveAll(xs) {
  return await Promise.all(xs.map(async (x) => x * 2));
}
`,
  B35: `export async function withDelay(value, ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
  return value;
}
`,
  B36: `export async function firstResolved(promises) {
  return await Promise.race(promises);
}
`,
  B37: `export function safeParseInt(s) {
  const n = Number.parseInt(s, 10);
  return Number.isNaN(n) ? null : n;
}
`,
  B38: `export function throwIfNegative(n) {
  if (n < 0) throw new RangeError('negative not allowed');
  return n;
}
`,
  B39: `export async function safeCall(fn, fallback) {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}
`,
  B40: `export function normalizeError(err) {
  return err instanceof Error ? err.message : String(err);
}
`,
};

export default REFERENCES;