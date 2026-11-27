import { add } from './math.mjs'; // BUG: math 只导出 sum
export function total(a, b) { return add(a, b); }
