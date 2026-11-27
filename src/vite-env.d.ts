// 允许 TypeScript 识别 Vite 的 `?raw` 导入（编译期内联为字符串）。
declare module "*?raw" {
  const content: string;
  export default content;
}