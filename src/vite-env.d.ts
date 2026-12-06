// 允许 TypeScript 识别 Vite 的 `?raw` 导入（编译期内联为字符串）。
declare module "*?raw" {
  const content: string;
  export default content;
}

// Vite `?url` 资产导入（OA-GAP-Q2）：quickjs-wasi 的 wasm 经此引用 emit 为同源
// 资产 URL 字符串，运行时首次 codemode 调用才 fetch，构建期不内联字节。
declare module "*.wasm?url" {
  const url: string;
  export default url;
}