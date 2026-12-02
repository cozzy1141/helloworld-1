/**
 * OA-57A relink lock-in (G3/G6 of the dry-run audit).
 *
 * The 2026-12-02 dry run proved that replacing `src/app/main.tsx` wholesale with
 * the 57A branch version silently deletes the live-shell Pyodide wiring while
 * every pre-existing test (and `tsc`) stays green. This file exists purely to
 * make that regression loud: it pins the supply chain, the factory assignment,
 * the backend hand-off to `mountWave3App` and the 57A install call.
 *
 * Deliberately static (source-text) assertions: `main.tsx` needs a DOM at
 * runtime, and a static guard is exactly what catches "still compiles, feature
 * gone".
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repo = process.env.OA_REPO_ROOT ?? process.cwd();

function read(path: string): string {
  // OA_REPO_ROOT is the compiled harness dir; it copies src/ but not public/.
  // Fall back to the checkout root so this guard works in both harnesses.
  try {
    return readFileSync(join(repo, path), "utf8");
  } catch {
    return readFileSync(join(process.cwd(), path), "utf8");
  }
}

const mainSource = read("src/app/main.tsx");
const serverSource = read("src/index.js");

test("P1 live shell keeps the Pyodide factory assignment and index URL", () => {
  assert.match(mainSource, /const PYODIDE_INDEX = "\/proxy\/pyodide\/v314\.0\.7\/full\/";/);
  assert.match(mainSource, /globalThis as \{ __piPyodideFactory\?: PyodideFactory \}\)\.__piPyodideFactory = loadPyodideRuntime;/);
  assert.match(mainSource, /const loadPyodideRuntime: PyodideFactory = async \(\) => \{/);
});

test("P2 live shell keeps handing an execution backend to mountWave3App", () => {
  assert.match(mainSource, /import \{ PyodideBackend, type PyodideFactory \} from "\.\.\/execution\/backends\.ts";/);
  assert.match(mainSource, /const pyodide = new PyodideBackend\(\{ factory: loadPyodideRuntime \}\);/);
  assert.match(mainSource, /void mountWave3App\(root, \{ executionBackend: pyodide \}\);/);
});

test("P3 app entry still installs the 57A host bridge exactly once", () => {
  const installs = mainSource.match(/^installAppHostBridge\(\);$/gm) ?? [];
  assert.equal(installs.length, 1, "installAppHostBridge() must be called exactly once at module scope");
  assert.match(mainSource, /import \{ installAppHostBridge \} from "\.\/host-health\.ts";/);
});

test("P4 serving layer keeps the wasm-unsafe-eval CSP and the same-origin Pyodide proxy", () => {
  assert.match(serverSource, /'wasm-unsafe-eval'/);
  assert.match(serverSource, /var PYODIDE_PROXY_PREFIX = "\/proxy\/pyodide\/";/);
  assert.match(serverSource, /var PYODIDE_INDEX = '\/proxy\/pyodide\/v314\.0\.7\/full\/';/);
});

test("P5 no asset/build-surface rollback rode along with the relink", () => {
  // The relink is app-wiring only: no new script tags, no bundle path changes.
  const html = read("public/index.html");
  // Two CSP-hashed inline boot scripts + the logger + the module entry; no new tag may appear.
  assert.equal((html.match(/<script/g) ?? []).length, 4, "public/index.html keeps exactly its four script tags (2 inline + logger + module entry)");
  assert.match(html, /<script type="module" crossorigin src="\/assets\/wave3-app-[^"]+\.js"><\/script>/);
  assert.doesNotMatch(mainSource, /\/pyodide\.mjs\?v=/, "runtime URL must stay env/relative, never pinned to a CDN host");
  assert.doesNotMatch(mainSource, /cdn\.jsdelivr\.net/);
});
