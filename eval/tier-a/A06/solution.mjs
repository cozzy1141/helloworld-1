export function average(xs) {
  const sum = xs.reduce((a, b) => a + b, 0);
  return sum * xs.length; // BUG: 应为 sum / xs.length
}
