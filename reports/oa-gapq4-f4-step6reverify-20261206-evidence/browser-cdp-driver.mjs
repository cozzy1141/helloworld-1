// Independent F4 reverify CDP driver (local harness, not app code).
// Drives real Wave3App UI in Chrome for Testing via CDP: pre-seed localStorage
// settings+session mirror with REAL session shapes (ISO timestamps as produced
// by SessionManager/app appends; provider-shaped assistant usage/stopReason),
// send overflow-once/twice prompts through Composer, read back generation
// panel / persisted mirror / mock-gateway log, screenshot.
import fs from "node:fs";
import path from "node:path";

const ORIGIN = process.env.ORIGIN || "http://127.0.0.1:8793";
const CDP_HTTP = process.env.CDP_HTTP || "http://127.0.0.1:9223";
const OUT_DIR = process.env.OUT_DIR;
if (!OUT_DIR) { console.error("OUT_DIR required"); process.exit(2); }
fs.mkdirSync(OUT_DIR, { recursive: true });

const SID = "22222222-3333-4444-8555-666666666666";
const USAGE = `{ input: 400, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }`;
const SEED_SCRIPT = `
(() => {
  try {
    localStorage.setItem("oa-wave3-settings-v1", JSON.stringify({
      provider: "deepseek", modelId: "deepseek-flash",
      baseUrl: "https://gateway.example/v1",
      apiKey: "local-f4reverify-fake-key"
    }));
    const entries = [];
    let parent = null; let n = 0;
    const baseMs = Date.now() - 990000;
    const ts = () => new Date(baseMs + (++n) * 1000).toISOString();
    const usage = ${USAGE};
    const push = (message) => { const e = { type: "message", id: "f4rv-e" + n, parentId: parent, timestamp: ts(), message }; n; entries.push(e); parent = e.id; };
    push({ role: "user", content: [{ type: "text", text: "seed prompt F4REVERIFY" }], timestamp: ts() });
    for (let i = 1; i <= 5; i++) {
      push({ role: "assistant", content: [{ type: "toolCall", id: "f4rv-c" + i, name: "read", arguments: {} }], stopReason: "stop", usage, timestamp: ts() });
      push({ role: "toolResult", toolCallId: "f4rv-c" + i, toolName: "read", content: [{ type: "text", text: "F4RVLOG" + i + " " + "log ".repeat(2000) }], timestamp: ts() });
    }
    push({ role: "assistant", content: [{ type: "text", text: "done reading 5 F4REVERIFY seed" }], stopReason: "stop", usage, timestamp: ts() });
    const jsonl = entries.map((e) => JSON.stringify(e)).join("\\n") + "\\n";
    const record = { id: "${SID}", opencodeSessionId: "${SID}", title: "F4REVERIFY seed", updatedAt: baseMs, jsonl };
    localStorage.setItem("oa.wave3.sessions.v1", JSON.stringify([record]));
    localStorage.setItem("oa.wave3.active.v1", "${SID}");
    return { ok: true, entries: entries.length, jsonlBytes: jsonl.length };
  } catch (e) { return { ok: false, error: String(e) }; }
})()
`;
// NOTE on seed ids: push() uses current n before ts() increments; ids unique because ts() runs per push after id mint... kept simple: id=f4rv-e<n_pre>, each push increments via ts().

