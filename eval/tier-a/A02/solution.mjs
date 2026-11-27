export function takeFirst(arr, n) {
  const out = [];
  for (let i = 0; i <= n; i++) out.push(arr[i]); // BUG: 应为 i < n
  return out;
}
