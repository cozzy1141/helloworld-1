/**
 * OA-LAB-DV1 (reports/oa-lab-dv1-20261206.md) — pre-existing /lab
 * "运行项目" failure found by conv 3745 (OA-DARK-POSTMERGE-PASS, DV-1):
 * clicking 运行项目 with the static template spawned
 * `node /workspace/server.js` and exited 1 with MODULE_NOT_FOUND
 * (3/3 in production, unrelated to the dark-theme diff).
 *
 * Root cause (proved live pre-fix, see report): in a WebContainer
 * process, `/workspace` is only the fs-API mount view; the process
 * cwd resolves to the real `/home/<container-id>/workspace`.
 * `fs.existsSync('/workspace/server.js') === false` while a relative
 * `server.js` under spawn cwd `/workspace` resolves and reads fine.
 * Absolute entry paths and an absolute `root='/workspace'` inside
 * the static template therefore cannot work in-process.
 *
 * Locked here:
 *  D1 — static/node template entry args are relative (`server.js`,
 *       `main.js`), never `/workspace/...`.
 *  D2 — the static server template roots file reads at
 *       `process.cwd()`, not the literal `/workspace`.
 *  D3 — run() normalises any `/workspace/...` spawn argument to a
 *       relative path (custom spec callers included), via a fake
 *       WebContainer factory in jsdom recording the real spawn call.
 *  D4 — the extracted static server.js actually serves files when
 *       run with node in a temp dir (cwd-relative root).
 *  D5 — CONTAINER_CSP frame-src allows the current WebContainer
 *       preview domain `https://*.webcontainer-api.io`
 *       (`*.local-corp.webcontainer-api.io` server-ready URLs);
 *       without it the preview iframe is CSP-blocked (proved live:
 *       iframe blocked page, responseStatus=0, no network row;
 *       adding it renders the served page and its app.js runs).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (
    html: string,
    options: {
      url?: string;
      runScripts?: string;
      beforeParse?: (win: any) => void;
    },
  ) => { window: any };
};

function srcPath(): string {
  const candidates = [
    process.env.OA_REPO_ROOT ? join(process.env.OA_REPO_ROOT, "src", "index.js") : "",
    join(process.cwd(), "src", "index.js"),
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js"),
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "index.js"),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error(`src/index.js not found (tried ${candidates.join(", ")})`);
}

function readSrc(): string {
  return readFileSync(srcPath(), "utf8");
}

function rawTemplate(src: string, name: string, endMarker: string): string {
  const marker = `var ${name} = \``;
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `${name} 定义未找到`);
  const bodyStart = start + marker.length;
  const end = src.indexOf(endMarker, bodyStart);
  assert.ok(end >= 0, `${name} 结束标记未找到`);
  return src.slice(bodyStart, end);
}

function evalTemplate(raw: string): string {
  return new Function("return `" + raw + "`;")() as string;
}

const SRC = readSrc();
const RAW_LAB = rawTemplate(SRC, "LAB_HTML", "`;\nfunction labReply");
const LAB_HTML = evalTemplate(RAW_LAB);

test("D1/D2: templates use relative entry args and a cwd-relative static root", () => {
  assert.ok(!RAW_LAB.includes("${"), "LAB_HTML gained ${} interpolation");
  assert.ok(LAB_HTML.includes("args: ['server.js']"), "static template entry must be relative 'server.js'");
  assert.ok(LAB_HTML.includes("args: ['main.js']"), "node template entry must be relative 'main.js'");
  assert.ok(!LAB_HTML.includes("args: ['/workspace/server.js']"), "static entry still absolute /workspace/server.js");
  assert.ok(!LAB_HTML.includes("args: ['/workspace/main.js']"), "node entry still absolute /workspace/main.js");
  assert.ok(LAB_HTML.includes("const root = process.cwd();"), "static server must root reads at process.cwd()");
  assert.ok(!LAB_HTML.includes("const root = '/workspace';"), "static server still roots at literal /workspace");
  // spawn cwd stays /workspace: WebContainer translates it to the real
  // workdir, so relative entries resolve against the mounted files.
  assert.ok(LAB_HTML.includes("var cwd = spec.cwd || '/workspace';"), "spawn cwd default must stay /workspace");
});

test("D5: CONTAINER_CSP frame-src allows *.webcontainer-api.io preview domain", () => {
  assert.ok(
    SRC.includes("\"frame-src https://stackblitz.com https://*.webcontainer.io https://*.webcontainer-api.io https://*.stackblitz.io\""),
    "CONTAINER_CSP frame-src must include https://*.webcontainer-api.io (server-ready preview domain)",
  );
  // /lab reuses CONTAINER_CSP, so the fix reaches the lab preview iframe.
  assert.match(SRC, /var LAB_CSP = CONTAINER_CSP;/);
});

type SpawnCall = { command: string; args: string[]; cwd?: string };
type MountCall = { tree: any };

function makeLab() {
  const spawns: SpawnCall[] = [];
  const mounts: MountCall[] = [];
  const fakeProc = {
    output: {
      getReader: () => ({ read: () => Promise.resolve({ done: true, value: undefined }) }),
    },
    exit: Promise.resolve(0),
    kill() {},
  };
  const fakeWc: any = {
    on() {},
    mount: (tree: any) => {
      mounts.push({ tree });
      return Promise.resolve();
    },
    spawn: (command: string, args: string[], opts?: { cwd?: string }) => {
      spawns.push({ command, args: [...args], cwd: opts?.cwd });
      return Promise.resolve(fakeProc);
    },
  };
  const dom = new JSDOM(LAB_HTML, {
    url: "http://127.0.0.1:8911/lab",
    runScripts: "dangerously",
    beforeParse(win: any) {
      // ensureBoot() refuses to boot without cross-origin isolation;
      // jsdom has none, so declare it (the factory below is fake anyway).
      Object.defineProperty(win, "crossOriginIsolated", { value: true, configurable: true });
      win.__piWebContainerFactory = () => Promise.resolve({ boot: async () => fakeWc });
    },
  });
  return { dom, win: dom.window, spawns, mounts };
}

test("D3: run() normalises /workspace/-prefixed spawn args to relative paths", async () => {
  const { dom, win, spawns, mounts } = makeLab();
  try {
    const r: any = await win.__piLabRun({
      template: "static",
      files: { "/workspace/server.js": "console.log(1)", "/workspace/src/x.js": "x" },
      command: "node",
      args: ["/workspace/server.js"],
      install: false,
    });
    assert.equal(r.exitCode, 0, `fake run must succeed: ${JSON.stringify(r)}`);
    assert.deepEqual(spawns, [{ command: "node", args: ["server.js"], cwd: "/workspace" }]);
    // mount tree keeps the workspace/ top-level view (fs-API side unchanged)
    const tree = mounts[0].tree;
    assert.equal(tree.workspace.directory["server.js"].file.contents, "console.log(1)");
    assert.equal(tree.workspace.directory.src.directory["x.js"].file.contents, "x");
  } finally {
    dom.window.close();
  }
});

test("D3b: default template entries spawn relative (static + node), bare /workspace -> '.'", async () => {
  const a = makeLab();
  try {
    const r: any = await a.win.__piLabRun({ template: "static", install: false });
    assert.equal(r.exitCode, 0, JSON.stringify(r));
    assert.deepEqual(a.spawns[0].args, ["server.js"]);
  } finally {
    a.dom.window.close();
  }

  const b = makeLab();
  try {
    const r: any = await b.win.__piLabRun({
      template: "node",
      files: { "/workspace/main.js": "console.log(2)" },
      args: ["/workspace"],
      install: false,
    });
    assert.equal(r.exitCode, 0, JSON.stringify(r));
    assert.deepEqual(b.spawns[0].args, ["."]);
  } finally {
    b.dom.window.close();
  }
});

function extractStaticServer(): string {
  const startMarker = "'/workspace/server.js':\n`";
  const start = LAB_HTML.indexOf(startMarker);
  assert.ok(start >= 0, "static server.js template not found in LAB_HTML");
  const bodyStart = start + startMarker.length;
  const end = LAB_HTML.indexOf("\n`,", bodyStart);
  assert.ok(end > bodyStart, "static server.js template end not found");
  return LAB_HTML.slice(bodyStart, end);
}

test("D4: extracted static server.js serves mounted files from cwd (real node)", async () => {
  const serverCode = extractStaticServer();
  assert.ok(!serverCode.includes("'/workspace'"), "server code must not reference literal /workspace");
  const dir = mkdtempSync(join(tmpdir(), "oa-lab-dv1-"));
  let proc: ChildProcess | undefined;
  try {
    writeFileSync(join(dir, "server.js"), serverCode);
    writeFileSync(join(dir, "index.html"), "DV1-MARKER-OK");
    proc = spawn(process.execPath, ["server.js"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let body = "";
    const deadline = Date.now() + 8000;
    let lastErr = "";
    while (Date.now() < deadline) {
      try {
        const res = await fetch("http://127.0.0.1:3000/");
        body = await res.text();
        if (body.includes("DV1-MARKER-OK")) break;
        lastErr = `HTTP ${res.status} body=${body.slice(0, 80)}`;
      } catch (e: any) {
        lastErr = String(e && e.message || e);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(body.includes("DV1-MARKER-OK"), `static server did not serve index.html from cwd (${lastErr})`);
  } finally {
    if (proc) proc.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
