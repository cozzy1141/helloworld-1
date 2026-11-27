export function max(a, b) {
  return a < b ? a : b; // BUG: 三元方向反了，返回 min
}
