// one-agent · 结构化日志内核 v1 (pi-log)
// 设计要点：零敏感数据落库、全链路 traceId、异步不阻塞主链路、事件有界缓冲。
// 运行于 Cloudflare Workers；仅依赖 env.DB(D1) / env.LOG_KV(KV) / ctx.waitUntil。

export const LOG_SERVICE = "one-agent";
export const LOG_SCHEMA_VERSION = 1;

const SENSITIVE_KEY = /^(?:authorization|proxy-authorization|cookie|set-cookie|token|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|pwd|private[_-]?key|signature|credential|auth|session[_-]?id|key|bearer|x-api-key|cfat_[a-z0-9]+)$/i;
const SENSITIVE_KEY_LOOSE = /(?:authorization|cookie|token|secret|password|passwd|credential|private[_-]?key|api[_-]?key|session)/i;
const SECRET_VALUE = /(?:bearer\s+[a-z0-9._\-]{8,}|sk-[a-z0-9_\-]{12,}|gh[pousr]_[a-z0-9]{16,}|cfat_[a-z0-9]{20,}|xox[baprs]-[a-z0-9\-]{10,})/i;

const MAX_STR = 512;
const MAX_DEPTH = 4;
const MAX_EVENTS = 20;          // 单请求事件上限，防日志风暴
const MAX_ATTR_BYTES = 4096;

function clip(s) {
  if (typeof s !== "string") return s;
  return s.length > MAX_STR ? s.slice(0, MAX_STR) + "…[truncated]" : s;
}

// URL 只保留 origin + pathname；查询串整体丢弃，避免密钥经 URL 泄露。
export function safeUrl(input) {
  try {
    const u = new URL(input);
    return u.origin + u.pathname;
  } catch {
    return "[invalid-url]";
  }
}

// 级联脱敏：先从「敏感键的值 / 已知密钥格式」收集字面量，
// 再把这些字面量从 msg / err / 普通属性值里一并抹掉。
// 这样即使同一个密钥被拼进了错误文本或说明文字，也不会漏出。
function collectSecrets(value, depth = 0, out = new Set()) {
  if (depth > MAX_DEPTH || out.size > 40) return out;
  if (typeof value === "string") {
    if (value.length >= 6 && value.length <= 256 && SECRET_VALUE.test(value)) out.add(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectSecrets(v, depth + 1, out);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if ((SENSITIVE_KEY.test(k) || SENSITIVE_KEY_LOOSE.test(k)) &&
          typeof v === "string" && v.length >= 6 && v.length <= 256) out.add(v);
      collectSecrets(v, depth + 1, out);
    }
  }
  return out;
}

function scrubText(s, secrets) {
  let t = String(s == null ? "" : s);
  if (secrets) for (const sec of secrets) t = t.split(sec).join("***");
  return redactErrorMessage(t);
}

// 递归脱敏：敏感键直接抹掉，敏感值模式与级联字面量替换为 ***，并做深度/长度裁剪。
export function redact(value, depth = 0, secrets = null) {
  if (depth > MAX_DEPTH) return "[depth]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    let s = value;
    if (secrets) for (const sec of secrets) s = s.split(sec).join("***");
    return clip(SECRET_VALUE.test(s) ? "***" : s);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.slice(0, 40).map((v) => redact(v, depth + 1, secrets));
  if (typeof value !== "object") return String(value).slice(0, MAX_STR);
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(value)) {
    if (n++ >= 60) { out.__more = n - 60; break; }
    if (SENSITIVE_KEY.test(k) || SENSITIVE_KEY_LOOSE.test(k)) { out[k] = "***"; continue; }
    out[clip(String(k))] = redact(v, depth + 1, secrets);
  }
  return out;
}

export function redactErrorMessage(msg) {
  let s = String(msg == null ? "" : msg);
  s = s.replace(/(bearer\s+)[a-z0-9._\-]{8,}/gi, "$1***");
  s = s.replace(/sk-[a-z0-9_\-]{12,}/gi, "***");
  s = s.replace(/gh[pousr]_[a-z0-9]{16,}/gi, "***");
  s = s.replace(/cfat_[a-z0-9]{20,}/gi, "***");
  s = s.replace(/([?&](?:token|key|api_key|secret|password|access_token)=)[^&\s]+/gi, "$1***");
  return clip(s);
}

const hex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)))
  .map((b) => b.toString(16).padStart(2, "0")).join("");
export const newTraceId = () => hex(16);
export const newSpanId = () => hex(8);

async function sha256Hex(input) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(input)));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

const VALID_LEVELS = new Set(["debug", "info", "warn", "error"]);
const VALID_KINDS = new Set([
  "access", "proxy", "github", "pyodide", "asset", "sandbox", "container",
  "preview", "ingest", "system", "client"
]);

