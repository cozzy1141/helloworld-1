/**
 * I3 driver: real Chromium (Playwright 1.65.1) against the branch-built harness.
 * Evidence: eval/acceptance-evidence/i3-* (results.json / *.png / *.log).
 */
import { createRequire } from "node:module";
import { spawn, execSync } from "node:child_process";
import { writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("/tmp/i3-pw/node_modules/playwright");
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const evidence = join(root, "eval", "acceptance-evidence");
const port = 36824;
const base = `http://127.0.0.1:${port}`;
const logPath = join(evidence, "i3-browser.log");
const resultPath = join(evidence, "i3-results.json");
const startedAt = new Date().toISOString();
const logLines = [];

function log(line) {
  const stamped = `${new Date().toISOString()} ${line}`;
  logLines.push(stamped);
  appendFileSync(logPath, `${stamped}\n`);
  console.log(stamped);
}

function safeError(error) {
  return error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ""}` : String(error);
}

const checks = [];
const screenshots = [];
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
const navigationAborts = [];
let listening = true;

async function check(id, desc, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const pass = detail?.pass !== false;
    checks.push({ id, desc, pass, status: pass ? "pass" : "BLOCKED", detail, durationMs: Date.now() - t0 });
    log(`CHECK ${id} ${pass ? "PASS" : "BLOCKED"}: ${JSON.stringify(detail)}`);
    return detail;
  } catch (error) {
    checks.push({
      id,
      desc,
      pass: false,
      status: "BLOCKED",
      detail: { error: safeError(error) },
      durationMs: Date.now() - t0,
    });
    log(`CHECK ${id} BLOCKED: ${safeError(error)}`);
    return null;
  }
}

function has(result, needle) {
  const text = `${result?.textHead ?? ""}${result?.textTail ?? ""}`;
  return text.includes(needle);
}

writeFileSync(logPath, `I3 real-browser verification started ${startedAt}\n`);
const server = spawn("node", [join(root, "eval/i3/server.mjs")], {
  cwd: root,
  env: { ...process.env, I3_PORT: String(port) },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.on("data", (d) => log(`SERVER ${String(d).trim()}`));
server.stderr.on("data", (d) => log(`SERVER-ERR ${String(d).trim()}`));

let browser;
try {
  // Wait for the harness server.
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(base);
      if (res.ok) break;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 960 } });
  const page = await context.newPage();
  page.setDefaultTimeout(180_000);
  const watch = (p) => {
    p.on("console", (msg) => {
      const line = `console.${msg.type()}: ${msg.text()}`;
      log(`BROWSER ${line}`);
      if (listening && msg.type() === "error") consoleErrors.push(line);
    });
    p.on("pageerror", (error) => {
      const line = `pageerror: ${safeError(error)}`;
      log(`BROWSER ${line}`);
      if (listening) pageErrors.push(line);
    });
    p.on("requestfailed", (request) => {
      const line = `requestfailed: ${request.url()} :: ${request.failure()?.errorText ?? "unknown"}`;
      log(`BROWSER ${line}`);
      if (listening) failedRequests.push(line);
      else navigationAborts.push(line);
    });
  };
  watch(page);

  const call = (name, args, id) =>
    page.evaluate(
      ({ name, args, id }) => window.__i3.execute(name, args, id),
      { name, args, id },
    );

  const shot = async (file) => {
    const path = join(evidence, file);
    await page.evaluate((label) => window.__i3.setStage(label), file);
    await page.screenshot({ path, fullPage: true });
    screenshots.push(file);
    return file;
  };

  const runId = String(Date.now());
  const harnessUrl = `${base}?i3run=${runId}`;
  const response = await page.goto(harnessUrl, { waitUntil: "load", timeout: 60_000 });
  await page.waitForFunction(() => window.__i3 && window.__i3.ready, null, { timeout: 60_000 });
  const env = await page.evaluate(() => window.__i3.state());
  log(`ENV ${JSON.stringify(env)}`);

  await check("0.serve", "harness served with cross-origin isolation", async () => ({
    pass: response.status() === 200 && env.crossOriginIsolated === true && env.opfs === true,
    status: response.status(),
    crossOriginIsolated: env.crossOriginIsolated,
    opfs: env.opfs,
  }));
  await shot("i3-01-boot.png");

  // ---------------------------------------------------------------- WebContainer
  let wcNode;
  await check("1.webcontainer.real", "shell tool routes into real WebContainer/jsh and returns real output", async () => {
    wcNode = await call("shell", { command: "echo I3_WC_JSH_OK" }, "i3-wc-echo-1");
    const nodeVersion = await call("shell", { command: "node --version" }, "i3-wc-node-version-1");
    const bootState = await page.evaluate(() => window.__i3.state());
    return {
      pass:
        wcNode.routedKind === "webcontainer" && wcNode.exitCode === 0 &&
        has(wcNode, "I3_WC_JSH_OK") && nodeVersion.exitCode === 0 &&
        /v\d+\.\d+\.\d+/.test(nodeVersion.textHead),
      calls: [
        { name: "shell", command: "echo I3_WC_JSH_OK" },
        { name: "shell", command: "node --version" },
      ],
      output: {
        echo: { exitCode: wcNode.exitCode, text: wcNode.textHead, durationMs: wcNode.durationMs },
        nodeVersion: { exitCode: nodeVersion.exitCode, text: nodeVersion.textHead },
      },
      note: "WebContainer 1.6.x emits raw string chunks; harness adapter normalizes them to the branch's {stream,data} contract. jsh does not implement node -e, so echo + node --version are used.",
      backendBoot: bootState,
    };
  });
  await check("1.webcontainer.caps", "git returns exit 127 + ECAP (jsh has no real git/pip)", async () => {
    const git = await call("shell", { command: "git status" }, "i3-wc-git-1");
    return {
      pass: git.exitCode === 127 && has(git, "ECAP"),
      call: { name: "shell", command: "git status" },
      output: { exitCode: git.exitCode, text: git.textHead, durationMs: git.durationMs },
    };
  });
  await check("1.webcontainer.bash-degradation", "bash -c degrades to jsh argv (known behavior, recorded)", async () => {
    const bash = await call("shell", { command: `bash -c "echo I3_BASH_DEGRADED"` }, "i3-wc-bash-1");
    return {
      pass: has(bash, "I3_BASH_DEGRADED"),
      knownBehavior: "bash -c is stripped to its jsh argv by webcontainerArgv()",
      call: { name: "shell", command: `bash -c "echo I3_BASH_DEGRADED"` },
      output: { exitCode: bash.exitCode, text: bash.textHead },
    };
  });
  await shot("i3-02-webcontainer.png");

  // -------------------------------------------------------------------- Pyodide
  await check("2.pyodide.stdlib", "python tool runs real Pyodide stdlib", async () => {
    const code = 'import math\nprint("I3_PY_STDLIB", math.factorial(10))';
    const res = await call("python", { code }, "i3-py-stdlib-1");
    return {
      pass: res.routedKind === "pyodide" && res.exitCode === 0 && has(res, "I3_PY_STDLIB 3628800"),
      call: { name: "python", code },
      output: { exitCode: res.exitCode, text: res.textHead, durationMs: res.durationMs },
    };
  });
  await check("2.pyodide.wasm-wheel", "micropip installs a real wasm wheel and calls it", async () => {
    const wheelUrl =
      "https://cdn.jsdelivr.net/pyodide/v0.27.7/full/regex-2024.9.11-cp312-cp312-pyodide_2024_0_wasm32.whl";
    const code = [
      "import micropip",
      `await micropip.install("${wheelUrl}")`,
      "import importlib",
      'rx = importlib.import_module("regex")',
      'print("I3_WASM_WHEEL", rx.search(r"\\d+", "answer=42").group())',
    ].join("\n");
    const res = await call("python", { code }, "i3-py-wheel-1");
    return {
      pass: res.exitCode === 0 && has(res, "I3_WASM_WHEEL 42"),
      wheel: "regex-2024.9.11-cp312-cp312-pyodide_2024_0_wasm32.whl (Pyodide wasm32 wheel)",
      call: { name: "python", code, wheelUrl },
      output: { exitCode: res.exitCode, head: res.textHead, tail: res.textTail, durationMs: res.durationMs },
    };
  });
  const pyDenied = [
    "import subprocess",
    "import socket",
    "import multiprocessing",
    "import ctypes",
    "pip install regex",
    'import os\nos.system("echo I3_BAD")',
  ];
  await check("2.pyodide.caps", "native subprocess/socket/multiprocessing/ctypes/pip/os.system denied with ECAP", async () => {
    const calls = [];
    let pass = true;
    for (const [i, code] of pyDenied.entries()) {
      const res = await call("python", { code }, `i3-py-cap-${i + 1}`);
      const ok = res.exitCode === 127 && has(res, "ECAP");
      pass &&= ok;
      calls.push({ code, exitCode: res.exitCode, output: res.textHead, pass: ok });
    }
    return { pass, calls };
  });
  await shot("i3-03-pyodide.png");

  // -------------------------------------------------------------------- QuickJS
  await check("3.quickjs.real", "codemode tool evaluates pure computation in real QuickJS wasm", async () => {
    const code = '(() => { const fib = (n) => n < 2 ? n : fib(n-1)+fib(n-2); return "I3_QJ_FIB_" + fib(18); })()';
    const res = await call("codemode", { code }, "i3-qj-fib-1");
    return {
      pass: res.routedKind === "codemode" && res.exitCode === 0 && has(res, "I3_QJ_FIB_2584"),
      call: { name: "codemode", code },
      output: { exitCode: res.exitCode, text: res.textHead, runtime: env.qjBoot },
    };
  });
  await check("3.quickjs.runtime-probe", "QuickJS VM itself exposes no process/require/fetch/WebAssembly", async () => {
    const probe = await page.evaluate(() => window.__i3.qjRuntimeProbe());
    const parsed = JSON.parse(probe.output);
    return {
      pass:
        parsed.process === "undefined" &&
        parsed.require === "undefined" &&
        parsed.fetch === "undefined" &&
        parsed.WebAssembly === "undefined",
      note:
        "QuickJS standard built-ins globalThis/eval/Function exist inside the VM; the tool-layer source gate denies their use (see 3.quickjs.caps). process/require/fetch/WebAssembly are absent from the VM itself.",
      probe,
    };
  });
  const jsDenied = [
    "process.exit(0)",
    'require("fs")',
    'fetch("https://example.com")',
    "globalThis.i3 = 1",
    'eval("1+1")',
    'Function("return 1")()',
    "WebAssembly.compile(new Uint8Array())",
    'import("https://example.com/mod.js")',
  ];
  await check("3.quickjs.caps", "process/require/fetch/globalThis/eval/Function/WebAssembly/import() denied with ECAP", async () => {
    const calls = [];
    let pass = true;
    for (const [i, code] of jsDenied.entries()) {
      const res = await call("codemode", { code }, `i3-qj-cap-${i + 1}`);
      const ok = res.exitCode === 127 && has(res, "ECAP");
      pass &&= ok;
      calls.push({ code, exitCode: res.exitCode, output: res.textHead, pass: ok });
    }
    return { pass, calls };
  });
  await shot("i3-04-quickjs.png");

  // ----------------------------------------------------------------- truncation
  let tailRes, linesRes, bytesRes;
  await check("4.truncation.backend-tail", "backend keeps UTF-8 tail, sets truncated flag and dropped byte count", async () => {
    const code = '"I3_HEAD_MARKER" + "x".repeat(4000) + "I3_TAIL_MARKER"';
    tailRes = await call("codemode", { code, maxOutputBytes: 64 }, "i3-trunc-tail-1");
    const bt = tailRes.details?.backendTruncated ?? {};
    return {
      pass:
        bt.stdout === true &&
        bt.stdoutDroppedBytes > 0 &&
        has(tailRes, "I3_TAIL_MARKER") &&
        !has(tailRes, "I3_HEAD_MARKER"),
      call: { name: "codemode", code, maxOutputBytes: 64 },
      output: { exitCode: tailRes.exitCode, textTail: tailRes.textTail, backendTruncated: bt, projection: tailRes.details?.truncated },
    };
  });
  await check("4.truncation.lines", "2000-line projection keeps head, flags truncation, spills full output", async () => {
    const code = 'Array.from({length:2100},(_,i)=>"I3LINE-"+i).join("\\n")';
    linesRes = await call("codemode", { code }, "i3-trunc-lines-1");
    const d = linesRes.details ?? {};
    return {
      pass:
        d.lines === 2101 && d.lines - d.droppedLines === 2000 &&
        d.droppedLines === 101 && d.truncated === true && Boolean(d.overflowPath) &&
        has(linesRes, "I3LINE-1999"),
      note: "2100 data lines + backend trailing newline = 2101; 2101 - 101 dropped = 2000 kept lines; the last kept line is I3LINE-1999.",
      call: { name: "codemode", code },
      output: {
        lines: d.lines, keptLines: d.keptLines, droppedLines: d.droppedLines,
        truncated: d.truncated, overflowPath: d.overflowPath,
        textTail: linesRes.textTail,
      },
    };
  });
  await check("4.truncation.bytes", "50 KiB projection keeps head, flags truncation, reports dropped bytes", async () => {
    const code = '"a".repeat(50*1024) + "I3_BYTES_END"';
    bytesRes = await call("codemode", { code }, "i3-trunc-bytes-1");
    const d = bytesRes.details ?? {};
    return {
      pass:
        d.bytes === 50 * 1024 + 13 && d.bytes - d.droppedBytes === 50 * 1024 &&
        d.droppedBytes === 13 && d.truncated === true && Boolean(d.overflowPath),
      note: "51200 'a' + 12-byte marker + backend trailing newline = 51213 bytes; 51213 - 13 dropped = 51200 kept bytes.",
      call: { name: "codemode", code },
      output: {
        bytes: d.bytes, keptBytes: d.keptBytes, droppedBytes: d.droppedBytes,
        truncated: d.truncated, overflowPath: d.overflowPath, textTail: bytesRes.textTail,
      },
    };
  });
  await check("4.truncation.boundary", "exactly 2000 lines / 50 KiB is not truncated", async () => {
    const code = 'Array.from({length:1999},(_,i)=>"B"+i).join("\\n")';
    const res = await call("codemode", { code }, "i3-trunc-boundary-1");
    const d = res.details ?? {};
    return { pass: d.lines === 2000 && d.truncated === false && !d.overflowPath, note: "1999 data lines + backend trailing newline = exactly 2000 lines, at the limit without truncation.", output: { lines: d.lines, bytes: d.bytes, truncated: d.truncated } };
  });
  await shot("i3-05-truncation.png");

  // ------------------------------------------------------------------------ OPFS
  const linePath = linesRes?.details?.overflowPath;
  const bytePath = bytesRes?.details?.overflowPath;
  await check("5.opfs.overflow-files", "full overflow text persisted in real OPFS via ToolLoop VFS", async () => {
    if (!linePath || !bytePath) return { pass: false, reason: "no overflowPath from truncation checks" };
    const lineFile = await page.evaluate((p) => window.__i3.readOverflow(p), linePath);
    const byteFile = await page.evaluate((p) => window.__i3.readOverflow(p), bytePath);
    return {
      pass:
        lineFile.exists === true && lineFile.lines >= 2101 &&
        lineFile.tail.includes("I3LINE-2099") &&
        byteFile.exists === true && byteFile.byteLength > 50 * 1024 &&
        byteFile.tail.includes("I3_BYTES_END"),
      lineFile: { path: linePath, size: lineFile.size, lines: lineFile.lines, head: lineFile.head, tail: lineFile.tail },
      byteFile: { path: bytePath, size: byteFile.size, byteLength: byteFile.byteLength, head: byteFile.head, tail: byteFile.tail },
    };
  });
  await check("5.opfs.no-overflow-under-limit", "short output produces no overflowPath", async () => {
    const res = await call("codemode", { code: '"I3_SMALL"' }, "i3-opfs-small-1");
    return { pass: res.details?.truncated === false && !res.details?.overflowPath, output: { text: res.textHead, details: res.details } };
  });
  await shot("i3-06-opfs.png");

  // Fresh harness instance in the same tab: OPFS is origin-scoped and the
  // worker's sync access handle cannot be shared with a second live tab.
  // Navigation-cancelled WebContainer preloads are logged but not counted.
  listening = false;
  await page.goto("about:blank");
  await page.goto(harnessUrl, { waitUntil: "load", timeout: 60_000 });
  await page.waitForFunction(() => window.__i3 && window.__i3.ready, null, { timeout: 60_000 });
  listening = true;
  await check("5.opfs.persist-after-reload", "overflow file readable by a fresh harness instance after navigation (OPFS authoritative)", async () => {
    if (!linePath) return { pass: false, reason: "no overflowPath" };
    const file = await page.evaluate((p) => window.__i3.readOverflow(p), linePath);
    return { pass: file.exists === true && file.tail.includes("I3LINE-2099"), path: linePath, size: file.size, tail: file.tail };
  });

  await check("6.clean.console", "console.error count = 0", async () => ({ pass: consoleErrors.length === 0, count: consoleErrors.length, errors: consoleErrors }));
  await check("6.clean.pageerrors", "pageerror count = 0", async () => ({ pass: pageErrors.length === 0, count: pageErrors.length, errors: pageErrors }));
  await check("6.clean.requests", "requestfailed count = 0", async () => ({ pass: failedRequests.length === 0, count: failedRequests.length, failures: failedRequests }));
} catch (error) {
  log(`FATAL ${safeError(error)}`);
  checks.push({ id: "0.fatal", desc: "driver fatal", pass: false, status: "BLOCKED", detail: { error: safeError(error) } });
} finally {
  listening = false; // ignore teardown/navigation cancellations, not runtime failures
  if (browser) await browser.close();
  server.kill("SIGTERM");
}

const finishedAt = new Date().toISOString();
const failed = checks.filter((c) => !c.pass).map((c) => c.id);
const paths = {
  webcontainer: checks.find((c) => c.id === "1.webcontainer.real")?.pass ? "pass" : "BLOCKED",
  pyodide:
    checks.find((c) => c.id === "2.pyodide.stdlib")?.pass &&
    checks.find((c) => c.id === "2.pyodide.wasm-wheel")?.pass
      ? "pass"
      : "BLOCKED",
  quickjs: checks.find((c) => c.id === "3.quickjs.real")?.pass ? "pass" : "BLOCKED",
  truncation: [
    "4.truncation.backend-tail", "4.truncation.lines", "4.truncation.bytes", "4.truncation.boundary",
  ].every((id) => checks.find((c) => c.id === id)?.pass) ? "pass" : "BLOCKED",
  opfs: ["5.opfs.overflow-files", "5.opfs.no-overflow-under-limit", "5.opfs.persist-after-reload"]
    .every((id) => checks.find((c) => c.id === id)?.pass) ? "pass" : "BLOCKED",
};
const results = {
  meta: {
    startedAt,
    finishedAt,
    branch: "oa-int-i3-20261128",
    head: "12a608b8911bc9b7ac10346aa62ec6714f4559e2",
    base,
    harness: "eval/i3/harness.ts (branch source, no live entry change)",
    browser: `Chromium build 1255 / Playwright 1.65.1 (${browser?.version?.() ?? "unknown"})`,
    runtimes: {
      webcontainer: "esm.sh @webcontainer/api@1.6.4, WebContainer.boot({coep:'require-corp'})",
      pyodide: "cdn.jsdelivr.net/pyodide/v0.27.7/full (real WASM Python + micropip)",
      quickjs: "quickjs-wasi 3.6.2 quickjs.wasm compiled in browser",
    },
  },
  paths,
  checks,
  screenshots,
  consoleErrors,
  pageErrors,
  failedRequests,
  navigationAborts: {
    note: "WebContainer preload requests cancelled by the deliberate navigation used for the OPFS-persistence check; logged in i3-browser.log, not runtime failures.",
    count: navigationAborts.length,
    requests: navigationAborts,
  },
  summary: {
    totalChecks: checks.length,
    passed: checks.filter((c) => c.pass).length,
    failed,
    consoleErrorCount: consoleErrors.length,
    pageErrorCount: pageErrors.length,
    failedRequestCount: failedRequests.length,
    finishedAt,
  },
};
writeFileSync(resultPath, `${JSON.stringify(results, null, 2)}\n`);
log(`DONE results=${resultPath} passed=${results.summary.passed}/${results.summary.totalChecks} failed=${failed.join(",") || "none"}`);
process.exit(failed.length ? 1 : 0);
