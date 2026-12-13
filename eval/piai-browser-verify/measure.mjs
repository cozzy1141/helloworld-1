import { gzipSync } from "node:zlib";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

/**
 * Bundle size + Node-only dependency inventory for pi-ai in a browser build.
 *
 * Method: esbuild with platform=browser/target=es2022/minify, one isolated
 * entrypoint per pi-ai surface. Sizes are esbuild output bytes (minified) and
 * gzip -9 of that output. Per-package attribution comes from the metafile
 * (bytes of each input module after tree-shaking).
 *
 * Usage: node eval/piai-browser-verify/measure.mjs <outJson>
 */
const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const repo = process.cwd();
const workDir = resolve("/tmp/lane-oa-piai/measure");
const outJson = resolve(process.argv[2] ?? "/tmp/lane-oa-piai/measure.json");
mkdirSync(workDir, { recursive: true });

const entries = {
  root: `export * from "@earendil-works/pi-ai";`,
  models: `export * from "@earendil-works/pi-ai/models";`,
  compat: `export * from "@earendil-works/pi-ai/compat";`,
  "root+openai-provider": `import { createModels } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
export { createModels, openaiProvider };`,
  "lane-entry": readFileSync(resolve(repo, "eval/piai-browser-verify/entry.ts"), "utf8"),
};

function packageOf(inputPath) {
  const normalized = inputPath.replace(/\\/g, "/");
  const marker = "node_modules/";
  const index = normalized.lastIndexOf(marker);
  if (index === -1) return "(app)";
  const rest = normalized.slice(index + marker.length).split("/");
  return rest[0].startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0];
}

const results = {};
for (const [name, contents] of Object.entries(entries)) {
  let output;
  try {
    output = await esbuild.build({
      stdin: { contents, resolveDir: repo, sourcefile: `${name}.ts`, loader: "ts" },
      absWorkingDir: repo,
      bundle: true,
      write: false,
      minify: true,
      platform: "browser",
      target: "es2022",
      format: "esm",
      metafile: true,
      logLevel: "silent",
      loader: { ".json": "json" },
    });
  } catch (error) {
    results[name] = { error: error.errors?.map((entry) => entry.text) ?? String(error) };
    continue;
  }
  const files = output.outputFiles.filter((file) => !file.path.endsWith(".map"));
  const raw = files.reduce((sum, file) => sum + file.contents.length, 0);
  const gzip = files.reduce((sum, file) => sum + gzipSync(file.contents, { level: 9 }).length, 0);
  const perPackage = new Map();
  for (const meta of Object.values(output.metafile.outputs)) {
    for (const [input, info] of Object.entries(meta.inputs ?? {})) {
      const pkg = packageOf(input);
      perPackage.set(pkg, (perPackage.get(pkg) ?? 0) + info.bytesInOutput);
    }
  }
  const top = [...perPackage.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  results[name] = {
    files: files.length,
    rawBytes: raw,
    gzipBytes: gzip,
    topPackages: Object.fromEntries(top.map(([pkg, bytes]) => [pkg, { bytes, percent: Number(((bytes / raw) * 100).toFixed(1)) }])),
    piAiPresent: perPackage.has("@earendil-works/pi-ai"),
    piAiBytes: perPackage.get("@earendil-works/pi-ai") ?? 0,
  };
}

// ---- Node-only dependency inventory (static, from the installed tree) ----
const piAiDist = resolve(repo, "node_modules/@earendil-works/pi-ai/dist");
const nodeSpecifierHits = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(path);
      continue;
    }
    if (!entry.name.endsWith(".js")) continue;
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(/(?:from\s+|require\()\s*["'](node:[^"']+)["']/g)) {
      nodeSpecifierHits.push({ file: path.slice(piAiDist.length + 1), specifier: match[1] });
    }
  }
};
walk(piAiDist);

const piAiPkg = JSON.parse(readFileSync(resolve(repo, "node_modules/@earendil-works/pi-ai/package.json"), "utf8"));
const nodeOnlyDeps = new Set([
  "@smithy/node-http-handler",
  "@aws-sdk/credential-provider-node",
  "http-proxy-agent",
  "https-proxy-agent",
]);
const deps = Object.keys(piAiPkg.dependencies ?? {}).map((name) => ({
  name,
  nodeOnlyDeclared: nodeOnlyDeps.has(name),
  installed: statSync(resolve(repo, "node_modules", name), { throwIfNoEntry: false })?.isDirectory() ?? false,
}));

const inventory = {
  nodeSpecifierHits,
  piAiDependencies: deps,
  // Files where pi-ai routes Node-only work through guarded/indirect imports.
  guardedNodeOnlyFiles: [
    "dist/env-api-keys.js (dynamic import of node:fs/os/path, guarded by typeof process.versions.node/bun)",
    "dist/auth/context.js (dynamic node:fs/promises + node:os, guarded)",
    "dist/utils/provider-env.js (require('node:fs') only inside the Bun-sandbox branch)",
    "dist/auth/oauth/load.js (variable-specifier import so bundlers skip node:http/node:crypto OAuth flows)",
    "dist/api/openai-codex-responses.js (process.getBuiltinModule('node:zlib') guarded; browser fallback)",
    "dist/cli.js (node:fs/readline/crypto, Node-only CLI entrypoint, not in browser graph)",
  ],
};

// ---- Node-only entrypoint boundary: these must NOT be imported in a browser ----
const boundaries = {};
for (const [name, contents] of Object.entries({
  "pi-ai/oauth": `export * from "@earendil-works/pi-ai/oauth";`,
  "pi-ai/bun-oauth": `export * from "@earendil-works/pi-ai/bun-oauth";`,
  "pi-ai/session-resources": `export * from "@earendil-works/pi-ai/session-resources";`,
})) {
  try {
    await esbuild.build({
      stdin: { contents, resolveDir: repo, sourcefile: `${name}.ts`, loader: "ts" },
      bundle: true,
      write: false,
      minify: true,
      platform: "browser",
      target: "es2022",
      format: "esm",
      logLevel: "silent",
    });
    boundaries[name] = { bundlesInBrowser: true, errors: [] };
  } catch (error) {
    boundaries[name] = {
      bundlesInBrowser: false,
      errors: (error.errors ?? []).map((entry) => entry.text).slice(0, 4),
    };
  }
}

const report = { generatedAt: new Date().toISOString(), esbuildVersion: esbuild.version, bundles: results, boundaries, inventory };
writeFileSync(outJson, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ bundles: results, nodeSpecifiers: nodeSpecifierHits.length, deps: deps.length }, null, 2));
