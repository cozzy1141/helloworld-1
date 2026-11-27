export async function loadValue() { return 41; }
export async function getData() {
  const v = loadValue(); // BUG: 缺 await，v 是 Promise
  return v + 1;
}
