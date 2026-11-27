import { mountWave3App } from "./wave3-app.tsx";

const root = document.getElementById("app");
if (root) {
  void mountWave3App(root);
} else {
  console.error("wave3-app: #app container not found");
}