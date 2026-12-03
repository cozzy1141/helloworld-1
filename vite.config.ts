import { resolve } from "node:path";
import { defineConfig } from "vite";

/**
 * Deployment secret-source switch, baked at build time (G0 fix).
 *
 * `OA_SECRET_SOURCE=env npm run build:wave3` is the one-version rollback and
 * emits the legacy plaintext path; unset emits the `vault` default. The entry
 * module reads this via `__OA_BUILD_SECRET_SOURCE__` and still lets a runtime
 * `window.__OA_SECRET_SOURCE__` override it. Empty string = "not set" so the
 * `vault` default in `resolveSecretSource` applies.
 */
const buildSecretSource = process.env.OA_SECRET_SOURCE ?? "";

/**
 * Wave 3 App-shell bundle only.
 *
 * Emits a content-hashed asset under `public/assets/` and never touches
 * `public/index.html` (the live bundle stays referenced until the switch is
 * approved). `emptyOutDir: false` keeps the existing hashed bundles in place.
 */
export default defineConfig({
  esbuild: { jsx: "automatic" },
  define: {
    __OA_BUILD_SECRET_SOURCE__: JSON.stringify(buildSecretSource),
  },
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