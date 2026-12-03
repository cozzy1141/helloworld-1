#!/usr/bin/env node
/**
 * OA-WEBCONTAINER-FILEIO-GATES —— 真机信号采集器（agent-browser）。
 *
 * 只做「采集」，不做判定：把 page.coi / page.sab / sharedWorker.sab /
 * 桥实现体 ACAO 头（逐 URL、两种 Origin 实测）与分层文件 IO 探针结果写成
 * `signals.json`（schema oa.fileio.gates/signals@1），判定统一交给
 * `tests/oa_webcontainer_fileio_gates_20261202.test.ts` 的同一份模型。
 *
 * 约束：
 *  - 不修改 src/**：只用页面已有钩子（__piLabRun / __piWebContainerFactory /
 *    __piLabBootState / __piLabCaps）。
 *  - 不使用任何真实密钥；只打本地 wrangler /lab。
 *  - 截图/日志/请求清单全部落 --out 目录（后续由 run 脚本补 MANIFEST + sha256）。
 *
 * 用法：
 *   node tests/oa_webcontainer_fileio_gates_real_20261202.mjs \
 *     --base-url http://127.0.0.1:8904 --out reports/oa-webcontainer-fileio-gates-20261202-evidence/real
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import path from "node:path";

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const BASE = arg("base-url", "http://127.0.0.1:8904").replace(/\/$/, "");
const OUT = arg("out", "reports/oa-webcontainer-fileio-gates-20261202-evidence/real");
const SESSION = arg("session", "fileio-gates");
const AB = process.env.AGENT_BROWSER_BIN || "agent-browser";
const READ_TOKEN = `GATE-SENTINEL-${Date.now().toString(36).toUpperCase()}`;
const WRITE_TOKEN = `GATE-WRITE-${Date.now().toString(36).toUpperCase()}`;
const APP_ORIGIN = new URL(BASE).origin;
const KNOWN_CONSOLE = [/cloudflare/i, /beacon/i, /cdn-cgi\/challenge/i];

mkdirSync(OUT, { recursive: true });

function ab(args, { input, allowFail = false } = {}) {
  try {
    return execFileSync(AB, ["--session", SESSION, ...args], {
      encoding: "utf8",
      input,
      maxBuffer: 128 * 1024 * 1024,
      env: process.env,
      timeout: 240_000,
    });
  } catch (e) {
    if (allowFail) return String(e.stdout || "");
    throw new Error(`agent-browser ${args.join(" ")} 失败: ${String(e.stderr || e.message).slice(0, 800)}`);
  }
}

function abJson(args, opts) {
  const out = ab([...args, "--json"], opts);
  const line = out.trim().split("\n").filter(Boolean).pop() || "{}";
  const parsed = JSON.parse(line);
  if (parsed.success === false) throw new Error(`${args.join(" ")} 失败: ${parsed.error}`);
  return parsed.data;
}

/** 执行脚本并解析其返回的 JSON 字符串。 */
function evalJson(script) {
  const data = abJson(["eval", "--stdin"], { input: script });
  return JSON.parse(data.result);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpProbe(url, origin) {
  return new Promise((resolve) => {
    const mod = url.startsWith("https:") ? https : http;
    const req = mod.request(
      url,
      {
        method: "GET",
        headers: { Origin: origin, "User-Agent": "oa-fileio-gates/1.0", Accept: "*/*" },
        timeout: 30_000,
      },
      (res) => {
        const h = res.headers;
        res.resume();
        resolve({
          status: res.statusCode ?? null,
          acao: h["access-control-allow-origin"] ?? null,
          corp: h["cross-origin-resource-policy"] ?? null,
          coep: h["cross-origin-embedder-policy"] ?? null,
          contentType: h["content-type"] ?? null,
          allowCredentials: h["access-control-allow-credentials"] ?? null,
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ status: null, error: String(e.message || e) }));
    req.end();
  });
}

/** 只有这些 kind 才是「桥实现体」；bootstrap/semver 是 CDN 上的通用 ES 资源。 */
const BEARING_KINDS = new Set(["bridge-impl-body", "bridge-fetch-worker", "bridge-bin-index", "bridge-inner-doc"]);

function classifyImpl(url) {
  if (/webcontainer\.[0-9a-z]+\.js/i.test(url)) return "bridge-impl-body";
  if (/fetch\.worker\./i.test(url)) return "bridge-fetch-worker";
  if (/full_bin_index/i.test(url)) return "bridge-bin-index";
  if (/iframe\.[0-9a-z]+\.html/i.test(url)) return "bridge-inner-doc";
  if (/headless-/i.test(url)) return "bridge-bootstrap";
  return "bridge-related";
}

// ── 页面内探针脚本（只读既有钩子） ──────────────────────────────────

const ENV_PROBE = `
(async () => {
  const probeSharedWorker = () => new Promise((resolve) => {
    const code = 'self.onconnect = (e) => { const p = e.ports[0]; let sab; try { new SharedArrayBuffer(8); sab = true; } catch (err) { sab = false; } p.postMessage({ created: true, sab: sab, coi: self.crossOriginIsolated, typeofSAB: typeof SharedArrayBuffer, error: null }); };';
    try {
      const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
      const w = new SharedWorker(url, { name: "fileio-gates-" + Date.now() });
      const t = setTimeout(() => resolve({ created: true, sab: null, coi: null, error: "timeout: SharedWorker 无回包" }), 8000);
      w.port.onmessage = (e) => { clearTimeout(t); resolve(e.data); };
      w.port.start();
    } catch (err) {
      resolve({ created: false, sab: null, coi: null, error: String(err && err.message || err) });
    }
  });
  const sw = await probeSharedWorker();
  const caps = window.__piLabCaps ? window.__piLabCaps() : null;
  return JSON.stringify({
    page: { coi: !!self.crossOriginIsolated, sab: typeof SharedArrayBuffer !== "undefined", secureContext: !!window.isSecureContext },
    sharedWorker: sw,
    boot: window.__piLabBootState ? window.__piLabBootState() : { state: "unknown" },
    caps
  });
})()
`;


const BOOT_PROBE = `
(async () => {
  window.__piWebContainerFactory = async () => {
    const mod = await import("https://esm.sh/@webcontainer/api@1.6.4");
    const Real = mod.WebContainer || (mod.default && mod.default.WebContainer);
    return { boot: async (opts) => { const inst = await Real.boot(opts); window.__wcGate = inst; return inst; } };
  };
  const t0 = Date.now();
  const r = await window.__piLabRun({ template: "static", files: { "/workspace/boot-probe.txt": "BOOT" }, command: "node", args: ["-e", "process.stdout.write('BOOT-RUN')"], cwd: "/workspace", timeoutMs: 150000 });
  return JSON.stringify({ bootMs: Date.now() - t0, boot: window.__piLabBootState(), exitCode: r.exitCode, logs: r.logs, error: r.error });
})()
`;

const IO_PROBE = `
(async () => {
  const READ_TOKEN = ${JSON.stringify(READ_TOKEN)};
  const WRITE_TOKEN = ${JSON.stringify(WRITE_TOKEN)};
  window.__piWebContainerFactory = async () => {
    const mod = await import("https://esm.sh/@webcontainer/api@1.6.4");
    const Real = mod.WebContainer || (mod.default && mod.default.WebContainer);
    return { boot: async (opts) => { const inst = await Real.boot(opts); window.__wcGate = inst; return inst; } };
  };
  const files = { "/workspace/gate-sentinel.txt": READ_TOKEN };
  const run = (args) => window.__piLabRun({ template: "static", files, command: "node", args, cwd: "/workspace", timeoutMs: 120000 });
  const clean = (logs) => (logs || []).map((s) => String(s).replace(/\\u001b\\[[0-9;]*m/g, "").trim());
  const boot0 = Date.now();
  const six = await run(["-e", "process.stdout.write('SIX=' + (6*7))"]);
  const read = await run(["-e", "const fs=require('fs');try{process.stdout.write('FS2:'+fs.readFileSync('gate-sentinel.txt','utf8'))}catch(e){process.stdout.write('FS2-ERR:'+e.code);process.exit(3)}"]);
  const write = await run(["-e", "const fs=require('fs');try{fs.writeFileSync('gate-write.txt','" + WRITE_TOKEN + "');process.stdout.write('FS3-WROTE')}catch(e){process.stdout.write('FS3-ERR:'+e.code);process.exit(4)}"]);
  const neg = await run(["-e", "const fs=require('fs');try{fs.readFileSync('gate-never-existed.txt','utf8');process.stdout.write('NEG-UNEXPECTED-SUCCESS')}catch(e){process.stdout.write('NEG-ERR:'+e.code);process.exit(3)}"]);
  const out = {
    bootMs: Date.now() - boot0,
    boot: window.__piLabBootState(),
    six: { exitCode: six.exitCode, logs: clean(six.logs), error: six.error },
    fsApi: { readdirRoot: null, readdirWorkspace: null, readFile: null, readback: null, err: null },
    processRead: { ok: false, exitCode: read.exitCode, value: null, error: null },
    processWrite: { ok: false, exitCode: write.exitCode, error: null },
    negReadMissing: { ok: false, exitCode: neg.exitCode, error: null }
  };
  const wc = window.__wcGate;
  if (wc && wc.fs) {
    try { out.fsApi.readdirRoot = await wc.fs.readdir("/"); } catch (e) { out.fsApi.err = "readdir(/): " + String(e && e.message || e); }
    try { out.fsApi.readdirWorkspace = await wc.fs.readdir("/workspace"); } catch (e) { out.fsApi.err = "readdir(/workspace): " + String(e && e.message || e); }
    try { out.fsApi.readFile = { ok: true, value: await wc.fs.readFile("/workspace/gate-sentinel.txt", "utf-8") }; } catch (e) { out.fsApi.readFile = { ok: false, value: null }; }
    try { out.fsApi.readback = { ok: true, value: await wc.fs.readFile("/workspace/gate-write.txt", "utf-8") }; } catch (e) { out.fsApi.readback = { ok: false, value: null }; }
  } else {
    out.fsApi.err = "未捕获 WebContainer 实例（__wcGate 缺失）";
  }
  const readLog = (out.six ? clean(read.logs).join(" ") : "");
  out.processRead.ok = readLog.includes("FS2:" + READ_TOKEN);
  out.processRead.value = readLog.includes("FS2:" + READ_TOKEN) ? READ_TOKEN : null;
  out.processRead.error = readLog.replace(/^FS2:.*$/, "").slice(0, 400) || null;
  const writeLog = clean(write.logs).join(" ");
  out.processWrite.ok = writeLog.includes("FS3-WROTE");
  out.processWrite.error = writeLog.includes("FS3-WROTE") ? null : writeLog.slice(0, 400);
  const negLog = clean(neg.logs).join(" ");
  out.negReadMissing.ok = negLog.includes("NEG-UNEXPECTED-SUCCESS");
  out.negReadMissing.error = negLog.replace(/^NEG-UNEXPECTED-SUCCESS$/, "").slice(0, 400) || null;
  out.sentinel = { readToken: READ_TOKEN, writeToken: WRITE_TOKEN, sixLog: clean(six.logs).join(" ") };
  return JSON.stringify(out);
})()
`;

const IFRAME_RESOURCES = `
JSON.stringify(performance.getEntriesByType("resource")
  .map((e) => e.name)
  .filter((u) => /staticblitz\\.com/.test(u)))
`;

// ── 主流程 ─────────────────────────────────────────────────────────

const signals = {
  schema: "oa.fileio.gates/signals@1",
  capturedAtUtc: new Date().toISOString(),
  appOrigin: APP_ORIGIN,
  session: SESSION,
  browser: null,
  env: null,
  io: null,
  console: { total: 0, errors: [], known: [] },
  pageErrors: { total: 0, errors: [] },
  network: { total: 0, failed: [], non2xx: [] },
  deletedEntries: [],
  screenshots: [],
  artifacts: {},
};

// 0) 清理采集缓冲
try { ab(["console", "--clear"]); } catch { /* ignore */ }
try { ab(["errors", "--clear"]); } catch { /* ignore */ }
try { ab(["network", "requests", "--clear"]); } catch { /* ignore */ }

// 1) 打开 /lab（idle 态）
ab(["open", `${BASE}/lab`]);
ab(["wait", "--load", "domcontentloaded"]);
signals.browser = (() => {
  let cli = null;
  try { cli = execFileSync(AB, ["--version"], { encoding: "utf8" }).trim(); } catch { /* ignore */ }
  let chrome = process.env.CHROME_BIN || null;
  try {
    const dir = "/tmp/.agent-browser/browsers";
    const first = readdirSync(dir).sort().pop() || null;
    if (first) chrome = path.join(dir, first, "chrome");
  } catch { /* ignore */ }
  return { cli, chrome };
})();
const shot = (name) => {
  const p = path.join(OUT, name);
  try { ab(["screenshot", p]); } catch (e) { return null; }
  signals.screenshots.push(name);
  return p;
};
shot("01-lab-idle.png");

const idleEnv = evalJson(ENV_PROBE);

// 2) boot（真机启动；badge 状态机与探针同源）
const bootRaw = evalJson(BOOT_PROBE);
shot("02-lab-ready.png");

// 3) 分层文件 IO 探针（fs API / 进程读 / 进程写→回读 / 反向断言）
const ioRaw = evalJson(IO_PROBE);
shot("03-lab-gates-done.png");

// 3b) 若 boot 未就绪，再给一次重试机会（网络抖动）
if (ioRaw.boot && ioRaw.boot.state !== "ready") {
  await sleep(3000);
  const retry = evalJson(ENV_PROBE);
  if (retry.boot && retry.boot.state === "ready") ioRaw.boot = retry.boot;
}

// 4) 桥实现体 URL 发现 + ACAO 头实测（两种 Origin）
let implUrls = [];
try {
  ab(["frame", 'iframe[src*="stackblitz"]']);
  implUrls = evalJson(IFRAME_RESOURCES) || [];
} catch (e) {
  implUrls = [];
} finally {
  try { ab(["frame", "main"]); } catch { /* ignore */ }
}
implUrls = Array.from(new Set(implUrls)).slice(0, 24);

const impls = [];
for (const url of implUrls) {
  const forApp = await httpProbe(url, APP_ORIGIN);
  const forIframe = await httpProbe(url, "https://stackblitz.com");
  const allowsApp =
    forApp.status != null &&
    forApp.acao != null &&
    (forApp.acao === "*" || forApp.acao.split(",").map((s) => s.trim()).includes(APP_ORIGIN));
  const allowsIframe =
    forIframe.status != null &&
    forIframe.acao != null &&
    (forIframe.acao === "*" || forIframe.acao.includes("stackblitz.com"));
  impls.push({
    url,
    kind: classifyImpl(url),
    status: forApp.status,
    appOriginAcao: allowsApp,
    appOriginAcaoRaw: forApp.acao,
    iframeOriginAcao: allowsIframe,
    iframeOriginAcaoRaw: forIframe.acao,
    corp: forApp.corp,
    coep: forApp.coep,
    contentType: forApp.contentType,
  });
}

const bearing = impls.filter((i) => BEARING_KINDS.has(i.kind));
const env = {
  page: idleEnv.page,
  sharedWorker: idleEnv.sharedWorker,
  bridge: {
    // 口径：只看**桥实现体**（webcontainer.*.js / fetch.worker / bin index / inner doc）；
    // 引导脚本（c.staticblitz.com/headless-*.js，ACAO:*）不算，否则会把 G1 测成假开。
    appOriginAllowed: bearing.length ? bearing.some((i) => i.appOriginAcao) : null,
    corsUsableFromIframe: bearing.length ? bearing.some((i) => i.iframeOriginAcao) : null,
    bearingImplCount: bearing.length,
    impls,
  },
  boot: ioRaw.boot && ioRaw.boot.state ? { state: ioRaw.boot.state, elapsedSec: ioRaw.boot.elapsedSec ?? null } : { state: "unknown" },
};

const io = {
  fsApi: {
    mountVisible: Array.isArray(ioRaw.fsApi.readdirRoot) && ioRaw.fsApi.readdirRoot.includes("workspace"),
    readdirRoot: ioRaw.fsApi.readdirRoot,
    readdirWorkspace: ioRaw.fsApi.readdirWorkspace,
    readFile: ioRaw.fsApi.readFile,
    err: ioRaw.fsApi.err,
  },
  processRead: ioRaw.processRead,
  processWrite: ioRaw.processWrite,
  fsApiReadback: ioRaw.fsApi.readback || { ok: false, value: null },
  negReadMissing: ioRaw.negReadMissing,
  sentinel: ioRaw.sentinel,
  sixTimesSeven: ioRaw.six,
  bootMs: bootRaw.bootMs,
  bootRun: { exitCode: bootRaw.exitCode, logs: bootRaw.logs, error: bootRaw.error },
};

signals.env = env;
signals.io = io;

// 5) console / pageerror / network（boot + 全流程之后）
try {
  const cons = abJson(["console"]);
  const msgs = cons.messages || [];
  signals.console.total = msgs.length;
  const asText = (m) => String(m.text || m.message || (typeof m === "string" ? m : JSON.stringify(m)));
  signals.console.known = msgs.filter((m) => KNOWN_CONSOLE.some((re) => re.test(asText(m)))).map(asText);
  signals.console.errors = msgs
    .filter((m) => String(m.type || m.level || "").toLowerCase() === "error")
    .filter((m) => !KNOWN_CONSOLE.some((re) => re.test(asText(m))))
    .map(asText);
} catch (e) {
  signals.console.parseError = String(e.message || e);
}
try {
  const errs = abJson(["errors"]);
  const list = errs.errors || [];
  signals.pageErrors.total = list.length;
  signals.pageErrors.errors = list.map((x) => String(x.message || x.text || JSON.stringify(x)).slice(0, 500));
} catch (e) {
  signals.pageErrors.parseError = String(e.message || e);
}
try {
  const req = abJson(["network", "requests"]);
  const rs = req.requests || [];
  signals.network.total = rs.length;
  for (const r of rs) {
    const st = typeof r.status === "number" ? r.status : null;
    const rec = { url: (r.url || "").slice(0, 300), status: st, failure: r.failure || r.errorText || null };
    if (rec.failure) signals.network.failed.push(rec);
    else if (st != null && st >= 400) signals.network.non2xx.push(rec);
  }
} catch (e) {
  signals.network.parseError = String(e.message || e);
}

// 6) 已删入口（邀请 / 专家中心 / 技能 / 连接器 / 资料库）必须仍不存在
for (const p of ["/invite", "/invitation", "/experts", "/connectors", "/skills", "/library", "/vault"]) {
  const r = await httpProbe(`${BASE}${p}`, APP_ORIGIN);
  signals.deletedEntries.push({ path: p, status: r.status });
}

// 7) 入口页 console 采样（已知 Cloudflare beacon 被 CSP 拦的条目单列）
try {
  ab(["console", "--clear"]);
  ab(["errors", "--clear"]);
  ab(["open", `${BASE}/`]);
  ab(["wait", "--load", "domcontentloaded"]);
  await sleep(2500);
  shot("04-app-entry.png");
  const cons = abJson(["console"]);
  const msgs = cons.messages || [];
  const asText = (m) => String(m.text || m.message || (typeof m === "string" ? m : JSON.stringify(m)));
  const known = msgs.filter((m) => KNOWN_CONSOLE.some((re) => re.test(asText(m)))).map(asText);
  const other = msgs
    .filter((m) => String(m.type || m.level || "").toLowerCase() === "error")
    .filter((m) => !KNOWN_CONSOLE.some((re) => re.test(asText(m))))
    .map(asText);
  signals.entryPage = { total: msgs.length, knownCloudflareBlocked: known, otherErrors: other };
} catch (e) {
  signals.entryPage = { parseError: String(e.message || e) };
}

// 8) 落盘
const writeJson = (name, v) => {
  const p = path.join(OUT, name);
  writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
  signals.artifacts[name] = { sha256: createHash("sha256").update(JSON.stringify(v, null, 2) + "\n").digest("hex") };
  return p;
};

writeJson("signals.json", signals);

console.log(JSON.stringify({ ok: true, out: OUT, readToken: READ_TOKEN, writeToken: WRITE_TOKEN, boot: env.boot, gates: { page: env.page, sharedWorker: env.sharedWorker.sab, bridgeAppOrigin: env.bridge.appOriginAllowed, bridgeIframe: env.bridge.corsUsableFromIframe }, io: { mountVisible: io.fsApi.mountVisible, processRead: io.processRead.ok, processWrite: io.processWrite.ok, readback: io.fsApiReadback.ok, negReadMissing: io.negReadMissing.ok } }, null, 2));
