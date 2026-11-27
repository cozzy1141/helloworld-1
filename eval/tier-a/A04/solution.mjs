export function isEven(n) {
  return n % 2 === 1; // BUG: 偶数应为 === 0
}
