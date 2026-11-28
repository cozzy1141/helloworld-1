import { mountWave3App } from "./wave3-app.tsx";

const root = document.getElementById("app");
if (root) {
  void mountWave3App(root);
  // 启动壳由 bundle 自行移除：首页 CSP 只放行两个旧内联脚本的 hash，
  // 内联 <script type="module"> 移除 #boot 会被 CSP 拦截导致加载超时，
  // 故改由外部 bundle（script-src 'self' 放行）在挂载发起后立即移除。
  document.getElementById("boot")?.remove();
} else {
  console.error("wave3-app: #app container not found");
}