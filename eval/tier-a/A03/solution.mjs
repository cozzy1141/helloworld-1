export function range(a, b) {
  const out = [];
  for (let i = a; i < b; i++) out.push(i); // BUG: 期望包含 b，应为 i <= b
  return out;
}
