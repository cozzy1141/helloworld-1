// one-agent · 日志查询/上报 API (pi-log v1)
// 所有 SQL 均参数化；查询接口默认需要同源 + X-Log-Key，避免日志被公开读取。

import {
  normalizeEvent, insertEvents, kvRateLimit, redactErrorMessage,
  LOG_SCHEMA_VERSION
} from "./logger.js";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer"
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

export function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try { return new URL(origin).origin === new URL(request.url).origin; }
  catch { return false; }
}

function authorized(request, env) {
  const key = env.LOG_QUERY_KEY;
  if (!key) return true;                       // 未配置时退化为仅同源
  const got = request.headers.get("x-log-key") || "";
  return got.length === key.length && timingSafeEqual(got, key);
}

// 常量时间比较，避免逐字符时序泄露。
function timingSafeEqual(a, b) {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function parseIntClamped(v, def, min, max) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

function parseWindowMs(v) {
  const m = /^(\d+)(m|h|d)$/.exec(String(v || ""));
  if (!m) return 3600000;
  const n = Math.min(90, Math.max(1, Number(m[1])));
  return n * ({ m: 60000, h: 3600000, d: 86400000 }[m[2]]);
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

// 告警规则：纯函数，回测可用独立 oracle 复算。
export function computeAlerts(s) {
  const alerts = [];
  const total = s.total || 0;
  const err5 = s.by_level.error || 0;
  const errRate = total >= 20 ? err5 / total : 0;
  if (errRate > 0.05) alerts.push({ rule: "error_rate_high", severity: "critical", value: +errRate.toFixed(4), threshold: 0.05, msg: `error 占比 ${(errRate * 100).toFixed(1)}% 超过 5%` });
  if (s.p95_ms !== null && s.p95_ms > 3000) alerts.push({ rule: "slow_p95", severity: "warning", value: s.p95_ms, threshold: 3000, msg: `P95 耗时 ${s.p95_ms}ms 超过 3000ms` });
  if ((s.by_kind.system || 0) > 0) alerts.push({ rule: "log_pipeline_issue", severity: "warning", value: s.by_kind.system, threshold: 0, msg: "日志管道自身出现异常事件" });
  if ((s.status_4xx || 0) > 20) alerts.push({ rule: "client_error_burst", severity: "warning", value: s.status_4xx, threshold: 20, msg: `4xx 请求 ${s.status_4xx} 次` });
  return alerts;
}

async function handleIngest(request, env, ctx) {
  if (!sameOrigin(request)) return json({ ok: false, error: "cross-origin denied" }, 403);
  if (request.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405, { Allow: "POST" });

  const ip = request.headers.get("cf-connecting-ip") || "anon";
  const minute = Math.floor(Date.now() / 60000);
  const allowed = await kvRateLimit(env.LOG_KV, `rl:ingest:${ip}:${minute}`, 30, 90);
  if (!allowed) return json({ ok: false, error: "rate limited" }, 429, { "Retry-After": "60" });

  const raw = await request.text();
  if (raw.length > 128 * 1024) return json({ ok: false, error: "payload too large" }, 413);
  let payload;
  try { payload = JSON.parse(raw); } catch { return json({ ok: false, error: "invalid JSON" }, 400); }
  const list = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.events) ? payload.events : [payload]);
  if (!list.length || list.length > 50) return json({ ok: false, error: "events must be 1..50" }, 400);

  const base = {
    env: env.LOG_ENV || "production",
    colo: (request.cf && request.cf.colo) || "",
    ray: request.headers.get("cf-ray") || "",
    ua: request.headers.get("user-agent") || "",
    route: "/api/logs/ingest",
    method: "POST",
    ingestSrc: payload.ingestSrc === "backtest" ? "backtest" : "client"
  };
  const events = [];
  let rejected = 0;
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) { rejected++; continue; }
    // 客户端事件强制收敛：不允许伪造 service/env/trace 前缀、不允许超长文本。
    const ev = normalizeEvent({
      tsMs: item.tsMs,
      level: item.level,
      kind: ["client", "access", "system"].includes(item.kind) ? item.kind : "client",
      msg: item.msg,
      attrs: item.attrs,
      err: item.err,
      traceId: item.traceId,
      spanId: item.spanId,
      parentSpanId: item.parentSpanId,
      durMs: item.durMs,
      status: item.status,
      route: item.route,
      ingestSrc: base.ingestSrc
    }, base);
    if (ev) { ev.ingest_src = base.ingestSrc; events.push(ev); }
    else rejected++;
  }
  if (!events.length) return json({ ok: false, error: "no valid events", rejected }, 400);

  if (!env.DB) return json({ ok: false, error: "log store unavailable" }, 503);
  let written = 0;
  try { written = await insertEvents(env.DB, events); }
  catch (e) { return json({ ok: false, error: "d1 write failed", detail: redactErrorMessage(e && e.message) }, 500); }

  // 上报本身也输出一行平台日志，便于与 Workers Logs 对齐。
  try { console.log(JSON.stringify({ pi_log: 1, kind: "ingest", level: "info", msg: "batch accepted", written, rejected, trace_id: events[0].trace_id })); } catch (_) {}
  return json({ ok: true, written, rejected, traceId: events[0].trace_id });
}

