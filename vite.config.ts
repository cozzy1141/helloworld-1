import { resolve } from "node:path";
import { defineConfig } from "vite";

/**
 * Wave 3 App-shell bundle only.
 *
 * Emits a content-hashed asset under `public/assets/` and never touches
 * `public/index.html` (the live bundle stays referenced until the switch is
 * approved). `emptyOutDir: false` keeps the existing hashed bundles in place.
 */
export default defineConfig({
  esbuild: { jsx: "automatic" },
  // The release script builds to an isolated temp directory; do not copy the
  // whole existing public/ tree (including stale wave3-app entries) into it.
  publicDir: false,
  build: {
    outDir: "public",
    emptyOutDir: false,
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      input: resolve(process.cwd(), "src/app/main.tsx"),
      output: {
        entryFileNames: "assets/wave3-app-[hash].js",
        chunkFileNames: "assets/wave3-app-[name]-[hash].js",
        assetFileNames: "assets/wave3-app-[name]-[hash][extname]",
      },
    },
  },
});