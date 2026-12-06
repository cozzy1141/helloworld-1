// Independent F4 reverify mock gateway + static preview server (local harness, not app code).
// Serves cand/public assets, intercepts POST /api/proxy envelope, classifies by LAST user message.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.PORT || 8793);
const PUBLIC_DIR = process.env.PUBLIC_DIR;
const BUNDLE = process.env.BUNDLE;
const LOG_FILE = process.env.LOG_FILE || "";
if (!PUBLIC_DIR || !BUNDLE) { console.error("PUBLIC_DIR and BUNDLE required"); process.exit(2); }

const state = { seq: 0, onceCalls: 0, twiceCalls: 0, summaryCalls: 0, total: 0, lines: [] };
function logLine(kind, status, promptHead, bytes) {
  state.seq += 1; state.total += 1;
  const line = { seq: state.seq, kind, status, onceCalls: state.onceCalls, twiceCalls: state.twiceCalls, summaryCalls: state.summaryCalls, promptHead: String(promptHead || "").slice(0, 80), bytes };
  state.lines.push(line);
  if (LOG_FILE) fs.appendFileSync(LOG_FILE, JSON.stringify(line) + "\n");
  return line;
}
function sse(payload) { return `data: ${JSON.stringify(payload)}\n\n`; }
function sseSuccess(text) {
  const head = sse({ id: "chatcmpl-f4rv", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] });
  const body = sse({ id: "chatcmpl-f4rv", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { content: text } }] });
  const fin = sse({ id: "chatcmpl-f4rv", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
  return head + body + fin + "data: [DONE]\n\n";
}
function lastUserText(body) {
  const msgs = body?.messages;
  if (!Array.isArray(msgs)) return "";
  const last = [...msgs].reverse().find((m) => m?.role === "user");
  const c = last?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((b) => b?.type === "text").map((b) => b.text || "").join("");
  return "";
}
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".ico": "image/x-icon", ".png": "image/png", ".svg": "image/svg+xml" };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/api/proxy") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let envelope = {};
    try { envelope = JSON.parse(raw); } catch {}
    const body = envelope.body || {};
    const rawText = JSON.stringify(body);
    const prompt = lastUserText(body);
    if (rawText.includes("context summarization assistant")) {
      state.summaryCalls += 1;
      logLine("summary", 200, prompt, raw.length);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseSuccess("## Goal\nmock summary F4REVERIFY"));
      return;
    }
    if (prompt.includes("F4REVERIFY_ONCE")) {
      state.onceCalls += 1;
      if (state.onceCalls === 1) {
        logLine("once", 400, prompt, raw.length);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "400: maximum context length exceeded (mock gateway)" } }));
        return;
      }
      logLine("once", 200, prompt, raw.length);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseSuccess("F4REVERIFY_OVERFLOW_RECOVERED_OK"));
      return;
    }
    if (prompt.includes("F4REVERIFY_TWICE")) {
      state.twiceCalls += 1;
      logLine("twice", 400, prompt, raw.length);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "400: maximum context length exceeded (mock gateway)" } }));
      return;
    }
    logLine("other", 200, prompt, raw.length);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseSuccess("OK"));
    return;
  }
  if (req.method === "GET" && url.pathname === "/__log.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(state));
    return;
  }
  if (req.method === "POST" && url.pathname.startsWith("/api/logs")) {
    let raw = ""; for await (const c of req) raw += c;
    res.writeHead(204); res.end(); return;
  }
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>one agent · F4 reverify preview</title><link rel="stylesheet" href="/assets/index-7282b95bd7.css"/></head><body><div id="boot">boot</div><div id="app"></div><script type="module" crossorigin src="/assets/${BUNDLE}"></script></body></html>`;
    res.writeHead(200, { "content-type": "text/html" }); res.end(html); return;
  }
  const rel = url.pathname.replace(/^\/+/, "");
  const file = path.join(PUBLIC_DIR, rel);
  if (file.startsWith(PUBLIC_DIR) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res); return;
  }
  res.writeHead(404, { "content-type": "text/plain" }); res.end("not found: " + rel);
});
server.listen(PORT, "127.0.0.1", () => console.log(`mock listening ${PORT} bundle=${BUNDLE}`));