async function handleQuery(request, env) {
  const u = new URL(request.url);
  const q = u.searchParams;
  const limit = parseIntClamped(q.get("limit"), 50, 1, 200);
  const offset = parseIntClamped(q.get("offset"), 0, 0, 10000);
  const now = Date.now();
  const to = parseIntClamped(q.get("to"), now, 0, now + 86400000);
  const from = parseIntClamped(q.get("from"), now - 3600000, 0, to);
  const where = ["ts_ms >= ?", "ts_ms <= ?"];
  const args = [from, to];
  const level = q.get("level");
  if (level && /^(debug|info|warn|error)$/.test(level)) { where.push("level = ?"); args.push(level); }
  const kind = q.get("kind");
  if (kind && /^[a-z]{2,20}$/.test(kind)) { where.push("kind = ?"); args.push(kind); }
  const route = q.get("route");
  if (route) { where.push("route LIKE ?"); args.push("%" + route.slice(0, 100) + "%"); }
  const traceId = q.get("traceId");
  if (traceId && /^[0-9a-f]{16,32}$/i.test(traceId)) { where.push("trace_id = ?"); args.push(traceId.toLowerCase()); }
  const src = q.get("src");
  if (src && /^(edge|client|backtest)$/.test(src)) { where.push("ingest_src = ?"); args.push(src); }
  const text = q.get("q");
  if (text) { where.push("msg LIKE ?"); args.push("%" + text.slice(0, 100) + "%"); }

  const sql = `SELECT id,ts,ts_ms,trace_id,span_id,parent_span_id,level,kind,route,method,status,dur_ms,msg,attrs,err,colo,ray,client_hash,ingest_src,v FROM logs WHERE ${where.join(" AND ")} ORDER BY ts_ms DESC, id DESC LIMIT ? OFFSET ?`;
  const r = await env.DB.prepare(sql).bind(...args, limit, offset).all();
  const count = await env.DB.prepare(`SELECT COUNT(*) AS c FROM logs WHERE ${where.join(" AND ")}`).bind(...args).first();
  const events = (r.results || []).map(rowToEvent);
  return json({ ok: true, schema: LOG_SCHEMA_VERSION, from, to, limit, offset, total: count ? count.c : 0, events });
}

function rowToEvent(r) {
  const out = { ...r };
  for (const k of ["attrs", "err"]) {
    if (typeof out[k] === "string") { try { out[k] = JSON.parse(out[k]); } catch (_) {} }
  }
  return out;
}

async function handleTrace(request, env) {
  const traceId = new URL(request.url).searchParams.get("traceId") || "";
  if (!/^[0-9a-f]{16,32}$/i.test(traceId)) return json({ ok: false, error: "invalid traceId" }, 400);
  const r = await env.DB.prepare(
    "SELECT id,ts,ts_ms,trace_id,span_id,parent_span_id,level,kind,route,method,status,dur_ms,msg,attrs,err,ingest_src FROM logs WHERE trace_id = ? ORDER BY ts_ms ASC, id ASC LIMIT 200"
  ).bind(traceId.toLowerCase()).all();
  const events = (r.results || []).map(rowToEvent);
  const roots = events.filter((e) => !e.parent_span_id).length;
  return json({ ok: true, traceId: traceId.toLowerCase(), count: events.length, rootSpans: roots, events });
}

