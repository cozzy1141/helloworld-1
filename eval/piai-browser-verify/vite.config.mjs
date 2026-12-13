import { resolve } from "node:path";
import { defineConfig } from "vite";

/**
 * Isolated browser build for the pi-ai verification lane.
 *
 * Same `platform: "browser"` defaults as the Wave3 build (vite.config.ts) but
 * a single explicit entry, a fixed chunk name, and a manifest so runners can
 * find the emitted bundle. Output lives outside the repo (OUT_DIR) — no
 * committed build artifacts.
 */
export default defineConfig({
  root: resolve(process.cwd(), "eval/piai-browser-verify"),
  build: {
    outDir: process.env.PIAI_OUT_DIR ?? "/tmp/lane-oa-piai/dist-piai",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    manifest: true,
    reportCompressedSize: true,
    rollupOptions: {
      input: resolve(process.cwd(), "eval/piai-browser-verify/entry.ts"),
      output: {
        entryFileNames: "assets/piai-verify-[hash].js",
        chunkFileNames: "assets/piai-verify-[name]-[hash].js",
        assetFileNames: "assets/piai-verify-[name][extname]",
      },
    },
  },
});