const SNAPSHOT_FN = `(() => {
  const panel = document.querySelector('[data-testid="generation-panel"]');
  const statusEl = document.querySelector('[data-testid="generation-actions-status"]');
  const bodyText = document.body ? document.body.textContent || "" : "";
  const count = (hay, needle) => hay.split(needle).length - 1;
  let persisted = null; const texts = [];
  try {
    const arr = JSON.parse(localStorage.getItem("oa.wave3.sessions.v1") || "[]");
    const rec = arr.find((r) => r && typeof r.jsonl === "string" && r.jsonl.includes("F4REVERIFY")) || arr[0];
    if (rec) {
      persisted = {
        hasRecovered: rec.jsonl.includes("F4REVERIFY_OVERFLOW_RECOVERED_OK"),
        modelFailCount: count(rec.jsonl, "模型请求失败"),
        genFailCount: count(rec.jsonl, "生成失败"),
        maxContextCount: count(rec.jsonl, "maximum context"),
        hasSeed: rec.jsonl.includes("done reading 5 F4REVERIFY seed")
      };
      for (const line of rec.jsonl.split("\\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line); const m = e.message; if (!m) continue;
          let t = "";
          if (typeof m.content === "string") t = m.content;
          else if (Array.isArray(m.content)) t = m.content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("");
          texts.push({ role: m.role, text: t.slice(0, 80) });
        } catch {}
      }
    }
  } catch (e) { persisted = { error: String(e) }; }
  return {
    state: panel ? panel.getAttribute("data-state") : "",
    status: statusEl ? statusEl.textContent : "",
    retryPresent: !!document.querySelector('[data-testid="generation-retry"]'),
    bodyHasRecovered: bodyText.includes("F4REVERIFY_OVERFLOW_RECOVERED_OK"),
    bodyCounts: {
      overflowRecovery: count(bodyText, "overflow-recovery"),
      compacted: count(bodyText, "上下文已压缩"),
      modelFail: count(bodyText, "模型请求失败"),
      genFail: count(bodyText, "生成失败")
    },
    persisted,
    transcriptTail: texts.slice(-6)
  };
})()`;

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function fetchLog() {
  const r = await fetch(ORIGIN + "/__log.json");
  return await r.json();
}
async function waitForTarget() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(CDP_HTTP + "/json/list");
      const list = await r.json();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(500);
  }
  throw new Error("no CDP page target");
}
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.console = []; this.logs = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) { const p = this.pending.get(msg.id); this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error))); else p.resolve(msg.result); return; }
      if (msg.method === "Runtime.consoleAPICalled") {
        const args = (msg.params.args || []).map((a) => String(a.value ?? a.description ?? a.type).slice(0, 300));
        this.console.push({ type: msg.params.type, args });
      }
      if (msg.method === "Log.entryAdded") this.logs.push({ level: msg.params.entry.level, text: String(msg.params.entry.text || "").slice(0, 300) });
    };
  }
  send(method, params = {}) { const id = ++this.id; return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async evalRaw(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error("eval exception: " + JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result.value;
  }
}
async function poll(cdp, expr, label, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await cdp.evalRaw(expr); if (last) return last; } catch {}
    await sleep(500);
  }
  throw new Error("timeout waiting for " + label + " last=" + JSON.stringify(last));
}
async function screenshot(cdp, name) {
  const r = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(OUT_DIR, name), Buffer.from(r.data, "base64"));
}