async function handleStats(request, env) {
  const u = new URL(request.url);
  const winMs = parseWindowMs(u.searchParams.get("window") || "1h");
  const from = Date.now() - winMs;
  const db = env.DB;
  const [totalRow, levelRows, kindRows, routeRows, statusRows, durRows] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS c FROM logs WHERE ts_ms >= ?").bind(from).first(),
    db.prepare("SELECT level, COUNT(*) AS c FROM logs WHERE ts_ms >= ? GROUP BY level").bind(from).all(),
    db.prepare("SELECT kind, COUNT(*) AS c FROM logs WHERE ts_ms >= ? GROUP BY kind").bind(from).all(),
    db.prepare("SELECT route, COUNT(*) AS c, SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors, ROUND(AVG(dur_ms)) AS avg_ms, MAX(dur_ms) AS max_ms FROM logs WHERE ts_ms >= ? AND kind = 'access' AND route IS NOT NULL GROUP BY route ORDER BY c DESC LIMIT 20").bind(from).all(),
    db.prepare("SELECT SUM(CASE WHEN status >= 500 THEN 1 ELSE 0 END) AS s5, SUM(CASE WHEN status >= 400 AND status < 500 THEN 1 ELSE 0 END) AS s4, SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END) AS s2 FROM logs WHERE ts_ms >= ? AND status IS NOT NULL").bind(from).first(),
    db.prepare("SELECT dur_ms FROM logs WHERE ts_ms >= ? AND dur_ms IS NOT NULL ORDER BY dur_ms ASC LIMIT 5000").bind(from).all()
  ]);
  const byLevel = {}, byKind = {};
  for (const r of levelRows.results || []) byLevel[r.level] = r.c;
  for (const r of kindRows.results || []) byKind[r.kind] = r.c;
  const durations = (durRows.results || []).map((r) => r.dur_ms).sort((a, b) => a - b);
  const total = totalRow ? totalRow.c : 0;
  const s = {
    ok: true,
    schema: LOG_SCHEMA_VERSION,
    window_ms: winMs,
    from,
    to: Date.now(),
    total,
    by_level: byLevel,
    by_kind: byKind,
    status_5xx: (statusRows && statusRows.s5) || 0,
    status_4xx: (statusRows && statusRows.s4) || 0,
    status_2xx_3xx: (statusRows && statusRows.s2) || 0,
    p50_ms: percentile(durations, 50),
    p95_ms: percentile(durations, 95),
    p99_ms: percentile(durations, 99),
    latency_sample_size: durations.length,
    top_routes: routeRows.results || []
  };
  s.error_rate = total ? +(((s.status_5xx || 0) / total)).toFixed(4) : 0;
  s.alerts = computeAlerts(s);
  return json(s);
}

async function handleHealth(request, env) {
  const out = {
    ok: true, service: "one-agent-logs", schema: LOG_SCHEMA_VERSION,
    ts: new Date().toISOString(),
    d1: !!env.DB, kv: !!env.LOG_KV,
    query_key_required: !!env.LOG_QUERY_KEY,
    sample_rate: env.LOG_SAMPLE_RATE === undefined ? 1 : Number(env.LOG_SAMPLE_RATE),
    asset_sample_rate: env.LOG_ASSET_SAMPLE_RATE === undefined ? 0.05 : Number(env.LOG_ASSET_SAMPLE_RATE)
  };
  if (env.DB) {
    try {
      const r = await env.DB.prepare("SELECT COUNT(*) AS c, MAX(ts_ms) AS last FROM logs").first();
      out.rows = r ? r.c : 0;
      out.last_event_ms = r ? r.last : null;
      out.last_event_age_s = r && r.last ? Math.round((Date.now() - r.last) / 1000) : null;
    } catch (e) {
      out.ok = false; out.d1_error = redactErrorMessage(e && e.message);
    }
  }
  return json(out, out.ok ? 200 : 503);
}

// 返回 null 表示不是日志路由，由主 Worker 继续处理。
export async function handleLogsApi(request, env, ctx, logger) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith("/api/logs/")) return null;

  // health 无需 key，便于外部监控；其余查询接口需要 key。
  if (path === "/api/logs/health" && request.method === "GET") return handleHealth(request, env);
  if (!sameOrigin(request)) return json({ ok: false, error: "cross-origin denied" }, 403);
  if (path === "/api/logs/ingest") return handleIngest(request, env, ctx);
  if (!authorized(request, env)) return json({ ok: false, error: "log key required" }, 401);
  if (path === "/api/logs/query" && request.method === "GET") return handleQuery(request, env);
  if (path === "/api/logs/trace" && request.method === "GET") return handleTrace(request, env);
  if (path === "/api/logs/stats" && request.method === "GET") return handleStats(request, env);
  return json({ ok: false, error: "not found" }, 404);
}
