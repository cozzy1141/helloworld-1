async function addAsync(a, b) { return a + b; }
export async function double(x) {
  const r = addAsync(x, x); // BUG: 缺 await
  return r * 2;
}