const result = { origin: ORIGIN, seedViaNewDocument: null, seedRestoredVisible: false, once: null, twice: null, assertions: {}, consoleErrors: [], logErrors: [], timeoutSnapshot: null };
let cdp;
try {
  const wsUrl = await waitForTarget();
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  cdp = new CDP(ws);
  await cdp.send("Page.enable"); await cdp.send("Runtime.enable"); await cdp.send("Log.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.__OA_SECRET_SOURCE__=\"env\"; window.process={env:{OA_SECRET_SOURCE:\"env\"}};\n" + SEED_SCRIPT });
  await cdp.send("Page.navigate", { url: ORIGIN + "/" });
  await poll(cdp, `!!document.querySelector("textarea[aria-label='Message']")`, "composer textarea", 60000);
  let seedTextSeen = false;
  try { seedTextSeen = await poll(cdp, `(document.body.textContent||"").includes("done reading 5 F4REVERIFY seed")`, "seed transcript", 20000); } catch { seedTextSeen = false; }
  if (!seedTextSeen) {
    result.seedViaNewDocument = { fallback: "post-load seed + reload" };
    await cdp.evalRaw(SEED_SCRIPT);
    await cdp.send("Page.reload", {});
    await poll(cdp, `!!document.querySelector("textarea[aria-label='Message']")`, "composer after reload", 60000);
    seedTextSeen = await poll(cdp, `(document.body.textContent||"").includes("done reading 5 F4REVERIFY seed")`, "seed transcript after reload", 30000);
  }
  result.seedRestoredVisible = !!seedTextSeen;
  result.seedViaNewDocument = result.seedViaNewDocument || { via: "new-document script (fallback not needed)" };

  async function sendPrompt(text) {
    await cdp.evalRaw(`(() => {
      const ta = document.querySelector("textarea[aria-label='Message']");
      if (!ta) return "no-textarea";
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return "set";
    })()`);
    await sleep(800);
    const clicked = await cdp.evalRaw(`(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => (b.textContent||"").trim() === "Send");
      if (!btn) return "no-send";
      btn.click(); return "clicked";
    })()`);
    if (clicked !== "clicked") throw new Error("send click failed: " + clicked);
  }
  async function waitSettled(label, expectCalls) {
    const deadline = Date.now() + 120000;
    let lastSnap = null, lastLog = null;
    while (Date.now() < deadline) {
      const snap = await cdp.evalRaw(SNAPSHOT_FN);
      const log = await fetchLog();
      lastSnap = snap; lastLog = log;
      if (expectCalls(log) && ["done", "error", "stopped"].includes(snap.state)) {
        await sleep(2500);
        return { snap: await cdp.evalRaw(SNAPSHOT_FN), log: await fetchLog() };
      }
      await sleep(700);
    }
    result.timeoutSnapshot = { label, snap: lastSnap, server: lastLog };
    try { await screenshot(cdp, "timeout-" + label + ".png"); } catch {}
    throw new Error("timeout waiting settled: " + label);
  }

  await sendPrompt("OA_Q4_F4REVERIFY_ONCE probe");
  const onceSettled = await waitSettled("once", (l) => l.onceCalls >= 2);
  result.once = { ...onceSettled.snap, server: onceSettled.log };
  await screenshot(cdp, "overflow-once.png");

  await sendPrompt("OA_Q4_F4REVERIFY_TWICE probe");
  const twiceSettled = await waitSettled("twice", (l) => l.twiceCalls >= 2);
  result.twice = { ...twiceSettled.snap, server: twiceSettled.log };
  await screenshot(cdp, "overflow-twice.png");

  result.consoleErrors = cdp.console.filter((c) => c.type === "error");
  result.logErrors = cdp.logs.filter((l) => l.level === "error");
  const o = result.once, t = result.twice;
  const lastOnceText = (o.transcriptTail || []).filter((x) => x.text).pop()?.text;
  result.assertions = {
    seedVisible: result.seedRestoredVisible,
    onceDone: o.state === "done",
    onceCallsExactly2: o.server.onceCalls === 2,
    onceNoRetry: o.retryPresent === false,
    onceBodyRecovered: o.bodyHasRecovered === true,
    oncePersistedRecovered: o.persisted?.hasRecovered === true,
    oncePersistedNoFailLines: o.persisted?.modelFailCount === 0 && o.persisted?.genFailCount === 0 && o.persisted?.maxContextCount === 0,
    onceLastTranscriptIsRecovered: lastOnceText === "F4REVERIFY_OVERFLOW_RECOVERED_OK",
    onceTerminalOverflowRecovery: o.bodyCounts.overflowRecovery >= 1,
    twiceError: t.state === "error",
    twiceCallsExactly2: t.server.twiceCalls === 2,
    twiceNoThirdMainCall: t.server.onceCalls === 2 && t.server.twiceCalls === 2,
    twiceRetryPresent: t.retryPresent === true,
    twiceStatusStructured: (t.status || "").includes("maximum context"),
    twicePersistedExactlyOneGenFail: t.persisted?.genFailCount === 1,
    twicePersistedExactlyOneMaxContext: t.persisted?.maxContextCount === 1,
  };
  result.allPass = Object.values(result.assertions).every(Boolean);
} catch (e) {
  result.fatal = String(e && e.stack || e);
  result.allPass = false;
  try { result.consoleErrors = cdp ? cdp.console.filter((c) => c.type === "error") : []; result.logErrors = cdp ? cdp.logs.filter((l) => l.level === "error") : []; } catch {}
}
fs.writeFileSync(path.join(OUT_DIR, "result.json"), JSON.stringify(result, null, 1));
console.log(JSON.stringify({ allPass: result.allPass, assertions: result.assertions, fatal: result.fatal || null, onceState: result.once?.state, twiceState: result.twice?.state, onceServer: result.once?.server, twiceServer: result.twice?.server, timeoutSnapshot: result.timeoutSnapshot }, null, 1));
process.exit(result.allPass ? 0 : 1);