// 归一化为统一事件 schema：服务端与客户端上报走同一套校验。
export function normalizeEvent(raw, base = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const now = Date.now();
  const tsMs = Number.isFinite(raw.tsMs) && raw.tsMs > 0 && raw.tsMs < now + 60000
    ? Math.floor(raw.tsMs) : now;
  const level = VALID_LEVELS.has(raw.level) ? raw.level : "info";
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : "system";
  const secrets = collectSecrets(raw.attrs);
  let attrs = raw.attrs && typeof raw.attrs === "object" && !Array.isArray(raw.attrs)
    ? redact(raw.attrs, 0, secrets) : {};
  let attrsJson = JSON.stringify(attrs);
  if (attrsJson.length > MAX_ATTR_BYTES) {
    attrs = { __truncated: true, size: attrsJson.length };
    attrsJson = JSON.stringify(attrs);
  }
  const err = raw.err && typeof raw.err === "object"
    ? { name: clip(String(raw.err.name || "Error").slice(0, 80)), message: scrubText(raw.err.message, secrets) }
    : null;
  const ev = {
    v: LOG_SCHEMA_VERSION,
    ts: new Date(tsMs).toISOString(),
    ts_ms: tsMs,
    trace_id: /^[0-9a-f]{16,32}$/i.test(raw.traceId || "") ? String(raw.traceId).toLowerCase() : (base.traceId || newTraceId()),
    span_id: /^[0-9a-f]{8,16}$/i.test(raw.spanId || "") ? String(raw.spanId).toLowerCase() : newSpanId(),
    parent_span_id: /^[0-9a-f]{8,16}$/i.test(raw.parentSpanId || "") ? String(raw.parentSpanId).toLowerCase() : null,
    level,
    kind,
    service: LOG_SERVICE,
    env: base.env || "production",
    route: clip(String(raw.route || base.route || "").slice(0, 200)) || null,
    method: clip(String(raw.method || base.method || "").slice(0, 10)) || null,
    status: Number.isFinite(raw.status) ? Math.floor(raw.status) : null,
    dur_ms: Number.isFinite(raw.durMs) && raw.durMs >= 0 ? Math.floor(raw.durMs) : null,
    msg: scrubText(raw.msg || "", secrets),
    attrs: attrsJson,
    err: err ? JSON.stringify(err) : null,
    colo: clip(String(raw.colo || base.colo || "").slice(0, 8)) || null,
    ray: clip(String(raw.ray || base.ray || "").slice(0, 40)) || null,
    client_hash: /^[0-9a-f]{16}$/.test(raw.clientHash || "") ? raw.clientHash : (base.clientHash || null),
    ingest_src: raw.ingestSrc === "backtest" ? "backtest" : (base.ingestSrc || "edge"),
    ua: clip(String(raw.ua || base.ua || "").slice(0, 160)) || null
  };
  return ev;
}

// 采样：error/warn 全采；info 按 LOG_SAMPLE_RATE；静态资源按 ASSET_SAMPLE_RATE。
export function shouldSample(level, sampleRate, assetRate, isAsset) {
  if (level === "error" || level === "warn") return true;
  if (level === "debug") return false;
  const rate = isAsset ? assetRate : sampleRate;
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  return Math.random() < rate;
}

