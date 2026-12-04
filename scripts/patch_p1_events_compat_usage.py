#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent P1 · 从 P0 基线确定性补丁出事件面 / provider compat / usage 产物。

输入固定为 P0 基线 `index-6b43af336f.js`；每处锚点唯一校验，重复执行 sha256 一致。
不会改 public/index.html 的 live 引用（--html 仅用于兼容性占位，默认不写）。

用法：
  python3 scripts/patch_p1_events_compat_usage.py \
      --src tests/fixtures/legacy-index/index-6b43af336f.js --out public/assets
"""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

MARK = "// __PI_P1_BEGIN"


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def js_string(s: str) -> str:
    return json.dumps(s, ensure_ascii=False)


# ────────────────────────── C: usage + B: compat runtime ──────────────────────
USAGE_BLOCK = r'''
// __PI_P1_BEGIN: usage + provider compat
// P1/C · Pi usage 同构结构。保留 v39/v40/v41/v42 扁平字段，新增 costDetail / totalFromProvider。
function __piP1Num(x) { return Number.isFinite(x) && x > 0 ? x : 0; }
function __piP1ProviderCost(u, cfg, L) {
  if (u && Number.isFinite(u.providerCost) && u.providerCost >= 0) return u.providerCost;
  if (cfg && Number.isFinite(cfg.providerCost) && cfg.providerCost >= 0) return cfg.providerCost;
  if (L && Number.isFinite(L.providerCost) && L.providerCost >= 0) return L.providerCost;
  return undefined;
}
function __piUsagePiCost(msg, u) {
  const n = __piP1Num;
  const anth = __piUsageIsAnthropic(msg);
  const p = String((msg && msg.model) || "");
  const px = (typeof window !== "undefined" && window.__piPricing && window.__piPricing[p]) || null;
  const rate = (k, dflt) => (px && Number.isFinite(px[k]) ? __piP1Num(px[k]) : dflt);
  const rin = rate("input", 0), rout = rate("output", 0);
  const rcr = rate("cacheRead", rin), rcw = rate("cacheWrite", rin);
  const inp = n(u && u.input), out = n(u && u.output);
  const cr = n(u && u.cacheRead), cw = n(u && u.cacheWrite), cw1 = n(u && u.cacheWrite1h);
  // Anthropic: 短写按 cacheWrite 单价，1h 写按 2× input 计价。
  const effIn = anth ? inp : Math.max(0, inp - cr - cw - cw1);
  const priced = rin + rout + rcr + rcw > 0;
  const total = (effIn * rin + cr * rcr + cw * rcw + cw1 * rin * 2 + out * rout) / 1e6;
  const provider = u && Number.isFinite(u.providerCost) && u.providerCost >= 0 ? u.providerCost : null;
  return {
    input: effIn * rin / 1e6, output: out * rout / 1e6,
    cacheRead: cr * rcr / 1e6, cacheWrite: cw * rcw / 1e6,
    cacheWrite1h: cw1 * rin * 2 / 1e6,
    total: provider != null ? provider : (priced ? total : 0),
    totalFromProvider: provider != null,
  };
}
function __piUsageToPi(u, msg) {
  const s = u || {}, n = __piP1Num;
  const c = s.costDetail || __piUsagePiCost(msg, s);
  const out = {
    input: n(s.input), output: n(s.output), cacheRead: n(s.cacheRead),
    cacheWrite: n(s.cacheWrite), totalTokens: n(s.totalTokens) ||
      (n(s.input) + n(s.output) + n(s.cacheRead) + n(s.cacheWrite)),
    cost: c,
  };
  if (n(s.cacheWrite1h)) out.cacheWrite1h = n(s.cacheWrite1h);
  if (n(s.reasoning)) out.reasoning = n(s.reasoning);
  return out;
}
function __piUsageFromPi(pi) {
  const p = pi || {}, c = p.cost || {};
  return {
    input: __piP1Num(p.input), output: __piP1Num(p.output),
    cacheRead: __piP1Num(p.cacheRead), cacheWrite: __piP1Num(p.cacheWrite),
    cacheWrite1h: __piP1Num(p.cacheWrite1h), reasoning: __piP1Num(p.reasoning),
    totalTokens: __piP1Num(p.totalTokens),
    providerCost: c.totalFromProvider === true && Number.isFinite(c.total) ? c.total : undefined,
    costDetail: c,
  };
}
function __piUsageCombine(list) {
  const n = __piP1Num;
  const o = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0,
    reasoning: 0, totalTokens: 0, cost: 0, totalFromProvider: true };
  for (const u of list || []) {
    if (!u) continue;
    o.input += n(u.input); o.output += n(u.output);
    o.cacheRead += n(u.cacheRead); o.cacheWrite += n(u.cacheWrite);
    o.cacheWrite1h += n(u.cacheWrite1h || (u.costDetail && u.costDetail.cacheWrite1h));
    o.reasoning += n(u.reasoning);
    o.cost += n(u.costDetail && u.costDetail.total);
    if (u.totalFromProvider !== true) o.totalFromProvider = false;
  }
  o.totalTokens = o.input + o.output + o.cacheRead + o.cacheWrite;
  return o;
}
function __piUsageGroup(list) {
  const g = new Map();
  for (const e of list || []) {
    const m = e && e.message ? e.message : e;
    let key = "Tools";
    if (m && m.role === "toolResult") key = "Tools";
    else if (m && (m.type === "compaction" || m.type === "branch_summary")) key = "summaries";
    else if (m && m.role === "assistant") key = String((m.provider || e.provider || "unknown") + "/" + (m.model || e.model || "unknown"));
    if (!g.has(key)) g.set(key, []);
    g.get(key).push(e);
  }
  const out = {};
  for (const k of Array.from(g.keys()).sort()) out[k] = g.get(k);
  return out;
}
function __piUsageTotalsPi(list) {
  const g = __piUsageGroup(list);
  const out = { byGroup: {}, all: null, totalFromProvider: true };
  for (const k of Object.keys(g)) {
    const us = g[k].map((e) => (e && e.usage) || e).filter(Boolean);
    out.byGroup[k] = __piUsageCombine(us);
    if (!out.byGroup[k].totalFromProvider) out.totalFromProvider = false;
  }
  out.all = __piUsageCombine((list || []).map((e) => (e && e.usage) || e).filter(Boolean));
  out.totalFromProvider = out.all.totalFromProvider;
  return out;
}
function __piUsageEntry(o) {
  const x = o || {};
  return { kind: x.kind || "usage", provider: x.provider || "", model: x.model || "",
    usage: x.usage || {}, note: x.note || "" };
}
__PI_P1_COMPAT_EMBEDDED_PLACEHOLDER;
function __piP1HostOf(baseUrl) {
  try { return String(new URL(String(baseUrl || ""), "http://local.invalid").hostname).toLowerCase(); }
  catch (e) { return String(baseUrl || "").split("/")[2].split(":")[0].toLowerCase(); }
}
function __piP1CompatFor(cfg, modelId) {
  const D = __PI_P1_COMPAT_EMBEDDED;
  if (!D || !cfg) return null;
  const pid = String(cfg.providerId || cfg.provider || "");
  const api = String(cfg.format || cfg.api || "");
  let chosen = null, source = "";
  if (pid && D.providers[pid]) {
    chosen = pid; source = "providerId";
  } else {
    const host = __piP1HostOf(cfg.baseUrl);
    if (host && D.hosts[host]) { chosen = D.hosts[host]; source = "baseUrl"; }
    else {
      const mid = String(modelId || (cfg.model && cfg.model.id) || cfg.model || "");
      for (const p of Object.keys(D.providers)) {
        for (const a of Object.keys(D.providers[p])) {
          if (D.providers[p][a].known.includes(mid)) { chosen = p; source = "modelId"; break; }
        }
        if (chosen) break;
      }
    }
  }
  if (!chosen) return null;
  const pv = D.providers[chosen];
  const apis = api && pv[api] ? [api] : Object.keys(pv);
  for (const a of apis) {
    const e = pv[a];
    if (!e) continue;
    const mid = String(modelId || (cfg.model && cfg.model.id) || cfg.model || "");
    const known = e.known.includes(mid);
    const override = known && e.overrides[mid] ? e.overrides[mid] : {};
    return { provider: chosen, api: a, source, known,
      compat: Object.assign({}, e.defaults || {}, override) };
  }
  return null;
}
function __piProviderCompat(cfg) {
  const hit = __piP1CompatFor(cfg);
  if (!hit) return { provider: "", api: "", source: "default", known: false, used: false,
    compat: { maxTokensField: "max_tokens", supportsStore: false,
      supportsDeveloperRole: false, supportsTemperature: true,
      supportsUsageInStreaming: false } };
  return Object.assign({ used: true }, hit);
}
function __piApplyProviderCompat(req, cfg, messages) {
  try {
    const api = String((cfg && (cfg.format || cfg.api)) || "").toLowerCase();
    if (!["openai-completions", "openai-responses", "anthropic-messages"].includes(api)) return req;
    if (!req || !req.body) return req;
    const hit = __piProviderCompat(cfg);
    if (!hit.used || !hit.known) return req;
    const c = hit.compat, b = Object.assign({}, req.body);
    const h = Object.assign({}, req.headers || {});
    const msgs = Array.isArray(messages) && messages.length ? messages : (b.messages || []);
    if (c.maxTokensField === "max_completion_tokens" && b.max_tokens != null) {
      b.max_completion_tokens = b.max_tokens; delete b.max_tokens;
    } else if (c.maxTokensField === "max_tokens" && b.max_completion_tokens != null) {
      b.max_tokens = b.max_completion_tokens; delete b.max_completion_tokens;
    }
    if (c.supportsStore === false) delete b.store;
    else if (c.supportsStore === true && b.store === undefined) b.store = false;
    if (api === "openai-completions" && c.supportsDeveloperRole !== true && Array.isArray(b.messages))
      b.messages = b.messages.map((m) => m && m.role === "developer" ? Object.assign({}, m, { role: "system" }) : m);
    if (c.supportsTemperature === false) delete b.temperature;
    if (c.requiresReasoningContentOnAssistantMessages === true && Array.isArray(b.messages))
      b.messages = b.messages.map((m) => m && m.role === "assistant" && m.reasoning_content === undefined
        ? Object.assign({}, m, { reasoning_content: "" }) : m);
    if (c.supportsStrictMode === false) {
      delete b.strict;
      if (Array.isArray(b.tools)) b.tools = b.tools.map((t) => {
        if (!t || !t.function) return t;
        const f = Object.assign({}, t.function); delete f.strict;
        return Object.assign({}, t, { function: f });
      });
    }
    if (c.supportsStrictTools === false && Array.isArray(b.tools))
      b.tools = b.tools.map((t) => {
        if (!t || !t.function) return t;
        const f = Object.assign({}, t.function); delete f.strict;
        return Object.assign({}, t, { function: f });
      });
    if (c.supportsUsageInStreaming === true && b.stream) b.stream_options = Object.assign({}, b.stream_options, { include_usage: true });
    if (c.thinkingFormat && c.thinkingFormat !== "disabled" && !b.thinking)
      b.thinking = { type: c.thinkingFormat };
    if (c.cacheControlFormat === "anthropic" && Array.isArray(b.messages) && b.messages.length) {
      const i = b.messages.length - 1;
      b.messages[i] = Object.assign({}, b.messages[i], { cache_control: { type: "ephemeral" } });
    }
    if (c.supportsCacheControlOnTools === true && Array.isArray(b.tools)) b.cache_control = { type: "ephemeral" };
    if (c.sendSessionAffinityHeaders === true && cfg.sessionId)
      h[c.sessionAffinityFormat === "openai" ? "OpenAI-Organization" : "X-Session-Affinity"] = String(cfg.sessionId);
    if (c.supportsLongCacheRetention === true && b.prompt_cache_key === undefined && cfg.sessionId)
      b.prompt_cache_key = String(cfg.sessionId);
    if (c.zaiToolStream === true) b.tool_stream = true;
    if (c.chatTemplateArgs && typeof c.chatTemplateArgs === "object")
      b.chat_template_args = Object.assign({}, c.chatTemplateArgs);
    return Object.assign({}, req, { headers: h, body: b });
  } catch (e) { return req; }
}
if (typeof window !== "undefined") {
  window.__piUsageP1 = window.__piUsageP1 || {};
  Object.assign(window.__piUsageP1, {
    toPi: __piUsageToPi, fromPi: __piUsageFromPi, combine: __piUsageCombine,
    group: __piUsageGroup, totals: __piUsageTotalsPi, entry: __piUsageEntry,
    cost: __piUsagePiCost,
  });
  window.__piProviderCompatP1 = __piProviderCompat;
  window.__piApplyProviderCompatP1 = __piApplyProviderCompat;
}
// __PI_P1_END: usage + provider compat
'''

# ────────────────────────── A: event plane ──────────────────────────
EVENT_BLOCK = r'''
// __PI_P1_BEGIN: event plane
// P1/A · Pi 41 事件 + 原 17 HookPoint（LEGACY_POINTS）+ 58 适配器。
const __PI_P1_POINTS = {
  project_trust: { kind: "Decide", writes: ["trust", "remember", "handled"], onError: "warn" },
  resources_discover: { kind: "Waterfall", writes: ["resources", "paths", "skills", "prompts", "themes"], onError: "fallback" },
  mcp_servers_change: { kind: "Observe", writes: ["observed", "servers"], onError: "warn" },
  session_start: { kind: "Observe", writes: ["observed", "reason", "previousSessionFile"], onError: "warn" },
  session_info_changed: { kind: "Observe", writes: ["observed", "name"], onError: "warn" },
  session_before_switch: { kind: "Decide", writes: ["cancel", "reason", "targetSessionFile"], onError: "warn" },
  session_before_fork: { kind: "Decide", writes: ["cancel", "entryId", "position"], onError: "warn" },
  session_before_compact: { kind: "Decide", writes: ["cancel", "customInstructions", "instructions", "compaction"], onError: "warn" },
  session_compact: { kind: "Observe", writes: ["observed", "compactionEntry", "reason", "willRetry", "fromExtension"], onError: "warn" },
  session_compact_failed: { kind: "Observe", writes: ["observed", "errorMessage", "aborted", "willRetry", "fromExtension"], onError: "warn" },
  session_shutdown: { kind: "Observe", writes: ["observed", "reason"], onError: "warn" },
  session_before_tree: { kind: "Decide", writes: ["cancel", "customInstructions", "summary", "replaceInstructions", "label"], onError: "warn" },
  session_tree: { kind: "Observe", writes: ["observed", "newLeafId", "oldLeafId", "summaryEntry"], onError: "warn" },
  context: { kind: "Waterfall", writes: ["messages", "context", "sessionId"], onError: "fallback" },
  context_with_system: { kind: "Waterfall", writes: ["context", "messages", "system", "tools", "prompt"], onError: "fallback" },
  before_provider_request: { kind: "Waterfall", writes: ["payload", "url", "model", "messages"], onError: "fallback" },
  before_provider_headers: { kind: "Waterfall", writes: ["headers"], onError: "fallback" },
  after_provider_response: { kind: "Observe", writes: ["observed", "status", "headers", "response"], onError: "warn" },
  provider_stream_event: { kind: "Observe", writes: ["observed", "event"], onError: "warn" },
  before_agent_start: { kind: "Waterfall", writes: ["systemPrompt", "systemPromptOptions", "messages", "context"], onError: "fallback" },
  agent_start: { kind: "Observe", writes: ["observed", "agent", "event"], onError: "warn" },
  agent_end: { kind: "Observe", writes: ["observed", "agent", "messages"], onError: "warn" },
  agent_before_settle: { kind: "Decide", writes: ["entries", "action"], onError: "warn" },
  agent_settled: { kind: "Observe", writes: ["observed", "aborted", "entries"], onError: "warn" },
  ui_prompt_start: { kind: "Observe", writes: ["observed", "title", "id"], onError: "warn" },
  ui_prompt_end: { kind: "Observe", writes: ["observed", "id"], onError: "warn" },
  turn_start: { kind: "Observe", writes: ["observed", "turn", "event"], onError: "warn" },
  turn_end: { kind: "Decide", writes: ["entries", "action", "message", "toolResults"], onError: "warn" },
  message_start: { kind: "Observe", writes: ["observed", "message"], onError: "warn" },
  message_update: { kind: "Observe", writes: ["observed", "message", "delta"], onError: "warn" },
  message_end: { kind: "Decide", writes: ["message", "text", "content"], onError: "warn" },
  tool_execution_start: { kind: "Observe", writes: ["observed", "toolCall", "event"], onError: "warn" },
  tool_execution_update: { kind: "Observe", writes: ["observed", "partialResult", "event"], onError: "warn" },
  tool_execution_end: { kind: "Decide", writes: ["result", "isError", "event"], onError: "warn" },
  model_select: { kind: "Observe", writes: ["observed", "provider", "modelId"], onError: "warn" },
  thinking_level_select: { kind: "Observe", writes: ["observed", "level"], onError: "warn" },
  user_bash: { kind: "Decide", writes: ["handled", "result", "command"], onError: "fallback" },
  input: { kind: "Decide", writes: ["text", "images", "handled"], onError: "fallback" },
  tool_call: { kind: "Bail", writes: ["block", "reason", "terminate", "args"], onError: "fallback" },
  tool_result: { kind: "Decide", writes: ["content", "details", "usage", "isError"], onError: "fallback" },
  cache_warming_decision: { kind: "Decide", writes: ["action", "warm", "stop", "promptCacheKey"], onError: "warn" },
};
// 41 个事件名，逐字对齐 Pi ExtensionEvent（排除 session entry draft）。
const __PI_P1_EVENTS = Object.keys(__PI_P1_POINTS);
const __piP1Generic = (a) => ({ norm: (args) => Object.assign({}, (args && args[0]) || {}),
  denorm: (b) => b });
function __piP1PointDef(point) {
  return __piHookBus.POINTS[point] || (__piHookBus.LEGACY_POINTS || {})[point] || null;
}
function has(point) {
  return !!(__piHookBus && __piHookBus._internals && __piHookBus._internals.REGS.some((h) => h.point === point));
}
function __piP1Run(point, ctx, opts) {
  if (!has(point)) return Promise.resolve({ point: point, kind: (__piP1PointDef(point) || {}).kind,
    control: "continue", decision: null, result: {}, patches: [], observed: [], collected: [], votes: [], trace: [] });
  return __piHookBus.run(point, ctx, opts);
}
async function __piP1Emit(name, payload) {
  if (!has(name)) return null;
  return await __piHookBus.run(name, payload || {});
}
async function __piP1Decide(name, payload) {
  if (!has(name)) return {};
  const o = await __piHookBus.run(name, payload || {});
  return Object.assign({}, o.result || {}, { cancelled: !!(o.result && o.result.cancel), control: o.control });
}
const __PI_P1_ADAPTERS = {
  context: { norm: (a) => ({ messages: a && a[0] && a[0].messages, context: a && a[0] && a[0].context, sessionId: a && a[0] && a[0].sessionId }),
    denorm: (b, o) => (o.patches.length ? Object.assign({}, b || {}, o.ctx.messages ? { messages: o.ctx.messages } : {}) : b) },
  context_with_system: { norm: (a) => Object.assign({}, a && a[0] || {}),
    denorm: (b, o) => (o.patches.length ? Object.assign({}, b || {}, { context: o.ctx.context || b }) : b) },
  before_provider_request: { norm: (a) => Object.assign({}, a && a[0] || {}),
    denorm: (b, o) => (o.patches.length ? Object.assign({}, b || {}, { payload: o.ctx.payload != null ? o.ctx.payload : b.payload, url: o.ctx.url || b.url }) : b) },
  before_provider_headers: { norm: (a) => ({ headers: a && a[0] && a[0].headers }),
    denorm: (b, o) => {
      if (!o.patches.length || !o.ctx.headers) return b;
      const h = Object.assign({}, b || {}, o.ctx.headers);
      for (const k of Object.keys(h)) if (h[k] === null || h[k] === undefined) delete h[k];
      return h;
    } },
  before_agent_start: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b) => b },
  input: { norm: (a) => ({ text: a && a[0] && a[0].text, images: a && a[0] && a[0].images }),
    denorm: (b, o) => (o.patches.length ? Object.assign({}, b || {}, o.result || {}) : b) },
  turn_end: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => (o.decision ? { action: o.decision } : b) },
  message_end: { norm: (a) => ({ message: a && a[0] && a[0].message }), denorm: (b, o) => (o.result && o.result.message ? o.result.message : b) },
  tool_call: { norm: (a) => ({ toolCall: a && a[0] && a[0].toolCall, args: a && a[0] && a[0].args }),
    denorm: (b, o) => (o.control === "bail" ? Object.assign({}, b || {}, o.result || {}) : b) },
  tool_result: { norm: (a) => ({ result: a && a[0] && a[0].result, isError: a && a[0] && a[0].isError }),
    denorm: (b, o) => (o.votes.length ? Object.assign({}, b || {}, o.result || {}) : b) },
  cache_warming_decision: { norm: (a) => Object.assign({}, a && a[0] || {}),
    denorm: (b, o) => (o.decision ? Object.assign({}, b || {}, { action: o.decision }) : b) },
  project_trust: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => (o.votes.length ? Object.assign({}, b || {}, o.result || {}) : b) },
  session_before_compact: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => Object.assign({}, b || {}, o.result || {}) },
  session_before_switch: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => Object.assign({}, b || {}, o.result || {}) },
  session_before_fork: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => Object.assign({}, b || {}, o.result || {}) },
  session_before_tree: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => Object.assign({}, b || {}, o.result || {}) },
};
for (const name of __PI_P1_EVENTS) if (!__PI_P1_ADAPTERS[name]) __PI_P1_ADAPTERS[name] = __piP1Generic(name);
const __PI_LEGACY_POINTS = Object.assign({}, __piHookBus.POINTS);
for (const k of Object.keys(__piHookBus.POINTS)) delete __piHookBus.POINTS[k];
Object.assign(__piHookBus.POINTS, __PI_P1_POINTS);
Object.assign(__piHookBus.ADAPTERS, __PI_P1_ADAPTERS);
__piHookBus.LEGACY_POINTS = __PI_LEGACY_POINTS;
__piHookBus.has = has;
__piHookBus.dispatch = (evt, agent) => __piP1DispatchEvent(evt, agent);
__piHookBus.P1 = { events: __PI_P1_EVENTS.slice(), points: __PI_P1_POINTS,
  legacy: __PI_LEGACY_POINTS, adapters: __PI_P1_ADAPTERS,
  emit: __piP1Emit, decide: __piP1Decide, run: __piP1Run, has: has };

// agent core 10 事件桥接：Observe 只读，Decide 回写 evt，agent_end 前后串接 settle 事件。
const __PI_P1_CORE = {
  agent_start: "agent_start", agent_end: "agent_end", turn_start: "turn_start", turn_end: "turn_end",
  message_start: "message_start", message_update: "message_update", message_end: "message_end",
  tool_execution_start: "tool_execution_start", tool_execution_update: "tool_execution_update",
  tool_execution_end: "tool_execution_end",
};
// 保留 v40 B9 静态锚点：Ps 里 `const d = ss(...)` 原样存在，P1 在包装函数里做请求瀑布。
async function __piP1Provider(d, t, i, r) {
  if (d && d.body) {
    const __p1pr = await __piP1Run("before_provider_request", { payload: d.body, url: d.url, model: t.model, messages: r, sessionId: t.sessionId || "" });
    if (__p1pr.patches.length) {
      if (__p1pr.ctx.payload != null) d.body = __p1pr.ctx.payload;
      if (__p1pr.ctx.url) d.url = __p1pr.ctx.url;
    }
    const __fixed = __piApplyProviderCompat(d, t, r);
    if (__fixed && __fixed !== d) { d.body = __fixed.body; d.headers = __fixed.headers; d.url = __fixed.url; }
    const __p1ph = await __piP1Run("before_provider_headers", { headers: d.headers, model: t.model, sessionId: t.sessionId || "" });
    if (__p1ph.patches.length && __p1ph.ctx.headers) {
      const __nh = Object.assign({}, d.headers || {}, __p1ph.ctx.headers);
      for (const __k of Object.keys(__nh)) if (__nh[__k] === null || __nh[__k] === undefined) delete __nh[__k];
      d.headers = __nh;
    }
    const __p1w = await __piP1Run("cache_warming_decision", { model: t.model, messages: r, sessionId: t.sessionId || "" });
    const __p1wa = __p1w.decision || (__p1w.result && __p1w.result.action) || (__p1w.ctx && __p1w.ctx.warm ? "warm" : null);
    if (__p1wa === "stop") delete d.body.prompt_cache_key;
    else if (__p1wa === "warm" && !d.body.prompt_cache_key) d.body.prompt_cache_key = String(t.sessionId || "warm");
  }
  const u = await fn(d, t, i, r);
  await __piP1Emit("after_provider_response", { status: u && u.status, headers: u && u.headers, response: u, sessionId: t.sessionId || "" });
  return u;
}
async function __piP1DispatchEvent(evt, agent) {
  if (!evt || !agent) return true;
  const name = __PI_P1_CORE[evt.type];
  if (!name) return true;
  if (!has(name) && !has("agent_before_settle") && !has("agent_settled")) return true;
  const ctx = { event: evt, agent: agent, message: evt.message, toolCall: evt.toolCall,
    partialResult: evt.partialResult, result: evt.result, isError: evt.isError,
    messages: evt.messages, toolResults: evt.toolResults, sessionId: agent.runSessionId || "" };
  const o = await __piHookBus.run(name, ctx);
  if (name === "message_end" && o.result && o.result.message) evt.message = o.result.message;
  if (name === "turn_end") {
    if (o.result && o.result.message) evt.message = o.result.message;
    const action = o.decision || (o.result && o.result.action);
    if (action) evt.__hookAction = action;
  }
  if (name === "tool_execution_end") {
    if (o.result && "result" in o.result) evt.result = o.result.result;
    if (o.result && "isError" in o.result) evt.isError = o.result.isError;
  }
  if (name === "agent_end" && (has("agent_before_settle") || has("agent_settled"))) {
    const pre = await __piHookBus.run("agent_before_settle", { entries: evt.messages || [], action: evt.__hookAction || null, agent: agent });
    if (pre.result && pre.result.entries) evt.messages = pre.result.entries;
    if (pre.result && pre.result.action) evt.__hookAction = pre.result.action;
    await __piP1Emit("agent_settled", { aborted: !!agent.stopped, entries: evt.messages || [], sessionId: ctx.sessionId });
  }
  return true;
}
if (typeof window !== "undefined") {
  window.__piHookBus = __piHookBus;
  window.__piHookBusP1 = __piHookBus.P1;
  window.__piHookBusNotifyMcpChange = (servers) => __piHookBus.run("mcp_servers_change", { servers: servers || [] });
  window.__piHookBusSelectThinkingLevel = (level) => __piHookBus.run("thinking_level_select", { level: level });
}
// __PI_P1_END: event plane
'''


def build_replacements(embedded_json: str):
    """(描述, 唯一锚点, 替换文本) —— 每项都必须恰好命中一次。"""
    r = []

    def add(desc, old, new, count=None):
        r.append((desc, old, new) if count is None else (desc, old, new, count))

    # ---- usage: cacheWrite1h / providerCost 归一化 ----
    add("usage normalize wrapper",
        'function __piNormalizeUsage(format, raw) {',
        'function __piNormalizeUsageBase(format, raw) {')
    add("usage normalize wrapper tail",
        '  return o;\n}\n// ===== v27 缓存命中率',
        '''  return o;
}
function __piNormalizeUsage(format, raw) {
  const o = __piNormalizeUsageBase(format, raw);
  const cc = raw && raw.cache_creation;
  o.cacheWrite1h = Number.isFinite(cc && cc.ephemeral_1h_input_tokens) && cc.ephemeral_1h_input_tokens > 0
    ? cc.ephemeral_1h_input_tokens : 0;
  const pc = raw && (raw.cost != null ? raw.cost : (raw.total_cost != null ? raw.total_cost : raw.cost_total));
  if (Number.isFinite(pc) && pc >= 0) o.providerCost = pc;
  return o;
}
// ===== v27 缓存命中率''')

    # ---- usage: P1 helpers ----
    add("usage/compat runtime",
        '// ── v40: 会话预算护栏',
        USAGE_BLOCK.replace('__PI_P1_COMPAT_EMBEDDED_PLACEHOLDER;',
                            'const __PI_P1_COMPAT_EMBEDDED = ' + embedded_json + ';')
        + '\n// ── v40: 会话预算护栏')

    # ---- usage: settle ordering & totalTokens ----
    add("settle providerCost before totalFromProvider",
        '  u.source = source;\n  u.totalTokens = n(u.input) + n(u.output);',
        '''  u.providerCost = __piP1ProviderCost(u, cfg, L);
  const __p1Cost = __piUsagePiCost(msg, u);
  u.costDetail = __p1Cost;
  u.totalFromProvider = __p1Cost.totalFromProvider;
  u.source = source;
  u.totalTokens = n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite);''')

    # ---- usage: totals aggregate ----
    add("totals fields",
        '''    requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    prompt: 0, billed: 0, cost: 0, costKnown: !0, estimate: 0, upstream: 0, unknown: 0,
  };
  const n = __piUsageNum;
  for (const m of list || []) {''',
        '''    requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0,
    prompt: 0, billed: 0, cost: 0, costKnown: !0, estimate: 0, upstream: 0, unknown: 0,
    totalTokens: 0, totalFromProvider: !0, costDetail: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: !1 },
  };
  const n = __piUsageNum;
  for (const m of list || []) {''')
    add("totals loop",
        '''    out.cacheRead += n(u.cacheRead); out.cacheWrite += n(u.cacheWrite); out.reasoning += n(u.reasoning);
    const pt = Number.isFinite(u.promptTokens)''',
        '''    out.cacheRead += n(u.cacheRead); out.cacheWrite += n(u.cacheWrite); out.reasoning += n(u.reasoning);
    out.cacheWrite1h += n(u.cacheWrite1h);
    out.totalTokens += n(u.totalTokens) || (n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite));
    if (u.totalFromProvider !== !0) out.totalFromProvider = !1;
    const cd = u.costDetail;
    if (cd) { out.costDetail.input += n(cd.input); out.costDetail.output += n(cd.output);
      out.costDetail.cacheRead += n(cd.cacheRead); out.costDetail.cacheWrite += n(cd.cacheWrite);
      out.costDetail.total += n(cd.total); }
    const pt = Number.isFinite(u.promptTokens)''')

    # ---- HookBus: legacy-aware point lookup + has/dispatch in bus API ----
    add("hookbus hbEmpty point def",
        'kind: (POINTS[point] || {}).kind || "Observe"',
        'kind: (__piP1PointDef(point) || {}).kind || "Observe"')
    add("hookbus run/register def",
        'const def = POINTS[point];',
        'const def = __piP1PointDef(point);')
    add("hookbus decide copy message/entries/cancel",
        'for (const k of ["content", "details", "usage", "isError", "terminate", "messages"])',
        'if (patch.cancel === true) out.decision = "cancel";\n      for (const k of ["content", "details", "usage", "isError", "terminate", "messages", "message", "entries", "cancel", "action"])')
    add("hookbus writes intersect",
        '(POINTS[x.point] && POINTS[x.point].writes)',
        '(__piP1PointDef(x.point) && __piP1PointDef(x.point).writes)')
    add("hookbus stats legacy",
        '''return { apiVersion: API, points: Object.keys(POINTS).length, uses: Object.keys(USE).length,
      adapters: Object.keys(ADAPTERS).length, exts: EXTS.size, hooks: REGS.length,''',
        '''return { apiVersion: API, points: Object.keys(POINTS).length,
      legacyPoints: Object.keys(bus.LEGACY_POINTS || {}).length, uses: Object.keys(USE).length,
      adapters: Object.keys(ADAPTERS).length, exts: EXTS.size, hooks: REGS.length,''')
    add("hookbus api has/dispatch",
        'const bus = { API, POINTS, USE, ADAPTERS, register, trust, enable, unregister, list,',
        'const bus = { API, POINTS, USE, ADAPTERS, has, dispatch: (e, a) => __piP1DispatchEvent(e, a), register, trust, enable, unregister, list,')
    add("hookbus internals USE",
        '    _internals: { REGS, EXTS, STATES } };',
        '    _internals: { REGS, EXTS, STATES, USE } };')

    # ---- HookBus: event plane block ----
    add("event plane block",
        '// ── v10: 长程任务清单工具',
        EVENT_BLOCK + '\n// ── v10: 长程任务清单工具')

    # ---- agent core dispatch ----
    add("agent processEvents dispatch",
        '  async processEvents(e) {\n    switch (e.type) {',
        '  async processEvents(e) {\n    await __piP1DispatchEvent(e, this);\n    switch (e.type) {')

    # ---- context waterfall ----
    add("context waterfall",
        '''async function Pm(t, e, n, s, i) {
  let r = t.messages;
  e.transformContext && (r = await e.transformContext(r, n));
  const o = await e.convertToLlm(r),''',
        '''async function Pm(t, e, n, s, i) {
  let r = t.messages;
  e.transformContext && (r = await e.transformContext(r, n));
  const __p1c = await __piP1Run("context", { messages: r, context: t, sessionId: s && s.sessionId || "" });
  if (__p1c.patches.length && __p1c.ctx.messages) r = __p1c.ctx.messages;
  let o = await e.convertToLlm(r);
  const __p1cs = await __piP1Run("context_with_system", { context: { messages: o, system: e.systemPrompt || "" }, messages: o, sessionId: s && s.sessionId || "" });
  if (__p1cs.patches.length && __p1cs.ctx.context && Array.isArray(__p1cs.ctx.context.messages)) o = __p1cs.ctx.context.messages;''')

    # ---- provider request / headers / warming / compat ----
    add("provider request hooks",
        '''    const d = ss(t, e, n, s, i),
      u = await fn(d, t, i, r);
    if (!u.ok) {''',
        '''    const d = ss(t, e, n, s, i),
      u = await __piP1Provider(d, t, i, r);
    if (!u.ok) {''')

    # ---- tool_call / tool_result ----
    add("tool_call bail",
        '''    const l = Mm(o, n),
      a = Am(o, l);''',
        '''    const l = Mm(o, n);
    let a = Am(o, l);
    const __p1tc = await __piP1Run("tool_call", { toolCall: n, args: a, assistantMessage: e, context: t });
    if (__p1tc.control === "bail") {
      const d = Je((__p1tc.result && __p1tc.result.reason) || "tool_call blocked");
      if (__p1tc.result && __p1tc.result.terminate === true) d.terminate = !0;
      return { kind: "immediate", result: d, isError: !0 };
    }
    if (__p1tc.result && __p1tc.result.args && typeof __p1tc.result.args === "object") a = __p1tc.result.args;''')
    add("tool_result decide",
        '''    } catch (a) {
      (o = Je(a instanceof Error ? a.message : String(a))), (l = !0);
    }
  return { toolCall: n.toolCall, result: o, isError: l, durationMs: s.durationMs };''',
        '''    } catch (a) {
      (o = Je(a instanceof Error ? a.message : String(a))), (l = !0);
    }
  const __p1tr = await __piP1Run("tool_result", { toolCall: n.toolCall, result: o, isError: l, details: o && o.details, usage: o && o.usage, context: t });
  if (__p1tr.votes.length && __p1tr.result) {
    const x = __p1tr.result;
    if ("content" in x) o = Object.assign({}, o, { content: x.content });
    if ("details" in x) o = Object.assign({}, o, { details: x.details });
    if ("usage" in x) o = Object.assign({}, o, { usage: x.usage });
    if ("isError" in x) l = !!x.isError;
  }
  return { toolCall: n.toolCall, result: o, isError: l, durationMs: s.durationMs };''')

    # ---- session events ----
    add("session switch signature",
        'async function Jn(t) {\n  // v27: 若存在后台运行任务',
        '''async function Jn(t, __p1Reason, __p1Parent) {
  const __p1why = __p1Reason || "resume";
  const __p1sw = await __piP1Decide("session_before_switch", { reason: __p1why, targetId: t,
    targetSessionFile: t, previousSessionFile: w && w.activeSessionId, sessionId: w && w.activeSessionId });
  if (__p1sw.cancelled) return;
  // v27: 若存在后台运行任务''')
    add("session start after switch",
        '''    Qn(),
    await pe());
}
async function uc() {''',
        '''    Qn(),
    await pe());
  await __piP1Emit("session_start", { reason: __p1why, sessionId: t,
    previousSessionFile: __p1Parent || (w && w.activeSessionId) || "" });
}
async function uc() {''')
    add("new session reason",
        '    await Jn(t.id),\n    E("#prompt").focus();',
        '    await Jn(t.id, "new"),\n    E("#prompt").focus();')
    add("startup session_start",
        '''    sn(),
    U.restore(),
    Object.defineProperty(window, "piDiagnostics", {''',
        '''    sn(),
    U.restore(),
    await __piP1Emit("session_start", { reason: "startup", sessionId: w && w.activeSessionId || "" }),
    Object.defineProperty(window, "piDiagnostics", {''')
    add("shutdown event",
        'typeof window < "u" && window.addEventListener("beforeunload", () => Nn());',
        'typeof window < "u" && window.addEventListener("beforeunload", () => { __piP1Emit("session_shutdown", { reason: "quit" }); Nn(); });')
    add("fork before event",
        '''async function __piV49DoFork(t, entry) {
  const text = __piV49UserText(entry);''',
        '''async function __piV49DoFork(t, entry) {
  const __p1fork = await __piP1Decide("session_before_fork", { entryId: entry && entry.id, position: "at", sessionId: t && t.id });
  if (__p1fork.cancelled) return;
  const text = __piV49UserText(entry);''')
    add("fork start event",
        '  await Jn(fork.id);\n  Re();',
        '  await Jn(fork.id, "fork", t.id);\n  Re();')
    add("clone start event",
        '  await Jn(clone.id);\n  Re();',
        '  await Jn(clone.id, "new", t.id);\n  Re();')
    add("tree before/after event",
        '''  let res;
  try {
    res = await __piV49Navigate(t, target.id, { summarize, config: w.config });''',
        '''  const __p1tree = await __piP1Decide("session_before_tree", { targetId: target.id, sessionId: t.id, customInstructions: null });
  if (__p1tree.cancelled) return;
  let res;
  try {
    res = await __piV49Navigate(t, target.id, { summarize, config: w.config });''')
    add("tree observe event",
        '''  if (res.cancelled) return;
  U.restore(), await un(), Re(), le();''',
        '''  if (res.cancelled) return;
  await __piP1Emit("session_tree", { newLeafId: target.id, oldLeafId: t.leafId, summaryEntry: res.summaryEntry || null, sessionId: t.id });
  U.restore(), await un(), Re(), le();''')
    add("compaction before event",
        '''  async runCompaction(e, n, s, i) {
    if (this.compactionController) throw new Error("压缩已在进行中。");''',
        '''  async runCompaction(e, n, s, i) {
    const __p1reason = e === "auto" ? "threshold" : e;
    const __p1before = await __piP1Decide("session_before_compact", { reason: __p1reason,
      willRetry: !!n, fromExtension: false, sessionId: this.session && this.session.id, customInstructions: null });
    if (__p1before.cancelled) return { compacted: false, aborted: true, cancelled: true };
    if (this.compactionController) throw new Error("压缩已在进行中。");''')
    add("compaction success event",
        '''        l.compacted
          ? (await this.save(),''',
        '''        l.compacted
          ? (await __piP1Emit("session_compact", { compactionEntry: l.entry || l.summaryEntry || null,
              reason: __p1reason, willRetry: !!n, fromExtension: false, sessionId: this.session && this.session.id }),
            await this.save(),''')
    add("compaction failure event",
        '''          : l.error && !l.aborted && this.h.onError(`压缩失败：${l.error}`),''',
        '''          : l.error && !l.aborted && (await __piP1Emit("session_compact_failed", {
              errorMessage: l.error, aborted: false, willRetry: !!n, fromExtension: false,
              sessionId: this.session && this.session.id }), this.h.onError(`压缩失败：${l.error}`)),''')
    # UI hooks use exact function headers discovered in P0
    add("ui prompt start",
        'function Se(t, e, n, s, i = !1) {',
        'function Se(t, e, n, s, i, r, o) {\n  __piP1Emit("ui_prompt_start", { title: t, id: r, sessionId: "" });')
    add("ui prompt end",
        'function Re() {\n  Dn &&',
        'function Re() {\n  __piP1Emit("ui_prompt_end", { id: Xe, sessionId: "" });\n  Dn &&')
    return r


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="tests/fixtures/legacy-index/index-6b43af336f.js")
    ap.add_argument("--out", default="public/assets")
    ap.add_argument("--compat", default=None, help="embedded.json 路径（默认从 --out 推断）")
    ap.add_argument("--html", default=None, help="兼容参数：不写 live 入口；仅当显式给出且内容含 src 名时替换")
    args = ap.parse_args()

    src = Path(args.src)
    out = Path(args.out)
    text = src.read_text(encoding="utf-8")
    if '// __PI_P1_BEGIN: event plane' in text:
        print("[FAIL] 输入已含 P1 补丁，拒绝二次打补丁", file=sys.stderr)
        return 2

    compat = Path(args.compat) if args.compat else Path("public/assets/providers/compat/embedded.json")
    embedded = json.loads(compat.read_text(encoding="utf-8"))
    embedded_json = json.dumps(embedded, ensure_ascii=False, sort_keys=True, separators=(",", ":"))

    reps = build_replacements(embedded_json)
    for desc, old, new, *rest in reps:
        count = rest[0] if rest else 1
        found = text.count(old)
        if found != count:
            print(f"[FAIL] 锚点 {desc}: 期望 {count} 命中，实际 {found}", file=sys.stderr)
            return 2

    patched = text
    for desc, old, new, *rest in reps:
        count = rest[0] if rest else 1
        patched = patched.replace(old, new, count)

    # 必须保留的 P0 / live 标记
    for token in ["__piV49", "__piUsageLedgerV39", "__piBudgetGuardV40", "wave3-app-CIgYGLr8.js"]:
        if token in text and token not in patched and token != "wave3-app-CIgYGLr8.js":
            print(f"[FAIL] P0 标记丢失: {token}", file=sys.stderr)
            return 2

    out.mkdir(parents=True, exist_ok=True)
    new_name = f"index-{sha10(patched.encode('utf-8'))}.js"
    (out / new_name).write_text(patched, encoding="utf-8")

    if args.html:
        # 绝不允许改真实 live index.html；调用方必须传临时路径。
        hp = Path(args.html)
        if hp.resolve() == Path("public/index.html").resolve():
            print("[FAIL] --html 不得指向 public/index.html", file=sys.stderr)
            return 2
        h = hp.read_text(encoding="utf-8")
        if src.name in h:
            hp.write_text(h.replace(src.name, new_name), encoding="utf-8")

    print(f"[OK] src={src.name} -> {new_name}")
    print(f"  bytes={len(patched.encode('utf-8'))} sha256={hashlib.sha256(patched.encode('utf-8')).hexdigest()}")
    print(f"  patches={len(reps)} compatSource={embedded.get('source')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
