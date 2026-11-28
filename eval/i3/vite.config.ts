import { resolve } from "node:path";
import { defineConfig } from "vite";

/** Build the I3 verification harness only; the live public/index.html is untouched. */
export default defineConfig({
  esbuild: { jsx: "automatic" },
  publicDir: false,
  build: {
    outDir: process.env.I3_OUT_DIR ?? "/tmp/i3-dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      input: resolve(process.cwd(), "eval/i3/harness.ts"),
      output: { entryFileNames: "i3-harness.js", chunkFileNames: "i3-[name]-[hash].js" },
    },
  },
});