function parseRate(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

// 每个请求一个 Logger 实例；事件先缓冲，flush 时一次性输出。
export class Logger {
  constructor(request, env, ctx, opts = {}) {
    this.request = request;
    this.env = env;
    this.ctx = ctx;
    this.started = Date.now();
    const u = new URL(request.url);
    const incoming = request.headers.get("x-trace-id") || "";
    this.traceId = /^[0-9a-f]{16,32}$/i.test(incoming) ? incoming.toLowerCase() : newTraceId();
    this.rootSpanId = newSpanId();
    this.route = opts.route || u.pathname;
    this.method = request.method;
    this.colo = (request.cf && request.cf.colo) || "";
    this.ray = request.headers.get("cf-ray") || "";
    this.ua = request.headers.get("user-agent") || "";
    this.envName = env.LOG_ENV || "production";
    this.sampleRate = parseRate(env.LOG_SAMPLE_RATE, 1);
    this.assetRate = parseRate(env.LOG_ASSET_SAMPLE_RATE, 0.05);
    this.ingestSrc = opts.ingestSrc || "edge";
    this.events = [];
    this.dropped = 0;
    this.isAsset = !!opts.isAsset;
    this.clientHashPromise = sha256Hex(
      request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "anon"
    ).catch(() => null);
  }

  // 生成子 span，用于代理/回退等内部链路。
  child(kind, extra = {}) {
    return {
      traceId: this.traceId,
      spanId: newSpanId(),
      parentSpanId: this.rootSpanId,
      kind,
      ...extra
    };
  }

  emit(level, kind, msg, attrs = {}, extra = {}) {
    if (this.events.length >= MAX_EVENTS) { this.dropped++; return null; }
    const levelFinal = VALID_LEVELS.has(level) ? level : "info";
    if (!shouldSample(levelFinal, this.sampleRate, this.assetRate, this.isAsset) && !extra.force) {
      return null;
    }
    const ev = normalizeEvent({
      level: levelFinal, kind, msg, attrs,
      traceId: this.traceId,
      spanId: extra.spanId || this.rootSpanId,
      parentSpanId: extra.parentSpanId || null,
      route: extra.route || this.route,
      method: this.method,
      status: extra.status,
      durMs: extra.durMs,
      err: extra.err,
      ...extra.raw
    }, {
      traceId: this.traceId, env: this.envName, colo: this.colo, ray: this.ray,
      clientHash: null, ingestSrc: this.ingestSrc, ua: this.ua,
      route: this.route, method: this.method
    });
    if (ev) this.events.push(ev);
    return ev;
  }

  info(kind, msg, attrs, extra) { return this.emit("info", kind, msg, attrs, extra); }
  warn(kind, msg, attrs, extra) { return this.emit("warn", kind, msg, attrs, extra); }
  error(kind, msg, attrs, extra) { return this.emit("error", kind, msg, attrs, extra); }
  debug(kind, msg, attrs, extra) { return this.emit("debug", kind, msg, attrs, { ...extra, force: true }); }

  // 请求结束统一记录 access 事件并 flush。
  finish(response, extra = {}) {
    const status = response && typeof response.status === "number" ? response.status : 500;
    const durMs = Date.now() - this.started;
    const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
    this.emit(level, extra.kind || "access", extra.msg || `${this.method} ${this.route} ${status}`, {
      ...(extra.attrs || {}),
      bytes: response && response.headers ? Number(response.headers.get("content-length")) || null : null,
      dropped_events: this.dropped || null
    }, {
      force: extra.force || (status >= 400),
      status, durMs, err: extra.err,
      raw: { ...(extra.raw || {}) }
    });
    return this.flush();
  }

  async flush() {
    if (!this.events.length) return 0;
    const clientHash = await this.clientHashPromise;
    const events = this.events.map((e) => ({ ...e, client_hash: e.client_hash || clientHash }));
    this.events = [];
    // 1) 平台日志：结构化 JSON 单行，Cloudflare Workers Logs 自动持久化。
    for (const e of events) {
      try { console.log(JSON.stringify({ pi_log: 1, ...e })); } catch (_) {}
    }
    // 2) 应用内查询存储：D1 批量写入，失败不影响业务响应。
    if (this.env.DB && typeof this.env.DB.prepare === "function") {
      const task = insertEvents(this.env.DB, events).catch((err) => {
        try { console.log(JSON.stringify({ pi_log: 1, level: "error", kind: "system", msg: "d1 write failed", err: { name: "D1Error", message: redactErrorMessage(err && err.message) } })); } catch (_) {}
      });
      if (this.ctx && typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(task);
      else await task;
    }
    return events.length;
  }
}

const COLS = [
  "ts_ms", "ts", "trace_id", "span_id", "parent_span_id", "level", "kind", "service",
  "env", "route", "method", "status", "dur_ms", "msg", "attrs", "err", "colo", "ray",
  "client_hash", "ingest_src", "ua"
];

export function insertStatement(ev) {
  const vals = COLS.map((c) => ev[c] === undefined ? null : ev[c]);
  vals.push(LOG_SCHEMA_VERSION);
  return { sql: `INSERT INTO logs (${COLS.join(",")},v) VALUES (${COLS.map(() => "?").join(",")},?)`, vals };
}

export async function insertEvents(db, events) {
  if (!events || !events.length) return 0;
  const stmts = events.map((ev) => {
    const { sql, vals } = insertStatement(ev);
    return db.prepare(sql).bind(...vals);
  });
  await db.batch(stmts);
  return events.length;
}

// KV best-effort 限流：返回 true 表示允许（写入失败时放行，避免误伤）。
export async function kvRateLimit(kv, key, limit, ttlSec = 60) {
  if (!kv || typeof kv.get !== "function") return true;
  try {
    const cur = Number(await kv.get(key)) || 0;
    if (cur >= limit) return false;
    await kv.put(key, String(cur + 1), { expirationTtl: ttlSec });
    return true;
  } catch (_) {
    return true;
  }
}
