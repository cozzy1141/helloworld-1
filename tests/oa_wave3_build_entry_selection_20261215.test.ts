/**
 * OA-WAVE3-ENTRY-20261215: release build must select the bundle produced by
 * this build, not an older wave3-app-*.js that happens to sort first and also
 * contains the mcp-server-retry marker (beta-readiness finding B2).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.OA_REPO_ROOT || path.join(HERE, "..");

function makeIndex(entry: string): string {
  return [
    "<!doctype html>",
    "<html>",
    "  <head>",
    `    <script type="module" crossorigin src="/assets/${entry}"></script>`,
    "  </head>",
    '  <body><div id="app"></div></body>',
    "</html>",
    "",
  ].join("\n");
}

function makeRepo(opts: { emitted: string[] }): { repo: string; bin: string; tmp: string } {
  const root = mkdtempSync(path.join(tmpdir(), "oa-wave3-release-test-"));
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const tmp = path.join(root, "tmp");
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  mkdirSync(path.join(repo, "public", "assets"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(tmp, { recursive: true });

  copyFileSync(path.join(REPO, "scripts", "build-wave3-release.sh"), path.join(repo, "scripts", "build-wave3-release.sh"));
  copyFileSync(path.join(REPO, "scripts", "wave3_entry.py"), path.join(repo, "scripts", "wave3_entry.py"));

  // Pre-existing stale entry: lexicographically earlier and carries the marker.
  writeFileSync(path.join(repo, "public", "assets", "wave3-app-AAA-old.js"), 'console.log("mcp-server-retry old");\n');
  writeFileSync(path.join(repo, "public", "index.html"), makeIndex("wave3-app-AAA-old.js"));

  const emitLines = opts.emitted.map((name) =>
    `printf 'console.log("mcp-server-retry ${name}");\\n' > "$out/assets/${name}"`
  );
  const npm = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'out=""',
    'while [ $# -gt 0 ]; do',
    '  if [ "$1" = "--outDir" ]; then out="$2"; shift 2; else shift; fi',
    "done",
    '[ -n "$out" ] || { echo "fake npm: missing --outDir" >&2; exit 2; }',
    'mkdir -p "$out/assets"',
    ...emitLines,
    'printf "console.log(1);\\n" > "$out/assets/wave3-app-chunk-xyz.js"',
    "",
  ].join("\n");
  const npmPath = path.join(bin, "npm");
  writeFileSync(npmPath, npm);
  chmodSync(npmPath, 0o755);
  return { repo, bin, tmp };
}

function runRelease(repo: string, bin: string, tmp: string, args: string[] = []) {
  return spawnSync("bash", [path.join(repo, "scripts", "build-wave3-release.sh"), ...args], {
    cwd: repo,
    encoding: "utf-8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp },
  });
}

test("release build switches to this build's entry even when stale marker bundles exist", () => {
  const { repo, bin, tmp } = makeRepo({ emitted: ["wave3-app-tXnz1aet.js"] });
  try {
    const r = runRelease(repo, bin, tmp);
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const html = readFileSync(path.join(repo, "public", "index.html"), "utf-8");
    assert.match(html, /src="\/assets\/wave3-app-tXnz1aet\.js"/);
    assert.doesNotMatch(html, /wave3-app-AAA-old\.js/);
    assert.equal(
      readFileSync(path.join(repo, "public", "assets", "wave3-app-tXnz1aet.js"), "utf-8"),
      'console.log("mcp-server-retry wave3-app-tXnz1aet.js");\n'
    );
    // Old bundles stay on disk for legacy fixtures, but are not selected.
    assert.match(r.stdout, /wave3 release entry: \/assets\/wave3-app-tXnz1aet\.js/);
  } finally {
    rmSync(path.dirname(repo), { recursive: true, force: true });
  }
});

test("release build rejects an ambiguous fresh build without touching public/index.html", () => {
  const { repo, bin, tmp } = makeRepo({ emitted: ["wave3-app-One11111.js", "wave3-app-Two22222.js"] });
  try {
    const before = readFileSync(path.join(repo, "public", "index.html"), "utf-8");
    const r = runRelease(repo, bin, tmp);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /expected exactly one wave3-app bundle/);
    assert.equal(readFileSync(path.join(repo, "public", "index.html"), "utf-8"), before);
  } finally {
    rmSync(path.dirname(repo), { recursive: true, force: true });
  }
});

test("release build fails when this build emits no marker bundle", () => {
  const { repo, bin, tmp } = makeRepo({ emitted: [] });
  try {
    const before = readFileSync(path.join(repo, "public", "index.html"), "utf-8");
    const r = runRelease(repo, bin, tmp);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /no wave3-app bundle containing/);
    assert.equal(readFileSync(path.join(repo, "public", "index.html"), "utf-8"), before);
  } finally {
    rmSync(path.dirname(repo), { recursive: true, force: true });
  }
});

test("static guards: isolated temp build output and no stale public/assets search", () => {
  const build = readFileSync(path.join(REPO, "scripts", "build-wave3-release.sh"), "utf-8");
  assert.match(build, /npm run build:wave3 -- --outDir "\$build_dir"/);
  assert.match(build, /wave3_entry\.py select --dir "\$build_dir\/assets"/);
  assert.doesNotMatch(build, /find public\/assets .*wave3-app-\*\.js/);
  assert.doesNotMatch(build, /grep -q 'mcp-server-retry' "public\/assets\/\$candidate"/);

  // In the full suite OA_REPO_ROOT points at the temp tsc output, which has no
  // vite.config.ts; only assert when reading from the real repository root.
  const vitePath = path.join(REPO, "vite.config.ts");
  if (existsSync(vitePath)) {
    assert.match(readFileSync(vitePath, "utf-8"), /publicDir:\s*false/);
  }
});

test("freshness check fails when committed live bundle lags source build", () => {
  const { repo, bin, tmp } = makeRepo({ emitted: ["wave3-app-tXnz1aet.js"] });
  try {
    const before = readFileSync(path.join(repo, "public", "index.html"), "utf-8");
    const r = runRelease(repo, bin, tmp, ["--check"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /STALE committed bundle/);
    assert.equal(readFileSync(path.join(repo, "public", "index.html"), "utf-8"), before);
  } finally {
    rmSync(path.dirname(repo), { recursive: true, force: true });
  }
});

test("freshness check passes after release build switches to this source build", () => {
  const { repo, bin, tmp } = makeRepo({ emitted: ["wave3-app-tXnz1aet.js"] });
  try {
    const rel = runRelease(repo, bin, tmp);
    assert.equal(rel.status, 0, `stdout:\n${rel.stdout}\nstderr:\n${rel.stderr}`);
    const r = runRelease(repo, bin, tmp, ["--check"]);
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /wave3 bundle fresh: \/assets\/wave3-app-tXnz1aet\.js/);
  } finally {
    rmSync(path.dirname(repo), { recursive: true, force: true });
  }
});
