export function sumRange(n) {
  let s = 0;
  for (let i = 1; i < n; i++) s += i; // BUG: 应为 i <= n
  return s;
}
