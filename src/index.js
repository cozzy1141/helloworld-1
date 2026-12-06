import { Logger, safeUrl } from "./logger.js";
import { handleLogsApi } from "./log-api.js";
import { withMcpProxy } from "../worker/src/mcp-entry.ts";

var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker/index.js
var __defProp2 = Object.defineProperty;
var __name2 = /* @__PURE__ */ __name((target, value) => __defProp2(target, "name", { value, configurable: true }), "__name");
var __defProp22 = Object.defineProperty;
var __name22 = /* @__PURE__ */ __name2((target, value) => __defProp22(target, "name", { value, configurable: true }), "__name");
var PRIVATE_HOSTS = /* @__PURE__ */ new Set(["localhost", "localhost.localdomain"]);
var DNS_REBIND_SUFFIXES = [".nip.io", ".sslip.io", ".loca.lt", ".trycloudflare.com"];
function isPrivateIpv4(host) {
  const segs = host.split(".");
  if (segs.length !== 4 || segs.some((s) => !/^\d{1,3}$/.test(s))) return false;
  const n = segs.map(Number);
  if (n.some((x) => x > 255)) return true;
  const [a, b] = n;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}
__name(isPrivateIpv4, "isPrivateIpv4");
__name2(isPrivateIpv4, "isPrivateIpv4");
__name22(isPrivateIpv4, "isPrivateIpv4");
function assertSafeUrl(input) {
  let u;
  try {
    u = new URL(input);
  } catch {
    throw new Error("URL \u65E0\u6548");
  }
  if (u.protocol !== "https:") throw new Error("\u4EC5\u5141\u8BB8 https \u4E0A\u6E38");
  if (u.username || u.password) throw new Error("\u4E0D\u5141\u8BB8\u5E26\u51ED\u8BC1\u7684 URL");
  let host = u.hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (PRIVATE_HOSTS.has(host) || host.endsWith(".localhost")) throw new Error("\u4E0D\u5141\u8BB8\u5185\u7F51\u5730\u5740");
  for (const suffix of DNS_REBIND_SUFFIXES) {
    if (host.endsWith(suffix)) throw new Error("\u4E0D\u5141\u8BB8 DNS \u91CD\u7ED1\u5B9A\u57DF\u540D");
  }
  if (/^\d+(\.\d+)*$/.test(host)) throw new Error("\u4E0D\u5141\u8BB8\u5185\u7F51\u5730\u5740");
  if (/^0x[0-9a-f]+$/i.test(host)) throw new Error("\u4E0D\u5141\u8BB8\u5185\u7F51\u5730\u5740");
  if (/^[0-9a-f.]+$/i.test(host) && /\d/.test(host) && host.includes(".")) throw new Error("\u4E0D\u5141\u8BB8\u5185\u7F51\u5730\u5740");
  if (isPrivateIpv4(host)) throw new Error("\u4E0D\u5141\u8BB8\u5185\u7F51\u5730\u5740");
  if (host.startsWith("[")) {
    const inner = host.slice(1, -1);
    if (inner === "::" || inner === "::1" || inner.includes("::ffff:")) throw new Error("\u4E0D\u5141\u8BB8\u5185\u7F51\u5730\u5740");
  }
  const segs = u.pathname.toLowerCase().split("/").filter(Boolean);
  if (segs.some((s) => ["admin", "debug", "metrics", "internal", "actuator", "management", "_admin"].includes(s) || s.startsWith("_ah") || s.startsWith("__"))) {
    throw new Error("\u4E0D\u5141\u8BB8\u7BA1\u7406\u8DEF\u5F84");
  }
  const banned = /* @__PURE__ */ new Set(["key", "api_key", "apikey", "access_key", "access_token", "token", "secret", "password", "signature"]);
  for (const k of u.searchParams.keys()) {
    if (banned.has(k.toLowerCase())) throw new Error("\u4E0D\u5141\u8BB8 URL \u67E5\u8BE2\u53C2\u6570\u643A\u5E26\u5BC6\u94A5\uFF0C\u8BF7\u628A\u5BC6\u94A5\u653E\u8FDB Authorization header");
  }
  return u;
}
__name(assertSafeUrl, "assertSafeUrl");
__name2(assertSafeUrl, "assertSafeUrl");
__name22(assertSafeUrl, "assertSafeUrl");
function validSeg(s) {
  return !!s && s.length <= 300 && !s.includes("..") && !/[\0-\x1f]/.test(s);
}
__name(validSeg, "validSeg");
__name2(validSeg, "validSeg");
__name22(validSeg, "validSeg");
function assertGithubUrl(input) {
  let u;
  try {
    u = new URL(input);
  } catch {
    throw new Error("URL \u65E0\u6548");
  }
  if (u.protocol !== "https:") throw new Error("\u4EC5\u5141\u8BB8 https://api.github.com");
  if (u.hostname.toLowerCase() !== "api.github.com") throw new Error("\u4EC5\u5141\u8BB8 api.github.com");
  if (u.username || u.password) throw new Error("\u4E0D\u5141\u8BB8\u5E26\u51ED\u8BC1\u7684 URL");
  const segs = u.pathname.split("/").filter(Boolean);
  if (segs.some((s) => !validSeg(s))) throw new Error("\u8DEF\u5F84\u542B\u975E\u6CD5\u7247\u6BB5");
  if (segs[0] !== "repos" || !validSeg(segs[1] || "") || !validSeg(segs[2] || "")) throw new Error("\u8DEF\u5F84\u4E0D\u5728\u767D\u540D\u5355");
  const qKeys = [...u.searchParams.keys()].map((k) => k.toLowerCase());
  if (segs.length === 3) {
    if (qKeys.length) throw new Error("\u4ED3\u5E93\u5143\u6570\u636E\u4E0D\u5141\u8BB8\u67E5\u8BE2\u53C2\u6570");
    return u;
  }
  if (segs.length === 6 && segs[3] === "git" && segs[4] === "trees" && validSeg(segs[5] || "")) {
    if (qKeys.length !== 1 || qKeys[0] !== "recursive" || u.searchParams.get("recursive") !== "1") {
      throw new Error("trees \u63A5\u53E3\u4EC5\u5141\u8BB8 ?recursive=1");
    }
    return u;
  }
  if (segs.length >= 5 && segs[3] === "contents" && segs.slice(4).every(validSeg)) {
    if (qKeys.some((k) => k !== "ref")) throw new Error("contents \u63A5\u53E3\u4EC5\u5141\u8BB8 ?ref=");
    return u;
  }
  throw new Error("\u8DEF\u5F84\u4E0D\u5728\u767D\u540D\u5355");
}
__name(assertGithubUrl, "assertGithubUrl");
__name2(assertGithubUrl, "assertGithubUrl");
__name22(assertGithubUrl, "assertGithubUrl");
// Pyodide 反向代理：浏览器只请求本站 /proxy/pyodide/**，Worker 把前缀之后的路径原样
// 转发到 4 个 jsdelivr 镜像（前两个并行竞速，失败再试其余，最后走边缘缓存），
// 并在 Cloudflare 边缘缓存。浏览器不直连 CDN，避免“90 秒超时 + 两次重试”的失败。
// 上游域名写死、路径解码后逐段白名单校验（首段必须是版本目录），杜绝 SSRF / 路径穿越。
var PYODIDE_VERSION = "v314.0.7";
var PYODIDE_PROXY_PREFIX = "/proxy/pyodide/";
var PYODIDE_LEGACY_PREFIX = "/pyodide/"; // 兼容已缓存的旧页面，不再是文档入口
// 4 个 jsdelivr 镜像：移动网络/部分地区对单个 CDN 节点会间歇性超时或丢包，
// 多镜像竞速 + 边缘缓存兜底可把「有时加载失败」压到最低。
var PYODIDE_UPSTREAM_ORIGINS = [
  "https://cdn.jsdelivr.net/pyodide/",
  "https://fastly.jsdelivr.net/pyodide/",
  "https://gcore.jsdelivr.net/pyodide/",
  "https://testingcf.jsdelivr.net/pyodide/"
];
function pyodideMime(file) {
  if (/\.(mjs|js)$/i.test(file)) return "text/javascript; charset=utf-8";
  if (/\.wasm$/i.test(file)) return "application/wasm";
  if (/\.json$/i.test(file)) return "application/json; charset=utf-8";
  if (/\.(zip|whl)$/i.test(file)) return "application/zip";
  if (/\.(tar\.gz|tgz|gz)$/i.test(file)) return "application/gzip";
  if (/\.(py|txt|md)$/i.test(file)) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}
// 只接受 /pyodide/vX.Y.Z/... 形式的相对路径；解码后逐段校验，拒绝 .. / 空段 / 反斜杠。
function pyodideRelativePath(pathname) {
  const rel = pathname.startsWith(PYODIDE_PROXY_PREFIX)
    ? pathname.slice(PYODIDE_PROXY_PREFIX.length)
    : pathname.slice(PYODIDE_LEGACY_PREFIX.length);
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch (e) { return null; }
  if (!decoded || decoded.length > 300 || decoded.endsWith("/")) return null;
  const segs = decoded.split("/");
  if (!/^v[0-9][A-Za-z0-9._+-]*$/.test(segs[0])) return null;
  for (const s of segs) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._+~@-]*$/.test(s) || s.includes("..") || s.includes("\\")) return null;
  }
  return segs.join("/");
}
async function pyodideReply(request, logger) {
  const __t0 = Date.now();
  const __sp = logger.child("pyodide");
  if (request.method !== "GET" && request.method !== "HEAD")
    return jsonReply({ error: { message: "method not allowed" } }, 405, { Allow: "GET, HEAD" });
  const rel = pyodideRelativePath(new URL(request.url).pathname);
  if (!rel) return jsonReply({ error: { message: "invalid pyodide path" } }, 400);
  // 边缘缓存兜底：上游全挂时仍能返回此前成功缓存过的运行时文件
  const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
  const cacheKey = new Request("https://pyodide-cache.internal/" + rel);
  const big = /\.(wasm|zip|whl|gz|tgz)$/i.test(rel);
  const timeoutMs = big ? 20000 : 8000;   // 小文件快失败快换源；大文件给足传输时间
  const diag = [];
  const attempt = async (origin) => {
    try {
      const r = await fetch(origin + rel, {
        method: request.method,
        redirect: "manual",
        cf: { cacheTtl: 86400, cacheEverything: true },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!r.ok) { void r.body?.cancel?.(); throw new Error("HTTP " + r.status); }
      return { r, origin };
    } catch (e) {
      diag.push(origin.replace("https://", "") + ":" + (e?.message || "fail"));
      throw e;
    }
  };
  // 前两个镜像并行竞速，谁先成功用谁；都失败再串行试剩下两个
  let winner = null;
  const first = PYODIDE_UPSTREAM_ORIGINS.slice(0, 2).map(attempt);
  try { winner = await Promise.any(first); } catch (e) {}
  first.forEach((p) => p.then((res) => {
    if (res !== winner) void res.r.body?.cancel?.();
  }, () => {}));
  if (!winner) {
    for (const origin of PYODIDE_UPSTREAM_ORIGINS.slice(2)) {
      try { winner = await attempt(origin); break; } catch (e) {}
    }
  }
  if (!winner) {
    const cached = cache ? await cache.match(cacheKey) : null;
    if (cached) {
      logger.warn("pyodide", "served from edge cache fallback", { diagnostic: diag.join(" | ").slice(0, 200), big }, { spanId: __sp.spanId, parentSpanId: __sp.parentSpanId, status: 200, durMs: Date.now() - __t0, force: true });
      const h = new Headers(cached.headers);
      h.set("X-Pyodide-Source", "edge-cache-fallback");
      h.set("X-Pyodide-Diagnostic", diag.join(" | ").slice(0, 300));
      return new Response(request.method === "HEAD" ? null : cached.body, { status: 200, headers: h });
    }
    logger.error("pyodide", "all pyodide mirrors unavailable", { diagnostic: diag.join(" | ").slice(0, 200), big }, { spanId: __sp.spanId, parentSpanId: __sp.parentSpanId, status: 502, durMs: Date.now() - __t0, force: true });
    return jsonReply({ error: { message: "pyodide upstream unavailable", diagnostic: diag } }, 502);
  }
  const upstream = winner.r;
  logger.info("pyodide", "pyodide mirror served", { mirror: winner.origin.replace("https://", ""), big, rel: rel.slice(0, 120) }, { spanId: __sp.spanId, parentSpanId: __sp.parentSpanId, status: upstream.status, durMs: Date.now() - __t0 });
  const out = new Headers();
  // jsdelivr 对 python_stdlib.zip / pyodide.asm.js 等会给出错误 MIME，按扩展名推断优先
  const inferred = pyodideMime(rel);
  const ct = upstream.headers.get("Content-Type");
  out.set("Content-Type", inferred !== "application/octet-stream" ? inferred : (ct || inferred));
  for (const h of ["ETag", "Last-Modified"]) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("Cache-Control", "public, max-age=31536000, immutable");
  out.set("X-Content-Type-Options", "nosniff");
  out.set("Referrer-Policy", "no-referrer");
  out.set("Access-Control-Allow-Origin", "*");
  out.set("Cross-Origin-Resource-Policy", "cross-origin");
  out.set("Vary", "Origin");
  out.set("X-Pyodide-Source", winner.origin.replace("https://", ""));
  const response = new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: out
  });
  // 写入边缘缓存（缓存副本去掉 Vary，保证 cache.match 一定能命中）
  if (request.method === "GET" && cache) {
    try {
      const ch = new Headers(out);
      ch.delete("Vary");
      ch.delete("X-Pyodide-Source");
      await cache.put(cacheKey, new Response(response.clone().body, { status: 200, headers: ch }));
    } catch (e) {}
  }
  return response;
}
__name(pyodideReply, "pyodideReply");

var SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' 'self'",
  "connect-src 'self' https://pypi.org https://files.pythonhosted.org data: blob:",
  "worker-src blob:",
  "style-src 'unsafe-inline'",
  "img-src data: blob:"
].join("; ");
var SANDBOX_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>one agent sandbox</title></head><body><script>
(function () {
  'use strict';
  // Pyodide v314.0.7：运行时经本站同源反向代理 /proxy/pyodide/** 拉取 cdn.jsdelivr.net，
  // Worker 在 Cloudflare 边缘缓存；浏览器无需直连外部 CDN，首次加载通常在 3-15 秒内完成。
  var PYODIDE_INDEX = '/proxy/pyodide/v314.0.7/full/';
  var PYODIDE_BOOT_TIMEOUT = 60000;
  var fs = new Map();
  var pyodide = null;
  var pyodidePromise = null;
  var pyodideLoadCount = 0;
  var busy = false;
  function post(m) { try { parent.postMessage(m, '*'); } catch (e) {} }
  function progress(token, message) { post({ type: 'pi-progress', token: token, message: message }); }
  function mapToObj(m) { var o = {}; m.forEach(function (v, k) { o[k] = v; }); return o; }
  function entries(obj) {
    var out = [];
    if (!obj) return out;
    for (var k in obj) { if (Object.prototype.hasOwnProperty.call(obj, k)) out.push({ path: k, content: String(obj[k]) }); }
    return out;
  }
  // \u4EE3\u7801\u9759\u6001\u9884\u68C0\uFF1A\u547D\u4E2D\u300C\u6D4F\u89C8\u5668\u6C99\u7BB1\u786E\u5B9A\u505A\u4E0D\u5230\u300D\u7684\u6A21\u5F0F\u65F6\u76F4\u63A5\u7ED9\u51FA\u964D\u7EA7\u5EFA\u8BAE\uFF0C\u907F\u514D\u767D\u8DD1\u4E00\u8F6E\u8D85\u65F6
  function precheck(code) {
    var rules = [
      [/npm\\s+(install|i|ci)\\b|yarn\\s+add\\b|pnpm\\s+(add|install)\\b/i,
        '\u68C0\u6D4B\u5230\u5305\u5B89\u88C5\u547D\u4EE4\u3002JS \u6C99\u7BB1\u6CA1\u6709 npm/\u5305\u7BA1\u7406\u5668\u4E0E\u7F51\u7EDC\uFF1B\u7EAF Python \u5E93\u8BF7\u6539\u7528 language="python"\uFF08\u5185\u7F6E\u5305\u81EA\u52A8\u52A0\u8F7D\uFF0C\u5176\u4ED6\u7528 micropip.install\uFF09\uFF1B\u591A\u6587\u4EF6 Node/npm \u5DE5\u7A0B\u8BF7\u52A0\u8F7D skill\u300Cwebcontainer-runtime\u300D\u6539\u7528 WebContainer \u8FD0\u884C\u65F6\uFF08npm install / spawn \u53EF\u771F\u5B9E\u6267\u884C\uFF09\u3002'],
      [/\\brequire\\s*\\(\\s*['"](docx|pptxgenjs|xlsx|exceljs|pdf-lib|pdfkit|jspdf|sharp|canvas|cheerio|lodash|axios|node-fetch|fs-extra|jszip|archiver|uuid|dayjs|moment)['"]\\s*\\)/i,
        '\u68C0\u6D4B\u5230 Node \u7B2C\u4E09\u65B9\u5E93 require()\u3002JS \u6C99\u7BB1\u53EA\u5185\u7F6E fs / path / console\uFF1BWord/Excel/PPT/PDF \u7B49\u8BF7\u6539\u7528 language="python"\uFF08python-docx / openpyxl / python-pptx / reportlab\uFF09\uFF0C\u6216\u5199\u6210\u81EA\u5305\u542B\u7EAF JS\u3002'],
      [/\\bimport\\s+[^;]*?\\bfrom\\s*['"][^'"\\.\\/][^'"]*['"]/i,
        '\u68C0\u6D4B\u5230 ESM \u5305\u5BFC\u5165\u3002Web Worker \u6CA1\u6709\u6A21\u5757\u89E3\u6790\u4E0E\u7F51\u7EDC\uFF1B\u8BF7\u628A\u903B\u8F91\u6539\u6210\u81EA\u5305\u542B\u7EAF JS\uFF0C\u6216\u6539\u7528 language="python"\u3002'],
      [/\\bdocument\\s*\\.(getElementById|querySelector|createElement|body|write)|\\bwindow\\s*\\.(alert|document|location)|\\balert\\s*\\(/i,
        '\u68C0\u6D4B\u5230 DOM API\u3002JS \u8FD0\u884C\u5728 Web Worker\uFF0C\u6CA1\u6709 DOM/UI\uFF1B\u7EAF\u8BA1\u7B97\u4E0E\u6587\u4EF6\u5904\u7406\u8BF7\u7528 fs / console\uFF0C\u9700\u8981\u754C\u9762\u8BF7\u7528 write \u751F\u6210 HTML \u518D preview\u3002']
    ];
    for (var i = 0; i < rules.length; i++) if (rules[i][0].test(code)) return rules[i][1];
    return null;
  }

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    // \u80FD\u529B\u63A2\u9488\uFF1A\u4F9B\u9A8C\u6536\u811A\u672C\u786E\u8BA4\u300C\u672A\u8DD1 python \u65F6 Pyodide \u5B8C\u5168\u672A\u52A0\u8F7D\u300D
    if (d.type === 'pi-status' && !d.runtime) {
      post({ type: 'pi-status', token: d.token, runtime: 'sandbox',
             pyodideLoaded: !!pyodide, pyodideLoadCount: pyodideLoadCount,
             pyodideIndex: PYODIDE_INDEX, busy: busy });
      return;
    }
    // v3 预热通道：父页面在空闲期提前触发，把 Pyodide 加载移出执行预算。
    // 不占用 busy，ensurePyodide 自带 pyodidePromise 单例，与 pi-execute 并发也只加载一次。
    if (d.type === 'pi-warmup') {
      ensurePyodide(d.token).then(function () {
        post({ type: 'pi-warm', token: d.token, ok: true, runtime: 'pyodide' });
      }, function (e) {
        post({ type: 'pi-warm', token: d.token, ok: false, error: String(e && e.message || e) });
      });
      return;
    }
    if (d.type === 'pi-init') {
      fs.clear();
      var files = d.files || [];
      for (var i = 0; i < files.length; i++) fs.set(files[i].path, files[i].content);
      post({ type: 'pi-ready', token: d.token });
      return;
    }
    if (d.type === 'pi-execute') {
      if (busy) { post({ type: 'pi-result', token: d.token, logs: [], error: '\u6C99\u7BB1\u5FD9\uFF1A\u4E0A\u4E00\u6B21\u6267\u884C\u672A\u7ED3\u675F', files: [] }); return; }
      busy = true;
      var started = Date.now();
      if (d.language !== 'python') {
        var hint = precheck(String(d.code || ''));
        if (hint) {
          busy = false;
          post({ type: 'pi-result', token: d.token, logs: [], error: '[\u9884\u68C0] ' + hint,
                 files: [], precheck: true, durationMs: 0, filesWritten: 0 });
          return;
        }
      }
      if (d.language !== 'python') post({ type: 'pi-phase', token: d.token, phase: 'execute' });
      var task = (d.language === 'python') ? runPython(d) : runJs(d);
      task.then(function (r) {
        busy = false;
        post({ type: 'pi-result', token: d.token, logs: r.logs, error: r.error || null, files: r.files,
               durationMs: Date.now() - started, filesWritten: (r.files || []).length });
      }, function (e) {
        busy = false;
        post({ type: 'pi-result', token: d.token, logs: [], error: String(e && e.message || e), files: [],
               durationMs: Date.now() - started, filesWritten: 0 });
      });
    }
  });

  function runJs(d) {
    return new Promise(function (resolve) {
      var logs = [];
      var prelude = 'var __vfs=' + JSON.stringify(mapToObj(fs)) + ';\\n'
        + 'var __written={};\\n'
        + 'var __cwd="/workspace";\\n'
        + 'var __resolve=function(p){p=String(p);if(p.charAt(0)==="/")return p;'
        + 'var a=(__cwd+"/"+p).split("/"),o=[];for(var i=0;i<a.length;i++){'
        + 'if(a[i]==="..")o.pop();else if(a[i]&&a[i]!==".")o.push(a[i])}return "/"+o.join("/")};\\n'
        + 'var __dirs={};\\n'
        + 'var fs={'
        + 'readFileSync:function(p){var k=__resolve(p);if(!Object.prototype.hasOwnProperty.call(__vfs,k))throw new Error("ENOENT: no such file, open \\'"+k+"\\'");return __vfs[k];},'
        + 'writeFileSync:function(p,c){var k=__resolve(p);__vfs[k]=String(c);__written[k]=__vfs[k];},'
        + 'appendFileSync:function(p,c){var k=__resolve(p);__vfs[k]=(Object.prototype.hasOwnProperty.call(__vfs,k)?__vfs[k]:"")+String(c);__written[k]=__vfs[k];},'
        + 'existsSync:function(p){var k=__resolve(p);return Object.prototype.hasOwnProperty.call(__vfs,k)||Object.prototype.hasOwnProperty.call(__dirs,k);},'
        + 'mkdirSync:function(p){__dirs[__resolve(p)]=!0;return __resolve(p);},'
        + 'readdirSync:function(p){var d=__resolve(p||"/");if(d.charAt(d.length-1)!=="/")d+="/";var out=[],seen={};'
        + 'Object.keys(__vfs).concat(Object.keys(__dirs)).forEach(function(k){if(k.indexOf(d)===0){'
        + 'var r=k.slice(d.length).split("/")[0];if(r&&!seen[r]){seen[r]=1;out.push(r)}}});return out;},'
        + 'statSync:function(p){var k=__resolve(p),f=Object.prototype.hasOwnProperty.call(__vfs,k);'
        + 'if(!f&&!Object.prototype.hasOwnProperty.call(__dirs,k))throw new Error("ENOENT: "+k);'
        + 'return{isFile:function(){return f},isDirectory:function(){return !f},size:f?__vfs[k].length:0};},'
        + 'copyFileSync:function(a,b){var x=__resolve(a),y=__resolve(b);'
        + 'if(!Object.prototype.hasOwnProperty.call(__vfs,x))throw new Error("ENOENT: "+x);'
        + '__vfs[y]=__vfs[x];__written[y]=__vfs[y];},'
        + 'list:function(p){p=__resolve(p||"/");return Object.keys(__vfs).filter(function(k){return k.indexOf(p)===0;});}};\\n'
        + 'var module={exports:{}},exports=module.exports;\\n'
        + 'var process={env:{},platform:"browser",version:"",argv:["sandbox"],cwd:function(){return __cwd}};\\n'
        + 'var __path={join:function(){return [].slice.call(arguments).join("/").split("/").filter(function(x){return x}).join("/")},'
        + 'basename:function(p){return String(p).split("/").pop()},'
        + 'dirname:function(p){var a=String(p).split("/");a.pop();return a.join("/")||"/"},'
        + 'extname:function(p){var b=String(p).split("/").pop(),i=b.lastIndexOf(".");return i>0?b.slice(i):""},'
        + 'resolve:function(){return __resolve(this.join.apply(this,arguments))},'
        + 'isAbsolute:function(p){return String(p).charAt(0)==="/"},sep:"/",delimiter:":"};\\n'
        + 'var require=function(id){id=String(id).replace(/^node:/,"");'
        + 'if(id==="fs")return fs;if(id==="path")return __path;'
        + 'throw new Error("\u6D4F\u89C8\u5668\u6C99\u7BB1\u4E0D\u652F\u6301 Node/npm \u6A21\u5757 "+JSON.stringify(id)+"\u3002\u8FD9\u4E0D\u662F Node.js \u73AF\u5883\uFF1A\u6CA1\u6709 require\u3001npm \u5305\u3001DOM \u6216\u7F51\u7EDC\u3002'
        + '\u53EF\u7528\u5168\u5C40 fs(readFileSync/writeFileSync/appendFileSync/existsSync/mkdirSync/readdirSync/statSync/copyFileSync/list)\u3001console\u3001path\u3001\u6807\u51C6 JS\uFF1B'
        + '\u9700\u8981\u7B2C\u4E09\u65B9\u5E93\u8BF7\u6539\u7528 language=python\uFF08Pyodide\uFF09\u3002")};\\n'
        + 'var __fmt=function(a){return a.map(function(x){try{var t=typeof x;if(t==="string")return x;'
        + 'if(t==="undefined")return "undefined";if(t==="bigint")return String(x)+"n";'
        + 'if(t==="function")return "[Function "+(x.name||"anonymous")+"]";var s=JSON.stringify(x);'
        + 'return s===undefined?String(x):s;}catch(e){return String(x);}}).join(" ");};\\n'
        + 'var __timers={};\\n'
        + 'var __emit=function(k,s){self.postMessage({__pi:1,k:k,s:s,t:Date.now()})};\\n'
        + 'var console={'
        + 'log:function(){__emit("log",__fmt([].slice.call(arguments)));},'
        + 'info:function(){__emit("log",__fmt([].slice.call(arguments)));},'
        + 'debug:function(){__emit("log",__fmt([].slice.call(arguments)));},'
        + 'warn:function(){__emit("warn",__fmt([].slice.call(arguments)));},'
        + 'error:function(){__emit("error",__fmt([].slice.call(arguments)));},'
        + 'assert:function(c){if(!c)__emit("error","Assertion failed: "+__fmt([].slice.call(arguments,1)));},'
        + 'table:function(x){__emit("log",__fmt([x]));},'
        + 'time:function(k){__timers[String(k||"default")]=Date.now();},'
        + 'timeEnd:function(k){var n=String(k||"default"),s=__timers[n];'
        + '__emit("log",n+": "+(s===undefined?"(no timer)":(Date.now()-s)+"ms"));delete __timers[n];}};\\n';
      var body = '(async function(){\\n' + d.code + '\\n})().then(function(){self.postMessage({__pi:1,k:"done",w:__written});},function(e){self.postMessage({__pi:1,k:"err",w:__written,s:String(e&&(e.stack||e.message)||e)});});';
      var blob = new Blob([prelude + body], { type: 'text/javascript' });
      var worker = new Worker(URL.createObjectURL(blob));
      var settled = false;
      function finish(r) { if (settled) return; settled = true; worker.terminate(); resolve(r); }
      function cleanErr(x) {
        var t = String(x == null ? '' : x).replace(/blob:(?:null|https?:\\/\\/[^\\/\\s]+)\\/[0-9a-f-]+/gi, 'sandbox.js');
        if (/require is not defined|module is not defined|exports is not defined|Buffer is not defined|process is not defined/.test(t))
          t += '\\n[\u63D0\u793A] JS \u6C99\u7BB1\u662F\u6D4F\u89C8\u5668 Web Worker\uFF0C\u4E0D\u662F Node.js\uFF1A\u4E0D\u8981\u4F7F\u7528 require/module/Buffer\uFF1B\u53EF\u7528\u5168\u5C40 fs\u3001console\u3001path\uFF0C\u6216\u6539\u7528 language=python\u3002';
        return t;
      }
      worker.onmessage = function (ev2) {
        var m = ev2.data;
        if (!m || m.__pi !== 1) return;
        if (m.k === 'log' || m.k === 'warn' || m.k === 'error') logs.push(m.s);
        else if (m.k === 'done') finish({ logs: logs, files: entries(m.w) });
        else if (m.k === 'err') finish({ logs: logs, error: cleanErr(m.s), files: entries(m.w) });
      };
      worker.onerror = function (e) { finish({ logs: logs, error: cleanErr(e && e.message || e), files: [] }); };
    });
  }

  // \u6309\u9700\u52A0\u8F7D\uFF1A\u53EA\u6709 language==='python' \u7684\u6267\u884C\u624D\u4F1A\u8D70\u5230\u8FD9\u91CC\uFF0CJS \u4EFB\u52A1\u4E0D\u53D1\u8D77\u4EFB\u4F55 CDN \u8BF7\u6C42
  function ensurePyodide(token, retry) {
    if (pyodide) return Promise.resolve(pyodide);
    if (pyodidePromise) return pyodidePromise;
    pyodideLoadCount++;
    progress(token, '正在按需加载 Python 运行时（同源反向代理 /proxy/pyodide → jsdelivr 多镜像，通常 3-15 秒）…');
    var bootLogs = [];
    var capture = function (s) { if (s) bootLogs.push(String(s)); };
    // \u6D4F\u89C8\u5668\u4F1A\u7F13\u5B58\u5931\u8D25\u7684\u52A8\u6001 import()\uFF1A\u91CD\u8BD5\u65F6\u52A0 bust \u53C2\u6570\uFF0C\u5426\u5219\u540C\u4E00 URL \u4F1A\u4E00\u76F4\u6CBF\u7528\u5931\u8D25\u7ED3\u679C
    // 固定 bust 参数：避免浏览器沿用旧版本缓存过的无 CORS 头 / 失败结果；重试时再叠加 pi_retry
    var modUrl = PYODIDE_INDEX + 'pyodide.mjs?pi_v=2' +
                 (pyodideLoadCount > 1 ? '&pi_retry=' + pyodideLoadCount : '');
    var loading = import(modUrl).then(function (mod) {
      return mod.loadPyodide({ indexURL: PYODIDE_INDEX, stdout: capture, stderr: capture });
    }).then(function (py) {
      pyodide = py;
      try { py.FS.mkdirTree('/workspace'); py.FS.chdir('/workspace'); } catch (e) {}
      progress(token, 'Python 运行时就绪（v314.0.7，经 /proxy/pyodide 反向代理）。');
      return py;
    });
    var timer;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        reject(new Error('[Pyodide] \u52A0\u8F7D\u8D85\u65F6\uFF08' + (PYODIDE_BOOT_TIMEOUT / 1000) + 's\uFF09\u3002'
          + '运行时由站点同源反向代理 /proxy/pyodide 拉取 cdn.jsdelivr.net，无需直连外部 CDN；请勿重复重试同一操作，改用 language="javascript" 完成纯计算，或刷新页面后再试。'));
      }, PYODIDE_BOOT_TIMEOUT);
    });
    pyodidePromise = Promise.race([loading, timeout]).then(function (py) {
      clearTimeout(timer); return py;
    }).catch(function (e) {
      clearTimeout(timer);
      pyodidePromise = null;                 // \u5141\u8BB8\u4E0B\u6B21\u91CD\u8BD5\uFF0C\u4E0D\u4F1A\u6C38\u4E45\u5361\u6B7B
      if (!retry && pyodideLoadCount < 2) {
        progress(token, '首次加载失败，正在自动重试（切换缓存键与镜像）…');
        return ensurePyodide(token, true);
      }
      bootLogs.forEach(function (l) { progress(token, l); });
      progress(token, 'Python 运行时加载失败（多镜像 + 边缘缓存均已尝试）。正在尝试用 JavaScript 等价执行纯计算任务；复杂 Python 请刷新页面后重试。');
      throw e;
    });
    return pyodidePromise;
  }

  function syncFsToPyodide(py) {
    fs.forEach(function (content, path) {
      var local = path.charAt(0) === '/' ? path : '/' + path;
      try {
        var dir = local.slice(0, local.lastIndexOf('/'));
        if (dir) py.FS.mkdirTree(dir);
        py.FS.writeFile(local, content);
      } catch (e) {}
    });
  }

  function walkDir(py, dir, out) {
    try {
      var names = py.FS.readdir(dir);
      for (var i = 0; i < names.length; i++) {
        var name = names[i];
        if (name === '.' || name === '..') continue;
        var full = dir + '/' + name;
        var stat;
        try { stat = py.FS.stat(full); } catch (e) { continue; }
        if ((stat.mode & 61440) === 16384) walkDir(py, full, out);
        else if ((stat.mode & 61440) === 32768) out.push(full);
      }
    } catch (e) {}
    return out;
  }

  function readUtf8(py, path) {
    try { return new TextDecoder('utf-8').decode(py.FS.readFile(path)); } catch (e) { return null; }
  }

  // [py-fallback] 运行时不可用时，把「纯文件/字符串检查」类 Python 白名单等价转成 JS。
  // 任何一行不认识就返回 null —— 不降级、不伪造结果，原样把错误交给上层。
  function pySplitArgs(s) {
    var out = [], cur = '', q = null, i, c;
    for (i = 0; i < s.length; i++) {
      c = s.charAt(i);
      if (q) { cur += c; if (c === q && s.charAt(i - 1) !== '\\\\') q = null; }
      else if (c === "'" || c === '"') { q = c; cur += c; }
      else if (c === ',') { out.push(cur.trim()); cur = ''; }
      else cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }
  function pyExpr(e) {
    var x = String(e).trim();
    x = x.replace(/open\\(([^,)]+)(?:,\\s*encoding\\s*=\\s*['"][^'"]*['"])?\\)\\.read\\(\\)/g, 'fs.readFileSync($1)');
    x = x.replace(/\\bos\\.path\\.getsize\\(([^)]+)\\)/g, 'fs.statSync($1).size');
    x = x.replace(/\\blen\\(([^()]+?)\\)/g, '$1.length');
    // 允许链式无参方法，例如 s.rstrip().endswith('</html>')
    x = x.replace(/([\\w$]+(?:\\.\\w+\\(\\))*)\\.rstrip\\(\\)/g, '$1.trimEnd()');
    x = x.replace(/([\\w$]+(?:\\.\\w+\\(\\))*)\\.strip\\(\\)/g, '$1.trim()');
    x = x.replace(/([\\w$]+(?:\\.\\w+\\(\\))*)\\.startswith\\((['"])(.*?)\\2\\)/g, '$1.startsWith($2$3$2)');
    x = x.replace(/([\\w$]+(?:\\.\\w+\\(\\))*)\\.endswith\\((['"])(.*?)\\2\\)/g, '$1.endsWith($2$3$2)');
    x = x.replace(/([\\w$]+(?:\\.\\w+\\(\\))*)\\.count\\((['"])(.*?)\\2\\)/g, '($1.split($2$3$2).length - 1)');
    if (/\\b(open|len|import|print|True|False|None)\\b/.test(x)) return null;
    if (/\\.startswith|\\.endswith|\\.rstrip|\\.count|\\.strip\\(/.test(x)) return null;
    if (/\\b(json|re|os|math|sys|pd|np|micropip|openpyxl|Path|subprocess|asyncio)\\b/.test(x)) return null;
    // 去掉已知合法方法/字面量后，仍出现 .xxx( 调用 => 未知 Python API，拒绝降级
    var probe = x.replace(/'[^']*'|"[^"]*"/g, '""')
                 .replace(/fs\\.readFileSync|fs\\.statSync/g, '')
                 .replace(/\\.(readFileSync|statSync|size|length|split|startsWith|endsWith|trimEnd|trim)\\b/g, '');
    if (/\\.\\w+\\(/.test(probe)) return null;
    return x;
  }
  function pyToJs(code) {
    var lines = String(code || '').split('\\n');
    // Python 打印 True/False，JS 打印 true/false；包一层保持输出一致
    var out = ['var __pybool = function (x) { return typeof x === "boolean" ? (x ? "True" : "False") : x; };'];
    var i, line, m, pr, parts, jsArgs, j, a;
    for (i = 0; i < lines.length; i++) {
      line = lines[i].trim();
      if (!line || line.charAt(0) === '#') continue;
      if (/^import\\s/.test(line)) {
        if (!/^import\\s+(os|re|sys|json|math|string)(\\s*,\\s*(os|re|sys|json|math|string))*\\s*$/.test(line)) return null;
        continue;
      }
      m = line.match(/^([A-Za-z_]\\w*)\\s*=\\s*(.+)$/);
      if (m) {
        a = pyExpr(m[2]);
        if (a === null) return null;
        out.push('var ' + m[1] + ' = ' + a + ';');
        continue;
      }
      pr = line.match(/^print\\((.*)\\)$/);
      if (pr) {
        parts = pySplitArgs(pr[1]); jsArgs = [];
        for (j = 0; j < parts.length; j++) {
          a = pyExpr(parts[j]);
          if (a === null) return null;
          jsArgs.push(a);
        }
        out.push('console.log(' + jsArgs.map(function (x) { return '__pybool(' + x + ')'; }).join(', ') + ');');
        continue;
      }
      return null;
    }
    return out.length ? out.join('\\n') : null;
  }
  function pyFallback(d, err) {
    var msg = String(err && err.message || err);
    if (!/Pyodide|loadPyodide|加载失败|运行时|timeout|Failed to fetch|dynamically imported|upstream/i.test(msg))
      return Promise.reject(err);
    var js = pyToJs(d.code);
    if (!js) return Promise.reject(err);
    return runJs({ code: js, token: d.token }).then(function (r) {
      r.logs.unshift('[自动降级] Python 运行时不可用，已用 JS Worker 等价执行（仅限纯文件/字符串检查）。');
      r.error = null;
      return r;
    });
  }

  function runPython(d) {
    // v48: 分阶段上报，宿主据此区分「运行时加载 / 依赖安装 / 用户代码」超时
    if (!pyodide) post({ type: 'pi-phase', token: d.token, phase: 'boot' });
    return ensurePyodide(d.token).then(function (py) {
      var logs = [];
      syncFsToPyodide(py);
      var error = null;
      py.setStdout({ batched: function (s) { if (s) logs.push(s); } });
      py.setStderr({ batched: function (s) { if (s) logs.push(s); } });
      return Promise.resolve()
        .then(function () {
          post({ type: 'pi-phase', token: d.token, phase: 'packages' });
          return py.loadPackagesFromImports(d.code, {
            messageCallback: function (msg) { progress(d.token, String(msg)); },
            errorCallback: function () {}
          });
        })
        .then(function () {
          post({ type: 'pi-phase', token: d.token, phase: 'execute' });
          return py.runPythonAsync(d.code);
        })
        .then(function (result) { if (result !== undefined && result !== null) logs.push(String(result)); })
        .catch(function (e) {
          var msg = String(e && e.message || e);
          if (/ModuleNotFoundError|No module named|ImportError/i.test(msg))
            msg += '\\n[\u63D0\u793A] \u8BE5\u5305\u4E0D\u5728 Pyodide \u53D1\u884C\u7248\u5185\u3002\u5B98\u65B9 loadPackagesFromImports \u53EA\u52A0\u8F7D\u53D1\u884C\u7248\u5185\u7F6E\u5305\uFF0C'
                 + '\u4E0D\u4F1A\u81EA\u52A8\u4ECE PyPI \u5B89\u88C5\uFF1B\u7EAF Python \u5305\u8BF7\u5728\u4EE3\u7801\u91CC\u663E\u5F0F\u6267\u884C\uFF1A'
                 + '\\nimport micropip\\nawait micropip.install("\u5305\u540D")\\n'
                 + '\u542B C \u6269\u5C55\u7684\u5305\u9700\u8981 Pyodide \u5B98\u65B9 wasm32 wheel\u3002';
          error = msg;
        })
        .then(function () {
          var files = [];
          var all = walkDir(py, '/workspace', []);
          for (var i = 0; i < all.length; i++) {
            var p = all[i];
            var prev = fs.get(p);
            var content = readUtf8(py, p);
            if (content !== null && content !== prev) files.push({ path: p, content: content });
          }
          return { logs: logs, error: error, files: files };
        });
    }).catch(function (e) { return pyFallback(d, e); });
  }
})();
<\/script></body></html>`;
var ASSET_CSP = [
  "default-src 'none'",
  // 'wasm-unsafe-eval'：live shell 用 Pyodide（浏览器内 WASM）执行 Python，需要放开
  // WebAssembly 编译/实例化。它只是 wasm-eval，不等于 'unsafe-eval'（不放行 eval/new Function）。
  "script-src 'self' 'wasm-unsafe-eval' 'sha256-way6OgrcFZ2uh4WzFZ0a3Sq6luPiOCVMhw/oTdXh+yw=' 'sha256-ufxZ7fpI6hol0RYv9HWRwhKXzCiVvQ6ruLMf63AukZs=' 'sha256-mlhcl8KvRMBubolx1UzRVvtrLvmdAfcDS8F4933afDE=' https://esm.sh",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://avatars.githubusercontent.com https://github.com",
  // OA-GAP-Q2: WebContainer 在主页面内 boot（main.tsx 懒工厂）所需的连接面，
  // 与 /container 页 CONTAINER_CSP 同一信任集（esm.sh/jsdelivr 供应链 +
  // webcontainer/stackblitz 运行时域名 + npm registry 供 WC 内安装）。
  // 不放行 'unsafe-eval'/'unsafe-inline'：WC 核心的 eval 面在它自己的
  // iframe/worker 上下文里，由其自身响应头管辖，不经本页 script-src。
  "connect-src 'self' https://esm.sh https://cdn.jsdelivr.net https://*.webcontainer.io https://*.stackblitz.io https://*.staticblitz.com https://registry.npmjs.org data: blob:",
  // worker-src blob:：工具面 python 在 Blob Worker 里跑 Pyodide。主线程 Pyodide 只能
  // 定时器超时，CPU 密集 Python 会阻塞事件循环——只有 Worker 能被 terminate 硬杀。
  // 仍然是浏览器内执行（非服务端沙箱），worker 只从同源 /proxy/pyodide 拉运行时。
  // OA-GAP-Q2: WC 运行时 worker 域（与 CONTAINER_CSP 同集）。
  "worker-src blob: https://*.webcontainer.io https://*.stackblitz.io",
  "font-src 'self' data:",
  // frame-src bare https://stackblitz.com：WebContainer.boot() 在本页挂的
  // headless iframe 是 bare stackblitz.com（非 *.stackblitz.io 子域），缺它
  // boot 永远 pending（OA-CSPFIX 1876 真机根因，/container 页已修同款）。
  "frame-src 'self' https://stackblitz.com https://*.webcontainer.io https://*.stackblitz.io",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'"
].join("; ");
function jsonReply(body, status, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extra }
  });
}
__name(jsonReply, "jsonReply");
__name2(jsonReply, "jsonReply");
__name22(jsonReply, "jsonReply");
function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}
__name(sameOrigin, "sameOrigin");
__name2(sameOrigin, "sameOrigin");
__name22(sameOrigin, "sameOrigin");
function forwardableHeaders(res) {
  const out = new Headers();
  for (const [k, v] of res.headers) {
    const lk = k.toLowerCase();
    if (lk === "set-cookie" || lk === "set-cookie2" || lk === "content-encoding" || lk === "content-length" || lk === "transfer-encoding") continue;
    if (lk === "content-type" || lk === "retry-after" || lk === "x-request-id" || lk.startsWith("x-ratelimit-") || lk.startsWith("x-ms-")) out.set(k, v);
  }
  return out;
}
__name(forwardableHeaders, "forwardableHeaders");
__name2(forwardableHeaders, "forwardableHeaders");
__name22(forwardableHeaders, "forwardableHeaders");
var MAX_PROXY_BODY = 2e6;
// v29: /api/proxy 首字节超时。模型请求也走这里，只限制「发出请求 → 收到响应头」
// 的阶段；拿到响应头后立即清除计时器，流式输出不受影响（避免长回答被腰斩）。
// 0 / 非法值回落到默认值；下限 1s 防止误配成 1ms 直接全站 504。
var PROXY_TTFB_TIMEOUT_DEFAULT = 30000;
function proxyTtfbTimeoutMs(env) {
  var raw = Number(env && env.PROXY_TTFB_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return PROXY_TTFB_TIMEOUT_DEFAULT;
  return Math.min(Math.max(Math.floor(raw), 1000), 120000);
}
__name(proxyTtfbTimeoutMs, "proxyTtfbTimeoutMs");
__name2(proxyTtfbTimeoutMs, "proxyTtfbTimeoutMs");
__name22(proxyTtfbTimeoutMs, "proxyTtfbTimeoutMs");
async function handleProxy(request, env, logger) {
  const __t0 = Date.now();
  const __sp = logger.child("proxy");
  if (!sameOrigin(request)) return jsonReply({ error: { message: "cross-origin denied" } }, 403);
  const raw = await request.text();
  if (raw.length > MAX_PROXY_BODY) return jsonReply({ error: { message: "request too large" } }, 413);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return jsonReply({ error: { message: "invalid JSON" } }, 400);
  }
  if (!payload || typeof payload.url !== "string") return jsonReply({ error: { message: "missing url" } }, 400);
  let target;
  try {
    target = assertSafeUrl(payload.url);
  } catch (e) {
    logger.warn("proxy", "upstream rejected", { reason: String(e?.message || e) }, { spanId: __sp.spanId, parentSpanId: __sp.parentSpanId, status: 400, durMs: Date.now() - __t0, force: true });
    return jsonReply({ error: { message: `upstream rejected: ${e?.message || e}` } }, 400);
  }
  const limiter = env.MODEL_LIMITER;
  if (limiter) {
    let limit = { success: true };
    try {
      limit = await limiter.limit({ key: request.headers.get("cf-connecting-ip") || "anon" });
    } catch {
    }
    if (!limit.success) {
      logger.warn("proxy", "rate limited", { key: "cf-connecting-ip" }, { spanId: __sp.spanId, parentSpanId: __sp.parentSpanId, status: 429, durMs: Date.now() - __t0, force: true });
      return jsonReply({ error: { message: "rate limited, retry later" } }, 429, { "retry-after": "1" });
    }
  }
  const method = payload.body == null ? "GET" : "POST";
  const headers = new Headers();
  for (const [k, v] of Object.entries(payload.headers || {})) headers.set(k, String(v));
  if (method === "POST" && !headers.has("content-type")) headers.set("content-type", "application/json");
  let timedOut = false;
  try {
    // 客户端断连（用户点“停止”/关页）时 request.signal 会 abort；把它桥接到上游，
    // 避免浏览器已放弃、Worker 还在等一个没人要的响应。
    const ctl = new AbortController();
    const reqSignal = request.signal;
    const onClientAbort = () => {
      try { ctl.abort(reqSignal && reqSignal.reason); } catch { ctl.abort(); }
    };
    if (reqSignal) {
      if (reqSignal.aborted) onClientAbort();
      else if (reqSignal.addEventListener) reqSignal.addEventListener("abort", onClientAbort, { once: true });
    }
    const ttfbMs = proxyTtfbTimeoutMs(env);
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, ttfbMs);
    let upstream;
    try {
      upstream = await fetch(target.toString(), {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(payload.body) : void 0,
        signal: ctl.signal
      });
    } finally {
      // 只覆盖 TTFB：响应头一到就停表，后续 body 流式传输不设墙钟上限。
      clearTimeout(timer);
      if (reqSignal && reqSignal.removeEventListener) reqSignal.removeEventListener("abort", onClientAbort);
    }
    logger.info("proxy", "upstream response", { upstream: safeUrl(target.toString()), status: upstream.status }, { spanId: __sp.spanId, parentSpanId: __sp.parentSpanId, status: upstream.status, durMs: Date.now() - __t0 });
    return new Response(upstream.body, { status: upstream.status, headers: forwardableHeaders(upstream) });
  } catch (e) {
    const clientAborted = !!(request.signal && request.signal.aborted);
    const ttfbMs = proxyTtfbTimeoutMs(env);
    const status = clientAborted ? 499 : timedOut ? 504 : 502;
    const message = clientAborted
      ? "client closed request"
      : timedOut
        ? `upstream timeout after ${ttfbMs}ms`
        : `upstream fetch failed: ${e?.message || e}`;
    const attrs = { reason: String(e?.message || e), timeout_ms: ttfbMs };
    if (clientAborted || timedOut) {
      logger.warn("proxy", timedOut ? "upstream ttfb timeout" : "client aborted", attrs, { spanId: __sp.spanId, parentSpanId: __sp.parentSpanId, status, durMs: Date.now() - __t0, force: true });
    } else {
      logger.error("proxy", "upstream fetch failed", attrs, { spanId: __sp.spanId, parentSpanId: __sp.parentSpanId, status, durMs: Date.now() - __t0, force: true });
    }
    return jsonReply({ error: { message } }, status);
  }
}
__name(handleProxy, "handleProxy");
__name2(handleProxy, "handleProxy");
__name22(handleProxy, "handleProxy");
// v4: GitHub 免 API 限额只读回退。
// 未认证 GitHub REST API 仅 60 次/小时/IP，Cloudflare Worker 出口 IP 共享，
// 极易触发 403/429 secondary rate limit；且 API 强制要求 User-Agent。
// 以下通道不消耗 API 配额、不需要 Token，返回结构与 GitHub API 对齐，
// 前端 Kg() / Jg() 无需改动即可直接消费。
function __piB64(bytes) {
  var s = "", CH = 0x8000;
  for (var i = 0; i < bytes.length; i += CH)
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(s);
}
function __piEncRel(rel) {
  return rel.split("/").map(function (x) { return encodeURIComponent(x); }).join("/");
}
async function __piGithubFallback(target) {
  var segs;
  try {
    segs = target.pathname.split("/").filter(Boolean).map(function (s) {
      try { return decodeURIComponent(s); } catch (e) { return s; }
    });
  } catch (e) { return null; }
  var owner = segs[1], repo = segs[2];
  if (!owner || !repo || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  var UA = { "User-Agent": "one-agent-skills/1.0 (+https://agent.stickland.top)" };

  // 1) contents/<path>?ref=<ref> -> raw.githubusercontent.com -> cdn.jsdelivr.net/gh
  if (segs[3] === "contents" && segs.length >= 5) {
    var rel = segs.slice(4).join("/");
    var ref = target.searchParams.get("ref") || "main";
    var enc = __piEncRel(rel);
    var urls = [
      "https://raw.githubusercontent.com/" + owner + "/" + repo + "/" + encodeURIComponent(ref) + "/" + enc,
      "https://cdn.jsdelivr.net/gh/" + owner + "/" + repo + "@" + encodeURIComponent(ref) + "/" + enc
    ];
    for (var k = 0; k < urls.length; k++) {
      try {
        var r = await fetch(urls[k], { method: "GET", headers: UA });
        if (!r.ok) continue;
        var buf = new Uint8Array(await r.arrayBuffer());
        if (!buf.length) continue;
        return jsonReply({
          name: rel.split("/").pop(), path: rel, type: "file",
          encoding: "base64", content: __piB64(buf), size: buf.length,
          download_url: urls[k], __piFallback: "raw"
        }, 200);
      } catch (e) {}
    }
    return null;
  }

  // 2) git/trees/<ref>?recursive=1 -> data.jsdelivr.com 目录枚举
  if (segs[3] === "git" && segs[4] === "trees") {
    var ref2 = segs[5] || "main";
    try {
      var r2 = await fetch("https://data.jsdelivr.com/v1/packages/gh/" + owner + "/" + repo + "@" + encodeURIComponent(ref2), { method: "GET", headers: UA });
      if (!r2.ok) return null;
      var d = await r2.json();
      var tree = [];
      var walk = function (files, pre) {
        for (var q = 0; q < (files || []).length; q++) {
          var f = files[q];
          var p = (pre ? pre + "/" : "") + f.name;
          if (f.type === "directory") walk(f.files, p);
          else tree.push({ type: "blob", path: p });
        }
      };
      walk(d.files, "");
      if (!tree.length) return null;
      return jsonReply({ tree: tree, truncated: false, __piFallback: "jsdelivr-data" }, 200);
    } catch (e) { return null; }
  }

  // 3) repos/<owner>/<repo> 元数据：探测默认分支（不消耗 API 配额）
  if (segs.length === 3) {
    for (var m = 0; m < 2; m++) {
      var br = m ? "master" : "main";
      try {
        var r3 = await fetch("https://cdn.jsdelivr.net/gh/" + owner + "/" + repo + "@" + br + "/SKILL.md", { method: "HEAD", headers: UA });
        if (r3.ok) return jsonReply({ default_branch: br, __piFallback: "jsdelivr-head" }, 200);
      } catch (e) {}
    }
    return jsonReply({ default_branch: "main", __piFallback: "default-assumed" }, 200);
  }
  return null;
}
async function handleGithub(request, logger) {
  const __t0 = Date.now();
  const __gsp = logger.child("github");
  if (!sameOrigin(request)) return jsonReply({ error: { message: "cross-origin denied" } }, 403);
  const raw = await request.text();
  if (raw.length > MAX_PROXY_BODY) return jsonReply({ error: { message: "request too large" } }, 413);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return jsonReply({ error: { message: "invalid JSON" } }, 400);
  }
  if (!payload || typeof payload.url !== "string") return jsonReply({ error: { message: "missing url" } }, 400);
  let target;
  try {
    target = assertGithubUrl(payload.url);
  } catch (e) {
    logger.warn("github", "github url rejected", { reason: String(e?.message || e) }, { spanId: __gsp.spanId, parentSpanId: __gsp.parentSpanId, status: 400, durMs: Date.now() - __t0, force: true });
    return jsonReply({ error: { message: `github url rejected: ${e?.message || e}` } }, 400);
  }
  // GitHub REST API 强制要求 User-Agent；旧版只设 Accept，导致所有公开仓库拉取
  // 都返回 403 "Request forbidden by administrative rules ... User-Agent header"。
  const headers = new Headers({
    Accept: "application/vnd.github+json",
    "User-Agent": "one-agent-skills/1.0 (+https://agent.stickland.top)",
    "X-GitHub-Api-Version": "2022-11-28"
  });
  const token = typeof payload.token === "string" ? payload.token.trim() : "";
  if (token) headers.set("Authorization", `Bearer ${token}`);

  const url = target.toString();
  let upstream = null, netErr = null;
  try {
    upstream = await fetch(url, { method: "GET", headers });
  } catch (e) {
    netErr = e;
  }
  const needFallback = !upstream || upstream.status === 403 || upstream.status === 429 || upstream.status >= 500;
  if (needFallback) {
    const fb = await __piGithubFallback(target);
    if (fb) {
      try {
        const meta = await fb.clone().json();
        logger.info("github", "github fallback used", { fallback: meta.__piFallback || "unknown", upstream_status: upstream ? upstream.status : null }, { spanId: __gsp.spanId, parentSpanId: __gsp.parentSpanId, durMs: Date.now() - __t0, force: true });
      } catch (_) { }
      return fb;
    }
  }
  if (!upstream) {
    return jsonReply({ error: { message: `GitHub 读取失败（网络异常）：${netErr?.message || "unknown"}；免限额回退通道也不可用，请稍后重试` } }, 502);
  }
  if (upstream.status === 403 || upstream.status === 429) {
    logger.warn("github", "github api rate limited", { upstream_status: upstream.status }, { spanId: __gsp.spanId, parentSpanId: __gsp.parentSpanId, status: upstream.status, durMs: Date.now() - __t0, force: true });
    return jsonReply({ error: { message: `GitHub API 限额或权限不足（HTTP ${upstream.status}）。公开仓库请在上方的 GitHub Token 处填入任意有效 Token 提升限额，或稍后重试；私有仓库必须填 Token。` } }, upstream.status);
  }
  logger.info("github", "github api response", { upstream_status: upstream.status, repo: safeUrl(url).replace("https://api.github.com", "") }, { spanId: __gsp.spanId, parentSpanId: __gsp.parentSpanId, status: upstream.status, durMs: Date.now() - __t0 });
  return new Response(upstream.body, { status: upstream.status, headers: forwardableHeaders(upstream) });
}

__name(handleGithub, "handleGithub");
__name2(handleGithub, "handleGithub");
__name22(handleGithub, "handleGithub");
function sandboxReply() {
  return new Response(SANDBOX_HTML, {
    status: 200,
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Content-Security-Policy": SANDBOX_CSP,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer"
    }
  });
}
__name(sandboxReply, "sandboxReply");
__name2(sandboxReply, "sandboxReply");
__name22(sandboxReply, "sandboxReply");
var PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'"
].join("; ");
var PREVIEW_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>one agent preview</title>
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#fff}#pv{display:block;border:0;width:100%;height:100%;background:#fff}</style>
</head><body><script>
(function(){
  var SHIM='<script>(function(){try{var m={},s={getItem:function(k){return Object.prototype.hasOwnProperty.call(m,k)?m[k]:null},setItem:function(k,v){m[k]=String(v)},removeItem:function(k){delete m[k]},clear:function(){m={}},key:function(i){return Object.keys(m)[i]||null},get length(){return Object.keys(m).length}};Object.defineProperty(window,"localStorage",{configurable:true,get:function(){return s}}),Object.defineProperty(window,"sessionStorage",{configurable:true,get:function(){return s}})}catch(e){}})();<\\/script>';
  function mount(html,useShim){
    var old=document.getElementById('pv');
    if(old)old.parentNode.removeChild(old);
    var f=document.createElement('iframe');
    f.id='pv';f.title='preview';
    f.setAttribute('sandbox','allow-scripts');
    f.srcdoc=(useShim===false?'':SHIM)+html;
    document.body.appendChild(f);
  }
  window.addEventListener('message',function(e){
    if(e.source!==parent)return;
    var d=e.data;
    if(d&&d.__piPreviewSet)mount(String(d.html||''),d.shim!==false);
  });
  try{parent.postMessage({__piPreviewReady:true},'*')}catch(e){}
})();
<\/script></body></html>
`;
function previewReply() {
  return new Response(PREVIEW_HTML, {
    status: 200,
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Content-Security-Policy": PREVIEW_CSP,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer"
    }
  });
}
__name(previewReply, "previewReply");
__name2(previewReply, "previewReply");
__name22(previewReply, "previewReply");
var CONTAINER_INLINE_COI = true;
var CONTAINER_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https://esm.sh https://cdn.jsdelivr.net",
  "connect-src 'self' https://esm.sh https://cdn.jsdelivr.net https://*.webcontainer.io https://*.stackblitz.io https://*.staticblitz.com https://registry.npmjs.org data: blob:",
  "worker-src blob: https://*.webcontainer.io https://*.stackblitz.io",
  // frame-src 必须同时放行 bare `https://stackblitz.com`：WebContainer.boot() 在本页内联
  // 挂一个 stackblitz.com 的 iframe（不是 *.stackblitz.io 子域）。1876 真机复测里删掉它
  // 会让 boot 永远停在 boot() 上（70s 挂死）；无 CSP 同页 12s 完成，故这是 V3 根因。
  // 还必须放行 `https://*.webcontainer-api.io`：server-ready 预览地址现为
  // `*.local-corp.webcontainer-api.io`，不在 `*.webcontainer.io` pattern 内，
  // 缺它时预览 iframe 被 CSP 拦成 blocked 页（DV-1 复验实测，responseStatus=0 无网络行）。
  "frame-src https://stackblitz.com https://*.webcontainer.io https://*.webcontainer-api.io https://*.stackblitz.io",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'"
].join("; ");
var CONTAINER_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>one agent \xB7 WebContainer</title>
<script>try{var t=localStorage.getItem('oa-theme');if(t!=='dark'&&t!=='light'){t=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';}document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t;}catch(e){}</script>
<style>
  :root{color-scheme:light;--oa-bg:#f4f4f4;--oa-surface:#ffffff;--oa-surface-2:#ececec;--oa-surface-3:#dedede;--oa-border:#d9d9d9;--oa-border-strong:#b8b8b8;--oa-text:#1a1a1a;--oa-text-secondary:#3d3d3d;--oa-text-muted:#5c5c5c;--oa-accent:#4f6f6a;--oa-accent-bg:#e7eded;--oa-accent-border:#b5c1be;--oa-on-accent:#ffffff;--oa-success:#476b4f;--oa-success-bg:#e9edea;--oa-success-border:#b7c2ba;--oa-warning:#73613a;--oa-warning-bg:#f1efe8;--oa-warning-border:#c9bda0;--oa-error:#7c4a4a;--oa-error-bg:#f2ebeb;--oa-error-border:#cdb0b0;--oa-highlight:#dedac9;--oa-code-bg:#ececec;--oa-code-text:#262626}
  :root[data-theme="dark"]{color-scheme:dark;--oa-bg:#111111;--oa-surface:#1a1a1a;--oa-surface-2:#242424;--oa-surface-3:#2f2f2f;--oa-border:#333333;--oa-border-strong:#4d4d4d;--oa-text:#e8e8e8;--oa-text-secondary:#c6c6c6;--oa-text-muted:#ababab;--oa-accent:#93b3ad;--oa-accent-bg:#232d2b;--oa-accent-border:#465550;--oa-on-accent:#111111;--oa-success:#9db8a1;--oa-success-bg:#202b22;--oa-success-border:#435446;--oa-warning:#b3a37f;--oa-warning-bg:#26241f;--oa-warning-border:#686047;--oa-error:#c69a9a;--oa-error-bg:#282222;--oa-error-border:#6e5555;--oa-highlight:#5f5943;--oa-code-bg:#242424;--oa-code-text:#d9d9d9}
  html,body{margin:0;padding:0;height:100%;background:var(--oa-bg);color:var(--oa-text);
    font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  #app{display:flex;flex-direction:column;height:100%;box-sizing:border-box;padding:14px}
  h1{font-size:14px;margin:0 0 8px;font-weight:600;letter-spacing:.02em}
  #bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
  .badge{padding:2px 8px;border-radius:999px;border:1px solid var(--oa-border);color:var(--oa-text-muted)}
  .badge.ok{color:var(--oa-success);border-color:var(--oa-success-border)}
  .badge.bad{color:var(--oa-error);border-color:var(--oa-error-border)}
  button{background:var(--oa-surface-2);color:var(--oa-text);border:1px solid var(--oa-border);border-radius:6px;
    padding:5px 10px;cursor:pointer;font:inherit}
  button:hover{background:var(--oa-surface-3)}
  #log{flex:1;overflow:auto;white-space:pre-wrap;word-break:break-word;
    background:var(--oa-code-bg);border:1px solid var(--oa-border);border-radius:6px;padding:10px;margin:0;color:var(--oa-code-text)}
  #hint{color:var(--oa-text-muted);margin:8px 0 0;font-size:12px}
  .hidden{display:none !important}
  #stage{display:none;flex:1;min-height:0;flex-direction:column;gap:8px}
  #stage.on{display:flex}
  #stagebar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  #stagebar .grow{flex:1}
  #pvurl{color:var(--oa-text-muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:52vw}
  #pvwrap{flex:1;min-height:0;position:relative;border:1px solid var(--oa-border);border-radius:8px;overflow:hidden;background:var(--oa-bg)}
  #loading{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;color:var(--oa-text-muted);text-align:center;padding:20px}
  #loading .ring{width:26px;height:26px;border:3px solid var(--oa-border-strong);border-top-color:var(--oa-success);border-radius:50%;animation:wcspin .9s linear infinite}
  @keyframes wcspin{to{transform:rotate(360deg)}}
  #pv{position:absolute;inset:0;width:100%;height:100%;border:0;background:var(--oa-surface);display:none}
</style>
</head>
<body>
<div id="app">
  <h1>WebContainer \u8FD0\u884C\u65F6</h1>
  <div id="bar">
    <span class="badge" id="b-iso">\u9694\u79BB\uFF1A\u68C0\u6D4B\u4E2D</span>
    <span class="badge" id="b-sab">SAB\uFF1A\u68C0\u6D4B\u4E2D</span>
    <span class="badge" id="b-boot">\u8FD0\u884C\u65F6\uFF1A\u672A\u542F\u52A8</span>
    <button id="btn-boot">\u542F\u52A8\u8FD0\u884C\u65F6</button>
    <button id="btn-popup">\u5728\u72EC\u7ACB\u7A97\u53E3\u6253\u5F00</button>
  </div>
  <div id="stage">
    <div id="stagebar">
      <span class="badge" id="b-deploy">\u90E8\u7F72\u4E2D</span>
      <span id="pvurl">\u6B63\u5728\u6302\u8F7D\u9879\u76EE\u3001\u5B89\u88C5\u4F9D\u8D56\u5E76\u542F\u52A8\u5F00\u53D1\u670D\u52A1\u5668\u2026</span>
      <span class="grow"></span>
      <button id="btn-new">\u65B0\u7A97\u53E3\u6253\u5F00</button>
      <button id="btn-logs">\u67E5\u770B\u65E5\u5FD7</button>
    </div>
    <div id="pvwrap">
      <div id="loading"><div class="ring"></div><div>\u6B63\u5728\u90E8\u7F72\u2026</div></div>
      <iframe id="pv" title="\u90E8\u7F72\u9884\u89C8" sandbox="allow-scripts allow-same-origin allow-forms allow-popups"></iframe>
    </div>
  </div>
  <pre id="log"></pre>
  <p id="hint">\u590D\u6742 Node / npm \u9879\u76EE\u5728\u6B64\u8FD0\u884C\u3002\u5916\u90E8\u6570\u636E\u5148\u7ECF\u540C\u6E90 /api/proxy \u7528 fetch \u53D6\u56DE\uFF0C\u518D mount \u6210\u6587\u4EF6\u4EA4\u7ED9 node \u5904\u7406\uFF08\u66FF\u4EE3 curl\uFF09\u3002</p>
</div>
<script>
(function () {
  'use strict';
  var WC_CDN = 'https://esm.sh/@webcontainer/api@1.6.4';
  var COEP_MODE = 'require-corp';
  var wc = null, booted = false, bootPromise = null;
  function byId(id) { return document.getElementById(id); }
  function showStage(mode, url, port) {
    ['bar', 'log', 'hint'].forEach(function (id) { var e = byId(id); if (e) e.classList.add('hidden'); });
    var s = byId('stage'); if (s) s.classList.add('on');
    var b = byId('b-deploy'), l = byId('loading'), f = byId('pv'), u = byId('pvurl');
    if (mode === 'ready') {
      b.className = 'badge ok'; b.textContent = '\u90E8\u7F72\u6210\u529F';
      u.textContent = url + (port ? ' \u00B7 port ' + port : '');
      if (l) l.style.display = 'none';
      if (f) { f.style.display = 'block'; f.src = url; }
    } else if (mode === 'error') {
      b.className = 'badge bad'; b.textContent = '\u90E8\u7F72\u5931\u8D25';
      u.textContent = String(url || '');
      if (f) { f.style.display = 'none'; f.removeAttribute('src'); }
      if (l) { l.style.display = 'flex'; l.innerHTML = '<div style="color:var(--oa-error)">\u90E8\u7F72\u5931\u8D25</div><div>' + String(url || '') + '</div>'; }
    } else {
      b.className = 'badge'; b.textContent = '\u90E8\u7F72\u4E2D';
      u.textContent = '\u6B63\u5728\u6302\u8F7D\u9879\u76EE\u3001\u5B89\u88C5\u4F9D\u8D56\u5E76\u542F\u52A8\u5F00\u53D1\u670D\u52A1\u5668\u2026';
      if (l) { l.style.display = 'flex'; l.innerHTML = '<div class="ring"></div><div>\u6B63\u5728\u90E8\u7F72\u2026</div>'; }
      if (f) { f.style.display = 'none'; f.removeAttribute('src'); }
    }
  }
  function showLogs() {
    var s = byId('stage'); if (s) s.classList.remove('on');
    ['bar', 'log', 'hint'].forEach(function (id) { var e = byId(id); if (e) e.classList.remove('hidden'); });
  }
  var logEl = document.getElementById('log');
  function log(s) {
    try { logEl.textContent += s + '\\n'; logEl.scrollTop = logEl.scrollHeight; } catch (e) {}
  }
  function out(m) {
    try { if (parent !== window) parent.postMessage(m, '*'); } catch (e) {}
    try { if (opener) opener.postMessage(m, '*'); } catch (e) {}
  }
  function badge(id, ok, text) {
    var el = document.getElementById(id);
    el.className = 'badge ' + (ok ? 'ok' : 'bad');
    el.textContent = text;
  }
  function caps() {
    return {
      isolated: !!self.crossOriginIsolated,
      sab: typeof SharedArrayBuffer !== 'undefined',
      sw: !!navigator.serviceWorker,
      secure: !!window.isSecureContext,
      booted: booted,
      coep: COEP_MODE,
      cdn: WC_CDN
    };
  }
  function allowed(e) {
    return e.source === parent || e.source === window || (opener && e.source === opener);
  }
  function status(extra) {
    var m = { type: 'pi-container-status' };
    var c = caps();
    for (var k in c) if (Object.prototype.hasOwnProperty.call(c, k)) m[k] = c[k];
    if (extra) for (var j in extra) if (Object.prototype.hasOwnProperty.call(extra, j)) m[j] = extra[j];
    out(m);
    return m;
  }

  function renderCaps() {
    var c = caps();
    badge('b-iso', c.isolated, c.isolated ? '\u9694\u79BB\uFF1A\u5DF2\u542F\u7528' : '\u9694\u79BB\uFF1A\u672A\u542F\u7528');
    badge('b-sab', c.sab, c.sab ? 'SAB\uFF1A\u53EF\u7528' : 'SAB\uFF1A\u4E0D\u53EF\u7528');
    badge('b-boot', c.booted, c.booted ? '\u8FD0\u884C\u65F6\uFF1A\u5C31\u7EEA' : '\u8FD0\u884C\u65F6\uFF1A\u672A\u542F\u52A8');
    if (!c.isolated) {
      log('[\u80FD\u529B\u68C0\u6D4B] \u672C\u9875\u9762\u672A\u8DE8\u6E90\u9694\u79BB\uFF08crossOriginIsolated=false\uFF09\u3002');
      log('WebContainer \u4F9D\u8D56 SharedArrayBuffer\uFF0C\u8981\u6C42\u54CD\u5E94\u5934\uFF1A');
      log('  Cross-Origin-Opener-Policy: same-origin');
      log('  Cross-Origin-Embedder-Policy: require-corp');
      log('\u5D4C\u5165 iframe \u65F6\uFF0C\u7236\u9875\u9762\u4E5F\u9700\u76F8\u540C\u7684 COOP/COEP\uFF0C\u5E76\u7ED9 iframe \u52A0 allow="cross-origin-isolated"\u3002');
      log('\u4E3B\u5E94\u7528\u9ED8\u8BA4\u4E0D\u5168\u5C40\u5F00\u542F COEP\uFF08\u4F1A\u963B\u65AD\u8DE8\u6E90\u56FE\u7247\uFF09\uFF0C\u56E0\u6B64\u8BF7\u70B9\u300C\u5728\u72EC\u7ACB\u7A97\u53E3\u6253\u5F00\u300D\u3002');
      out({ __piContainerNeedPopup: true });
    } else {
      log('[\u80FD\u529B\u68C0\u6D4B] \u8DE8\u6E90\u9694\u79BB\u5DF2\u542F\u7528\uFF0C\u53EF\u4EE5\u542F\u52A8 WebContainer\u3002');
    }
    return status();
  }

  // \u53EA boot \u4E00\u6B21\uFF08\u5B98\u65B9\u7EA6\u675F\uFF1Asingle instance\uFF0C\u91CD\u590D boot \u4F1A\u62A5 "Proxy has been released"\uFF09
  function ensureBoot() {
    if (booted) return Promise.resolve(wc);
    if (bootPromise) return bootPromise;
    if (!self.crossOriginIsolated) {
      return Promise.reject(new Error('\u672A\u8DE8\u6E90\u9694\u79BB\uFF1A\u8BF7\u5728\u72EC\u7ACB\u7A97\u53E3\u6253\u5F00 /container\uFF0C\u6216\u7ED9\u4E3B\u9875\u9762\u914D\u7F6E COOP/COEP \u540E\u5185\u5D4C\u3002'));
    }
    bootPromise = (function () {
      // \u53EF\u6CE8\u5165\u5DE5\u5382\uFF1A\u4FBF\u4E8E\u81EA\u6258\u7BA1\u6253\u5305\u3001\u79BB\u7EBF\u6D4B\u8BD5\uFF1B\u672A\u6CE8\u5165\u65F6\u6309\u5B98\u65B9\u65B9\u5F0F\u4ECE CDN \u52A8\u6001 import
      var factory = window.__piWebContainerFactory;
      var loaded = factory
        ? Promise.resolve(factory())
        : import(WC_CDN).then(function (mod) {
            return mod.WebContainer || (mod.default && mod.default.WebContainer);
          });
      log(factory ? '[boot] \u4F7F\u7528\u6CE8\u5165\u7684 WebContainer \u5DE5\u5382\uFF08\u81EA\u6258\u7BA1/\u6D4B\u8BD5\uFF09'
                  : '[boot] \u6B63\u5728\u4ECE ' + WC_CDN + ' \u52A0\u8F7D @webcontainer/api \u2026');
      return loaded.then(function (WebContainer) {
        if (!WebContainer || typeof WebContainer.boot !== 'function')
          throw new Error('@webcontainer/api \u672A\u5BFC\u51FA WebContainer.boot');
        log('[boot] \u6B63\u5728 WebContainer.boot({coep:"' + COEP_MODE + '"}) \u2026');
        return WebContainer.boot({ coep: COEP_MODE });
      }).then(function (instance) {
        wc = instance; booted = true;
        wc.on('error', function (e) { log('[error] ' + (e && e.message || e)); });
        badge('b-boot', true, '\u8FD0\u884C\u65F6\uFF1A\u5C31\u7EEA');
        log('[boot] \u5C31\u7EEA\u3002workdir=' + (wc.workdir || '(auto)'));
        status();
        return wc;
      });
    })().catch(function (e) {
      bootPromise = null;
      var msg = String(e && e.message || e);
      log('[boot] \u5931\u8D25\uFF1A' + msg);
      if (/api key|license|unauthor|403|domain/i.test(msg))
        log('[\u63D0\u793A] \u5546\u4E1A\u7528\u9014\u9700 configureAPIKey\uFF1B\u5F00\u6E90\u9879\u76EE\u514D\u8D39\u3002\u8BE6\u89C1 https://webcontainers.io/enterprise');
      status({ error: msg });
      throw e;
    });
    return bootPromise;
  }

  // \u6241\u5E73 { '/workspace/a.js': '...' } -> FileSystemTree
  function toTree(flat) {
    var root = {};
    Object.keys(flat || {}).forEach(function (p) {
      var parts = String(p).replace(/^\\/+/, '').split('/').filter(Boolean);
      if (!parts.length) return;
      var cur = root;
      for (var i = 0; i < parts.length - 1; i++) {
        var d = parts[i];
        if (!cur[d] || !cur[d].directory) cur[d] = { directory: {} };
        cur = cur[d].directory;
      }
      cur[parts[parts.length - 1]] = { file: { contents: String(flat[p]) } };
    });
    return root;
  }

  // curl \u66FF\u4EE3\uFF1A\u8D70\u540C\u6E90 /api/proxy\uFF08\u5DF2\u5185\u7F6E SSRF \u767D\u540D\u5355\uFF09\uFF0C\u518D\u4F5C\u4E3A\u6587\u4EF6\u6302\u8FDB\u5BB9\u5668
  function fetchInto(flat, spec, token) {
    var url = spec.url, path = spec.path || ('/workspace/' + String(url).split('/').pop().split('?')[0]);
    var viaProxy = spec.viaProxy !== false;
    var init;
    if (viaProxy) {
      init = { method: 'POST', headers: { 'content-type': 'application/json' },
               body: JSON.stringify({ url: url, headers: spec.headers || {} }) };
    } else {
      init = { method: spec.method || 'GET', headers: spec.headers || {}, mode: 'cors' };
    }
    var target = viaProxy ? '/api/proxy' : url;
    out({ type: 'pi-container-progress', token: token, message: 'fetch ' + url + ' \u2192 ' + path });
    return fetch(target, init).then(function (r) {
      if (!r.ok) throw new Error('fetch ' + url + ' -> HTTP ' + r.status);
      return r.text();
    }).then(function (text) { flat[path] = text; return path; });
  }

  function readBack(instance) {
    var outFiles = [];
    return instance.fs.readdir('/workspace', { withFileTypes: true }).then(function (ents) {
      var jobs = ents.filter(function (e) { return !e.isDirectory(); }).map(function (e) {
        var p = '/workspace/' + e.name;
        return instance.fs.readFile(p, 'utf8').then(function (c) {
          outFiles.push({ path: p, content: c });
        }).catch(function () {});
      });
      return Promise.all(jobs);
    }).then(function () { return outFiles; }).catch(function () { return outFiles; });
  }

  function run(d) {
    var started = Date.now();
    var token = d.token;
    var logs = [];
    function progress(msg) { out({ type: 'pi-container-progress', token: token, message: msg }); log('[run] ' + msg); }
    var flat = {};
    Object.keys(d.files || {}).forEach(function (k) { flat[k] = d.files[k]; });
    var fetches = (d.fetches || []).map(function (s) { return fetchInto(flat, s, token); });
    return ensureBoot()
      .then(function () { return Promise.all(fetches); })
      .then(function () { progress('mount ' + Object.keys(flat).length + ' \u4E2A\u6587\u4EF6'); return wc.mount(toTree(flat)); })
      .then(function () {
        var cmd = d.command || 'node';
        var args = d.args || ['/workspace/main.js'];
        progress('spawn ' + cmd + ' ' + args.join(' '));
        return wc.spawn(cmd, args, { cwd: d.cwd || '/workspace' });
      })
      .then(function (proc) {
        var reader = proc.output.getReader();
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) return;
            if (r.value) { logs.push(r.value); log(String(r.value).replace(/\\s+$/, '')); }
            return pump();
          });
        }
        var collecting = pump();
        var timeoutMs = Math.min(Math.max(Number(d.timeoutMs) || 120000, 1000), 300000);
        var timer = setTimeout(function () { try { proc.kill(); } catch (e) {} }, timeoutMs);
        return Promise.all([proc.exit, collecting]).then(function (a) {
          clearTimeout(timer);
          return a[0];
        });
      })
      .then(function (code) { return readBack(wc).then(function (files) {
        var res = { type: 'pi-container-result', token: token, logs: logs, files: files,
                    exitCode: code, error: code === 0 ? null : '\u8FDB\u7A0B\u9000\u51FA\u7801 ' + code,
                    durationMs: Date.now() - started };
        out(res); log('[run] \u7ED3\u675F\uFF0Cexit=' + code + '\uFF0C' + res.durationMs + 'ms');
        return res;
      }); })
      .catch(function (e) {
        var msg = String(e && e.message || e);
        var res = { type: 'pi-container-result', token: token, logs: logs, files: [],
                    error: msg, durationMs: Date.now() - started };
        out(res); log('[run] \u5931\u8D25\uFF1A' + msg);
        return res;
      });
  }


  var servers = Object.create(null);
  function serve(d) {
    var token = d.token, started = Date.now(), logs = [];
    function progress(msg) {
      out({ type: 'pi-container-progress', token: token, message: msg });
      log('[serve] ' + msg);
    }
    var flat = {};
    Object.keys(d.files || {}).forEach(function (k) { flat[k] = d.files[k]; });
    return ensureBoot()
      .then(function () {
        progress('mount ' + Object.keys(flat).length + ' files');
        return wc.mount(toTree(flat));
      })
      .then(function () {
        var cmd = d.command || 'npm';
        var args = d.args || ['run', 'dev'];
        progress('spawn ' + cmd + ' ' + args.join(' '));
        return wc.spawn(cmd, args, { cwd: d.cwd || '/workspace' });
      })
      .then(function (proc) {
        servers[token] = proc;
        var reader = proc.output.getReader();
        (function pump() {
          return reader.read().then(function (r) {
            if (r.done) return;
            if (r.value) logs.push(String(r.value));
            return pump();
          });
        })();
        return new Promise(function (resolve) {
          var timer = setTimeout(function () {
            var res = { type: 'pi-container-server', token: token,
                        error: 'server-ready timeout', logs: logs, durationMs: Date.now() - started };
            showStage('error', 'server-ready timeout');
            out(res); resolve(res);
          }, Math.min(Number(d.readyTimeoutMs) || 180000, 300000));
          wc.on('server-ready', function (port, url) {
            clearTimeout(timer);
            var res = { type: 'pi-container-server', token: token, url: url, port: port,
                        logs: logs, durationMs: Date.now() - started };
            showStage('ready', url, port);
            out(res); log('[serve] server-ready ' + url);
            resolve(res);
          });
          proc.exit.then(function (code) {
            out({ type: 'pi-container-exit', token: token, exitCode: code, logs: logs });
          });
        });
      })
      .catch(function (e) {
        var msg = String(e && e.message || e);
        var res = { type: 'pi-container-server', token: token, error: msg, logs: logs };
        showStage('error', msg);
        out(res); return res;
      });
  }

  window.addEventListener('message', function (e) {
    if (!allowed(e)) return;
    var d = e.data;
    if (!d || typeof d !== 'object' || !d.__piContainer) return;
    if (d.__piContainer === 'probe') { status(); return; }
    if (d.__piContainer === 'boot') { ensureBoot().catch(function () {}); return; }
    if (d.__piContainer === 'run') { run(d); return; }
    if (d.__piContainer === 'serve') { showStage('loading'); serve(d); return; }
    if (d.__piContainer === 'stop') {
      var sp = servers[d.token]; if (sp) { try { sp.kill(); } catch (err) {} }
      delete servers[d.token]; showLogs(); status(); return;
    }
    if (d.__piContainer === 'teardown') {
      try { if (wc) wc.teardown(); } catch (err) {}
      wc = null; booted = false; bootPromise = null;
      badge('b-boot', false, '\u8FD0\u884C\u65F6\uFF1A\u672A\u542F\u52A8'); log('[teardown] \u5DF2\u91CA\u653E\u5B9E\u4F8B'); status();
    }
  });

  document.getElementById('btn-boot').addEventListener('click', function () {
    ensureBoot().catch(function () {});
  });
  document.getElementById('btn-popup').addEventListener('click', function () {
    window.open('/container?standalone=1', '_blank');
  });

  renderCaps();
  // \u8BA9\u7236\u9875\u9762\u77E5\u9053\u58F3\u5DF2\u5C31\u7EEA\uFF08iframe \u6A21\u5F0F\uFF09
  out({ __piContainerReady: true });
  // \u9876\u5C42\u9875\u9762\u81EA\u6D4B\u901A\u9053
  window.__piContainerProbe = status;
  window.__piContainerRun = run;
  window.__piContainerServe = serve;
  window.__piContainerCaps = caps;
})();
<\/script>
</body>
</html>
`;
function containerReply() {
  return new Response(CONTAINER_HTML, {
    status: 200,
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Content-Security-Policy": CONTAINER_CSP,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      // boot 的 stackblitz.com/headless iframe 必须带 Referer：no-referrer 会让该请求
      // 无 Referer 且永不返回（实测 pending >60s），导致 boot 永远挂起。
      // 跨源只发 scheme+host（浏览器默认口径），不泄露路径。
      "Referrer-Policy": "strict-origin-when-cross-origin"
    }
  });
}
__name(containerReply, "containerReply");
__name2(containerReply, "containerReply");
__name22(containerReply, "containerReply");
// ── /lab：完整项目运行台（WebContainer 挂载多文件工程 + npm install + dev server + server-ready 实时预览） ──
// 纯新增能力：不改动 /sandbox、/preview、/container 及任何既有路由。
var LAB_CSP = CONTAINER_CSP; // 复用容器页的 CSP：connect/worker/frame 已放行 esm.sh 与 *.webcontainer.io
var LAB_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>one agent · 完整项目运行台 (WebContainer)</title>
<script>try{var t=localStorage.getItem('oa-theme');if(t!=='dark'&&t!=='light'){t=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';}document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t;}catch(e){}</script>
<style>
  :root{color-scheme:light;--oa-bg:#f4f4f4;--oa-surface:#ffffff;--oa-surface-2:#ececec;--oa-surface-3:#dedede;--oa-border:#d9d9d9;--oa-border-strong:#b8b8b8;--oa-text:#1a1a1a;--oa-text-secondary:#3d3d3d;--oa-text-muted:#5c5c5c;--oa-accent:#4f6f6a;--oa-accent-bg:#e7eded;--oa-accent-border:#b5c1be;--oa-on-accent:#ffffff;--oa-success:#476b4f;--oa-success-bg:#e9edea;--oa-success-border:#b7c2ba;--oa-warning:#73613a;--oa-warning-bg:#f1efe8;--oa-warning-border:#c9bda0;--oa-error:#7c4a4a;--oa-error-bg:#f2ebeb;--oa-error-border:#cdb0b0;--oa-highlight:#dedac9;--oa-code-bg:#ececec;--oa-code-text:#262626}
  :root[data-theme="dark"]{color-scheme:dark;--oa-bg:#111111;--oa-surface:#1a1a1a;--oa-surface-2:#242424;--oa-surface-3:#2f2f2f;--oa-border:#333333;--oa-border-strong:#4d4d4d;--oa-text:#e8e8e8;--oa-text-secondary:#c6c6c6;--oa-text-muted:#ababab;--oa-accent:#93b3ad;--oa-accent-bg:#232d2b;--oa-accent-border:#465550;--oa-on-accent:#111111;--oa-success:#9db8a1;--oa-success-bg:#202b22;--oa-success-border:#435446;--oa-warning:#b3a37f;--oa-warning-bg:#26241f;--oa-warning-border:#686047;--oa-error:#c69a9a;--oa-error-bg:#282222;--oa-error-border:#6e5555;--oa-highlight:#5f5943;--oa-code-bg:#242424;--oa-code-text:#d9d9d9}
  html,body{margin:0;padding:0;height:100%;background:var(--oa-bg);color:var(--oa-text);
    font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  #app{display:flex;flex-direction:column;height:100%;box-sizing:border-box}
  header{display:flex;flex-direction:column;gap:8px;padding:12px 14px 10px;border-bottom:1px solid var(--oa-border);background:var(--oa-surface)}
  .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  h1{font-size:14px;margin:0;font-weight:600;letter-spacing:.02em;color:var(--oa-text)}
  h1 small{font-weight:400;color:var(--oa-text-muted);font-size:12px;margin-left:8px}
  .badge{padding:2px 8px;border-radius:999px;border:1px solid var(--oa-border);color:var(--oa-text-muted);font-size:12px;white-space:nowrap}
  .badge.ok{color:var(--oa-success);border-color:var(--oa-success-border)}
  .badge.warn{color:var(--oa-warning);border-color:var(--oa-warning-border)}
  .badge.bad{color:var(--oa-error);border-color:var(--oa-error-border)}
  button{background:var(--oa-surface-2);color:var(--oa-text);border:1px solid var(--oa-border);border-radius:6px;
    padding:6px 11px;cursor:pointer;font:inherit}
  button:hover{background:var(--oa-surface-3);border-color:var(--oa-border-strong)}
  button:disabled{opacity:.45;cursor:not-allowed}
  button.primary{background:var(--oa-accent);border-color:var(--oa-accent);color:var(--oa-on-accent)}
  button.primary:hover{background:var(--oa-accent);border-color:var(--oa-accent-border)}
  button.danger{background:var(--oa-error-bg);border-color:var(--oa-error-border);color:var(--oa-error)}
  select,input{background:var(--oa-surface);color:var(--oa-text);border:1px solid var(--oa-border);border-radius:6px;padding:6px 8px;font:inherit}
  label{color:var(--oa-text-muted)}
  main{display:grid;grid-template-columns:minmax(280px,38%) 1fr;gap:10px;padding:10px 14px 14px;flex:1;min-height:0}
  .col{display:flex;flex-direction:column;gap:8px;min-height:0}
  .panel{border:1px solid var(--oa-border);border-radius:8px;background:var(--oa-surface);display:flex;flex-direction:column;min-height:0;overflow:hidden}
  .panel > .hd{display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--oa-border);background:var(--oa-surface-2);color:var(--oa-text-muted);font-size:12px;flex:0 0 auto}
  .panel > .hd .spacer{flex:1}
  #filelist{display:flex;flex-wrap:wrap;gap:4px;padding:8px;border-bottom:1px solid var(--oa-border);max-height:96px;overflow:auto;flex:0 0 auto}
  .filetab{background:var(--oa-surface-2);border:1px solid var(--oa-border);border-radius:5px;padding:3px 8px;font-size:12px;color:var(--oa-text-secondary)}
  .filetab.active{background:var(--oa-accent-bg);border-color:var(--oa-accent-border);color:var(--oa-accent)}
  #editor{flex:1;min-height:0;resize:none;border:0;outline:0;background:var(--oa-code-bg);color:var(--oa-code-text);padding:10px;font:12px/1.6 ui-monospace,monospace;tab-size:2}
  #curfile{max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--oa-text-muted)}
  #previewWrap{flex:1;min-height:220px;position:relative}
  #preview{position:absolute;inset:0;width:100%;height:100%;border:0;background:var(--oa-surface)}
  #previewEmpty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--oa-text-muted);font-size:13px;text-align:center;padding:20px}
  #urlbar{display:flex;gap:6px;align-items:center;padding:6px 8px;border-top:1px solid var(--oa-border);background:var(--oa-surface-2);flex:0 0 auto}
  #previewUrl{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--oa-text-muted);font-size:12px}
  #console{flex:1;min-height:120px;overflow:auto;padding:10px;background:var(--oa-code-bg);color:var(--oa-code-text);white-space:pre-wrap;word-break:break-word;font-size:12px}
  #console .ok{color:var(--oa-success)}
  #console .err{color:var(--oa-error)}
  #console .warn{color:var(--oa-warning)}
  #hintbar{padding:0 14px 10px;color:var(--oa-text-muted);font-size:12px}
  @media (max-width:820px){main{grid-template-columns:1fr;grid-template-rows:1fr 1fr}}
</style>
</head>
<body>
<div id="app">
  <header>
    <div class="row">
      <h1>完整项目运行台 <small>WebContainer · 浏览器内真实 Node.js + 实时预览</small></h1>
      <span class="badge" id="b-iso">隔离：检测中</span>
      <span class="badge" id="b-sab">SAB：检测中</span>
      <span class="badge" id="b-boot">运行时：未启动</span>
      <span class="badge" id="b-server">服务：无</span>
    </div>
    <div class="row">
      <label for="template">模板</label>
      <select id="template">
        <option value="static">静态站点（零依赖，Node 内置 http）</option>
        <option value="vite">Vite 应用（npm install + dev）</option>
        <option value="react">React + Vite</option>
        <option value="node">Node CLI（仅控制台）</option>
      </select>
      <button id="btn-boot" class="primary">启动运行时</button>
      <button id="btn-run" class="primary">运行项目</button>
      <button id="btn-stop" class="danger" disabled>停止</button>
      <button id="btn-popup">新窗口打开</button>
      <span class="badge" id="b-state">待启动</span>
    </div>
  </header>

  <main>
    <div class="col">
      <div class="panel" style="flex:1;min-height:0">
        <div class="hd"><span>项目文件（可直接编辑）</span><span class="spacer"></span><span id="curfile"></span></div>
        <div id="filelist"></div>
        <textarea id="editor" spellcheck="false" placeholder="选择文件后在此编辑"></textarea>
      </div>
    </div>
    <div class="col">
      <div class="panel" style="flex:1.2;min-height:0">
        <div class="hd"><span>实时预览</span><span class="spacer"></span><span id="previewPort"></span></div>
        <div id="previewWrap">
          <div id="previewEmpty">启动项目后，开发服务器的页面会在这里实时显示</div>
        </div>
        <div id="urlbar"><span id="previewUrl">尚无预览地址</span></div>
      </div>
      <div class="panel" style="flex:1;min-height:0">
        <div class="hd"><span>控制台</span><span class="spacer"></span><button id="btn-clear" style="padding:2px 8px;font-size:12px">清空</button></div>
        <div id="console"></div>
      </div>
    </div>
  </main>
  <div id="hintbar">提示：首次运行会加载 WebContainer 运行时与依赖，可能需要数十秒；预览依赖 COOP/COEP 跨源隔离，嵌入使用时父页面需配置相同响应头。</div>
</div>

<script>
(function () {
  'use strict';
  var WC_CDN = 'https://esm.sh/@webcontainer/api@1.6.4';
  var COEP = 'require-corp';
  var wc = null, booted = false, bootPromise = null;
  var currentProc = null, serverUrl = '', serverPort = 0;
  var runToken = null, runStart = 0, runLogs = [];
  var state = { files: {}, currentFile: '', template: 'static' };

  var TEMPLATES = {
    static: {
      install: false, command: 'node', args: ['server.js'], previewPort: 3000,
      files: {
        '/workspace/server.js':
\`const http = require('http');
const fs = require('fs');
const path = require('path');
const root = process.cwd();
const types = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.svg':'image/svg+xml'};
http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const fp = path.join(root, p);
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404, {'content-type':'text/plain'}); res.end('404 ' + p); return; }
    res.writeHead(200, {'content-type': types[path.extname(fp)] || 'application/octet-stream', 'cache-control':'no-store'});
    res.end(data);
  });
}).listen(3000, '0.0.0.0', () => console.log('static server listening on http://localhost:3000'));
\`,
        '/workspace/index.html':
\`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Live Preview</title><link rel="stylesheet" href="/styles.css"></head>
<body><main><h1 id="title">Hello from WebContainer</h1>
<p>这是一个在浏览器里真实运行的 Node 项目，页面来自开发服务器的实时预览。</p>
<button id="btn">点我 +1</button><p id="count">count = 0</p></main>
<script src="/app.js"><\\/script></body></html>\`,
        '/workspace/styles.css':
\`:root{color-scheme:light;--demo-bg:#ececec;--demo-panel:#ffffff;--demo-text:#262626;--demo-btn:#4f6f6a;--demo-btn-text:#ffffff}@media (prefers-color-scheme:dark){:root{color-scheme:dark;--demo-bg:#242424;--demo-panel:#1a1a1a;--demo-text:#e8e8e8;--demo-btn:#93b3ad;--demo-btn-text:#111111}}body{margin:0;background:var(--demo-bg);color:var(--demo-text);font-family:system-ui,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center}
main{max-width:560px;padding:32px;text-align:center;background:var(--demo-panel);border-radius:16px}
h1{font-size:28px}button{padding:10px 20px;font-size:16px;border:0;border-radius:8px;background:var(--demo-btn);color:var(--demo-btn-text);cursor:pointer}
button:hover{filter:brightness(.92)}\`,
        '/workspace/app.js':
\`let n = 0;
document.getElementById('btn').addEventListener('click', () => {
  n += 1;
  document.getElementById('count').textContent = 'count = ' + n;
});
console.log('app.js loaded');\`
      }
    },
    vite: {
      install: true, command: 'npm', args: ['run', 'dev'], previewPort: 5173,
      files: {
        '/workspace/package.json':
\`{"name":"lab-vite-app","version":"1.0.0","private":true,"type":"module",
"scripts":{"dev":"vite --host 0.0.0.0 --port 5173","build":"vite build"},
"devDependencies":{"vite":"^5.4.0"}}\`,
        '/workspace/index.html':
\`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vite Lab</title></head>
<body><div id="app"></div><script type="module" src="/src/main.js"><\\/script></body></html>\`,
        '/workspace/src/main.js':
\`import './style.css';
document.querySelector('#app').innerHTML = '<h1>Vite on WebContainer</h1><p>真实 npm 工程 + 热更新预览</p>';
console.log('vite app ready');\`,
        '/workspace/src/style.css':
\`:root{color-scheme:light;--demo-bg:#f4f4f4;--demo-text:#1a1a1a;--demo-accent:#4f6f6a}@media (prefers-color-scheme:dark){:root{color-scheme:dark;--demo-bg:#111111;--demo-text:#e8e8e8;--demo-accent:#93b3ad}}body{margin:0;background:var(--demo-bg);color:var(--demo-text);font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh}
h1{color:var(--demo-accent)}\`
      }
    },
    react: {
      install: true, command: 'npm', args: ['run', 'dev'], previewPort: 5173,
      files: {
        '/workspace/package.json':
\`{"name":"lab-react-app","version":"1.0.0","private":true,"type":"module",
"scripts":{"dev":"vite --host 0.0.0.0 --port 5173"},
"dependencies":{"react":"^18.3.1","react-dom":"^18.3.1"},
"devDependencies":{"vite":"^5.4.0","@vitejs/plugin-react":"^4.3.1"}}\`,
        '/workspace/vite.config.js':
\`import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({ plugins: [react()] });\`,
        '/workspace/index.html':
\`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>React Lab</title></head>
<body><div id="root"></div><script type="module" src="/src/main.jsx"><\\/script></body></html>\`,
        '/workspace/src/main.jsx':
\`import React from 'react';
import { createRoot } from 'react-dom/client';
function App() {
  const [n, setN] = React.useState(0);
  return React.createElement('main', null,
    React.createElement('h1', null, 'React on WebContainer'),
    React.createElement('button', { onClick: () => setN(n + 1) }, 'click ' + n)
  );
}
createRoot(document.getElementById('root')).render(React.createElement(App));
console.log('react app ready');\`
      }
    },
    node: {
      install: false, command: 'node', args: ['main.js'], previewPort: 0,
      files: {
        '/workspace/main.js':
\`const os = require('os');
console.log('Node', process.version, 'on', os.platform());
const data = [3, 1, 4, 1, 5, 9, 2, 6];
const sorted = [...data].sort((a, b) => a - b);
console.log('input ', data.join(', '));
console.log('sorted', sorted.join(', '));
console.log('sum   ', data.reduce((a, b) => a + b, 0));\`
      }
    }
  };

  function $(id) { return document.getElementById(id); }
  function dec(v) { if (typeof v === 'string') return v; try { return new TextDecoder().decode(v); } catch (e) { return String(v); } }
  function log(s, cls) { var d = document.createElement('div'); if (cls) d.className = cls; d.textContent = String(s); $('console').appendChild(d); $('console').scrollTop = $('console').scrollHeight; }
  function out(m) { try { if (parent !== window) parent.postMessage(m, '*'); } catch (e) {} try { if (opener) opener.postMessage(m, '*'); } catch (e) {} }
  function caps() { return { isolated: !!self.crossOriginIsolated, sab: typeof SharedArrayBuffer !== 'undefined', sw: !!navigator.serviceWorker, secure: !!window.isSecureContext, booted: booted, serverUrl: serverUrl, serverPort: serverPort, cdn: WC_CDN }; }
  function setBadge(id, ok, text) { var e = $(id); e.className = 'badge ' + (ok ? 'ok' : 'bad'); e.textContent = text; }
  function allowed(e) { return e.source === parent || e.source === window || (opener && e.source === opener); }

  // ── 启动状态机（badge 只说真话） ──
  // idle（待启动）→ booting（启动中 + 已耗时）→ ready（就绪）｜failed（启动失败：可读原因）。
  // 铁律：「就绪」只能在 WebContainer.boot() 真正 resolve（booted=true）之后出现；
  //       boot 进行中必须是「启动中」，超时/报错必须是失败态。1876 登记的
  //       「boot 挂死仍显示就绪」就是这个恒亮 badge 的产物。
  //       运行期（runActive）b-state 由 run() 自己维护（运行中/已结束/…），本机不抢字，
  //       但 b-boot 仍始终跟随真实 boot 状态。
  var BOOT_TIMEOUT_MS = 60000;
  var BOOT_STATE_TEXT = { idle: '待启动', booting: '启动中', ready: '就绪', failed: '启动失败' };
  var bootState = 'idle', bootReason = '', bootAt = 0;
  var bootTimeoutTimer = null, bootTickTimer = null, runActive = false;

  function bootTimeoutMs() { var v = Number(window.__piLabBootTimeoutMs); return v > 0 ? v : BOOT_TIMEOUT_MS; }
  function bootElapsedSec() { return bootAt ? Math.max(0, Math.round((Date.now() - bootAt) / 1000)) : 0; }
  function shortReason(s) { s = String(s || '').replace(/\\s+/g, ' '); return s.length > 72 ? s.slice(0, 71) + '…' : s; }
  function clearBootTimers() {
    if (bootTimeoutTimer) { clearTimeout(bootTimeoutTimer); bootTimeoutTimer = null; }
    if (bootTickTimer) { clearInterval(bootTickTimer); bootTickTimer = null; }
  }
  function paintBootState() {
    var el = $('b-boot');
    if (el) {
      el.className = 'badge ' + (bootState === 'ready' ? 'ok' : bootState === 'failed' ? 'bad' : bootState === 'booting' ? 'warn' : '');
      el.className = el.className.replace(/\\s+$/, '');
      el.textContent = bootState === 'ready' ? '运行时：就绪'
        : bootState === 'booting' ? '运行时：启动中 '
        : bootState === 'failed' ? '运行时：启动失败'
        : '运行时：未启动';
    }
    var st = $('b-state'); if (!st) return;
    if (runActive) return;
    var text = BOOT_STATE_TEXT[bootState] || bootState;
    var cls = 'badge';
    if (bootState === 'booting') { text = '启动中 ' + bootElapsedSec() + 's'; cls = 'badge warn'; }
    else if (bootState === 'ready') { cls = 'badge ok'; }
    else if (bootState === 'failed') { cls = 'badge bad'; if (bootReason) text = '启动失败：' + shortReason(bootReason); }
    st.className = cls;
    st.textContent = text;
    st.title = bootState === 'failed' && bootReason ? '启动失败：' + bootReason : text;
  }
  function setBootState(s, reason) {
    bootState = s; bootReason = s === 'failed' ? String(reason || '') : '';
    clearBootTimers();
    if (s === 'booting') {
      bootAt = Date.now();
      bootTickTimer = setInterval(paintBootState, 1000);
    }
    paintBootState();
  }

  function status(extra) {
    var m = { type: 'pi-lab-status' };
    var c = caps();
    for (var k in c) if (Object.prototype.hasOwnProperty.call(c, k)) m[k] = c[k];
    if (extra) for (var j in extra) if (Object.prototype.hasOwnProperty.call(extra, j)) m[j] = extra[j];
    out(m);
    return m;
  }

  function renderCaps() {
    var c = caps();
    setBadge('b-iso', c.isolated, c.isolated ? '隔离：已启用' : '隔离：未启用');
    setBadge('b-sab', c.sab, c.sab ? 'SAB：可用' : 'SAB：不可用');
    // boot 徽标不再按 c.booted 静态取字，而是跟随真实启动状态机（idle/booting/ready/failed）。
    paintBootState();
    if (!c.isolated) {
      log('[能力检测] crossOriginIsolated=false，WebContainer 需要 COOP/COEP。', 'warn');
      log('  本页响应头已设置 Cross-Origin-Opener-Policy: same-origin 与 Cross-Origin-Embedder-Policy: require-corp。');
      log('  若处于 iframe 中，父页面也须设置相同响应头并加 allow="cross-origin-isolated"；否则请点「新窗口打开」。', 'warn');
    } else {
      log('[能力检测] 跨源隔离已启用，SAB=' + c.sab, 'ok');
    }
    return status();
  }

  function ensureBoot() {
    if (booted) return Promise.resolve(wc);
    if (bootPromise) return bootPromise;
    if (!self.crossOriginIsolated) {
      var isoErr = new Error('未跨源隔离：请点「新窗口打开」，或为父页面配置 COOP/COEP。');
      setBootState('failed', isoErr.message);
      log('[boot] 失败：' + isoErr.message, 'err');
      status({ error: isoErr.message });
      return Promise.reject(isoErr);
    }
    setBootState('booting');
    var bootSettled = false;
    // 超时看门狗：boot 挂死（1876 真机 /lab 停留 70s）时 badge 必须转失败态并带可读原因，
    // 不能永远停在「启动中」更不能撒谎「就绪」。超时后 bootPromise 释放，可重试。
    bootTimeoutTimer = setTimeout(function () {
      if (bootSettled) return;
      var secs = Math.round(bootTimeoutMs() / 1000);
      var why = '启动超时：' + secs + 's 内未完成 WebContainer.boot()，检查网络/控制台与 /lab 的 CSP frame-src（boot 需要 https://stackblitz.com iframe）';
      bootPromise = null;
      setBootState('failed', why);
      log('[boot] 超时：' + why, 'err');
      status({ error: why, bootState: bootState });
    }, bootTimeoutMs());
    bootPromise = (function () {
      var factory = window.__piWebContainerFactory;
      var loaded = factory
        ? Promise.resolve(factory())
        : import(WC_CDN).then(function (mod) { return mod.WebContainer || (mod.default && mod.default.WebContainer); });
      log(factory ? '[boot] 使用注入的 WebContainer 工厂' : '[boot] 加载 @webcontainer/api ...');
      return loaded.then(function (WebContainer) {
        if (!WebContainer || typeof WebContainer.boot !== 'function') throw new Error('@webcontainer/api 未导出 WebContainer.boot');
        log('[boot] WebContainer.boot({coep:"' + COEP + '"}) ...');
        return WebContainer.boot({ coep: COEP });
      }).then(function (instance) {
        wc = instance; booted = true; bootSettled = true; clearBootTimers();
        wc.on('error', function (e) { log('[error] ' + (e && e.message || e), 'err'); });
        wc.on('server-ready', function (port, url) {
          serverPort = port; serverUrl = url;
          var wrap = $('previewWrap');
          var empty = $('previewEmpty'); if (empty) empty.remove();
          var f = $('preview');
          if (!f) { f = document.createElement('iframe'); f.id = 'preview'; f.setAttribute('allow', 'cross-origin-isolated'); wrap.appendChild(f); }
          f.src = url;
          $('previewUrl').textContent = url;
          $('previewPort').textContent = 'port ' + port;
          setBadge('b-server', true, '服务 :' + port);
          out({ type: 'pi-lab-server', token: runToken, port: port, url: url });
          log('[server] ready on ' + port + ' -> ' + url, 'ok');
        });
        wc.on('port', function (port, type) { log('[port] ' + port + ' ' + (type || '')); });
        // 只有走到这里（WebContainer.boot() 真正 resolve）才允许出现「就绪」。
        setBootState('ready');
        log('[boot] 就绪。', 'ok');
        status();
        return wc;
      });
    })().catch(function (e) {
      bootSettled = true;
      clearBootTimers();
      bootPromise = null;
      var msg = String(e && e.message || e);
      setBootState('failed', msg);
      log('[boot] 失败：' + msg, 'err');
      status({ error: msg });
      throw e;
    });
    return bootPromise;
  }
  function toTree(flat) {
    var root = {};
    Object.keys(flat || {}).forEach(function (p) {
      var parts = String(p).replace(/^\\/+/, '').split('/').filter(Boolean);
      if (!parts.length) return;
      var cur = root;
      for (var i = 0; i < parts.length - 1; i++) { var d = parts[i]; if (!cur[d] || !cur[d].directory) cur[d] = { directory: {} }; cur = cur[d].directory; }
      cur[parts[parts.length - 1]] = { file: { contents: String(flat[p]) } };
    });
    return root;
  }

  function renderFileList() {
    var box = $('filelist'); box.innerHTML = '';
    Object.keys(state.files).forEach(function (p) {
      var b = document.createElement('button');
      b.className = 'filetab' + (p === state.currentFile ? ' active' : '');
      b.textContent = p.replace(/^\\/workspace\\//, '');
      b.title = p;
      b.onclick = function () { selectFile(p); };
      box.appendChild(b);
    });
  }
  function selectFile(p) {
    if (!Object.prototype.hasOwnProperty.call(state.files, p)) return;
    state.currentFile = p;
    $('editor').value = state.files[p];
    $('curfile').textContent = p;
    renderFileList();
  }
  function loadTemplate(name) {
    var t = TEMPLATES[name]; if (!t) return;
    state.template = name;
    state.files = {}; Object.keys(t.files).forEach(function (k) { state.files[k] = t.files[k]; });
    $('template').value = name;
    var first = Object.keys(state.files)[0] || '';
    selectFile(first);
    log('[模板] 已载入 "' + name + '"：' + Object.keys(state.files).length + ' 个文件');
  }

  function progress(msg) { out({ type: 'pi-lab-progress', token: runToken, message: msg }); log('[run] ' + msg); }
  function stopProc() { if (currentProc) { try { currentProc.kill(); } catch (e) {} currentProc = null; } }
  function resetPreview() {
    serverUrl = ''; serverPort = 0;
    var f = $('preview'); if (f) { try { f.removeAttribute('src'); } catch (e) {} }
    $('previewUrl').textContent = '尚无预览地址'; $('previewPort').textContent = '';
    setBadge('b-server', false, '服务：无');
  }

  function run(spec) {
    spec = spec || {};
    runToken = spec.token || ('pilab-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
    runStart = Date.now(); runLogs = [];
    $('console').innerHTML = '';
    runActive = true; // 运行期 b-state 归 run() 管（运行中/已结束/…），boot 状态机不抢字
    $('b-state').className = 'badge';
    $('b-state').textContent = '运行中'; $('btn-stop').disabled = false;
    resetPreview(); stopProc();

    var tmplName = spec.template || state.template;
    var t = TEMPLATES[tmplName] || {};
    var files = spec.files || (TEMPLATES[tmplName] && TEMPLATES[tmplName].files) || null;
    if (!files || !Object.keys(files).length) {
      var bad = { type: 'pi-lab-result', token: runToken, error: '没有可运行的文件', logs: [], durationMs: 0 };
      out(bad); log('[run] ' + bad.error, 'err'); $('b-state').textContent = '失败'; $('btn-stop').disabled = true;
      return Promise.resolve(bad);
    }
    var install = spec.install !== undefined ? spec.install : !!t.install;
    var command = spec.command || t.command || 'node';
    var args = spec.args || t.args || [];
    // WebContainer 进程视角下 /workspace 不是真实路径（真实 cwd=/home/<id>/workspace，
    // /workspace 只是 fs API 挂载视图）；spawn 时以 cwd + 相对路径定位挂载文件，
    // 故把入口类参数的 /workspace/ 前缀归一化为相对路径（DV-1 根因，见 fileio 门禁 §6）。
    args = args.map(function (a) {
      var s = String(a);
      if (s === '/workspace') return '.';
      if (s.indexOf('/workspace/') === 0) return s.slice('/workspace/'.length);
      return a;
    });
    var cwd = spec.cwd || '/workspace';

    return ensureBoot().then(function () {
      progress('mount ' + Object.keys(files).length + ' 个文件');
      state.files = {}; Object.keys(files).forEach(function (k) { state.files[k] = files[k]; });
      renderFileList(); selectFile(Object.keys(files)[0]);
      return wc.mount(toTree(files));
    }).then(function () {
      if (!install) { progress('跳过依赖安装'); return; }
      progress('npm install ...');
      return wc.spawn('npm', ['install'], { cwd: cwd }).then(function (p) {
        currentProc = p;
        var reader = p.output.getReader();
        function pump() { return reader.read().then(function (r) { if (r.done) return; if (r.value) { var s = dec(r.value); runLogs.push(s); log(s.replace(/\\s+$/, '')); } return pump(); }); }
        var col = pump();
        return Promise.all([p.exit, col]).then(function (a) {
          currentProc = null;
          if (a[0] !== 0) throw new Error('npm install 退出码 ' + a[0]);
          progress('依赖安装完成', 'ok');
        });
      });
    }).then(function () {
      progress('spawn ' + command + ' ' + args.join(' '));
      out({ type: 'pi-lab-running', token: runToken, command: command, args: args });
      return wc.spawn(command, args, { cwd: cwd });
    }).then(function (proc) {
      currentProc = proc;
      var reader = proc.output.getReader();
      function pump() { return reader.read().then(function (r) { if (r.done) return; if (r.value) { var s = dec(r.value); runLogs.push(s); log(s.replace(/\\s+$/, '')); } return pump(); }); }
      var col = pump();
      var timeoutMs = Math.min(Math.max(Number(spec.timeoutMs) || 300000, 1000), 600000);
      var timer = setTimeout(function () { progress('运行超时，终止进程'); stopProc(); }, timeoutMs);
      return Promise.all([proc.exit, col]).then(function (a) {
        clearTimeout(timer); currentProc = null;
        var ok = a[0] === 0;
        var res = { type: 'pi-lab-result', token: runToken, exitCode: a[0], logs: runLogs,
          error: ok ? null : ('进程退出码 ' + a[0]), durationMs: Date.now() - runStart,
          serverUrl: serverUrl, serverPort: serverPort };
        out(res); log('[run] 结束 exit=' + a[0] + ' · ' + res.durationMs + 'ms', ok ? 'ok' : 'err');
        $('b-state').textContent = ok ? '已结束' : '退出码 ' + a[0]; $('btn-stop').disabled = true;
        return res;
      });
    }).catch(function (e) {
      var msg = String(e && e.message || e);
      var res = { type: 'pi-lab-result', token: runToken, logs: runLogs, error: msg, durationMs: Date.now() - runStart };
      out(res); log('[run] 失败：' + msg, 'err'); $('b-state').textContent = '失败：' + shortReason(msg); $('b-state').title = '失败：' + msg; $('btn-stop').disabled = true;
      return res;
    });
  }

  function doStop() {
    stopProc();
    $('b-state').textContent = '已停止'; $('btn-stop').disabled = true;
    out({ type: 'pi-lab-stopped', token: runToken });
    log('[stop] 已终止当前进程');
  }

  window.addEventListener('message', function (e) {
    if (!allowed(e)) return;
    var d = e.data;
    if (!d || typeof d !== 'object' || !d.__piLab) return;
    if (d.__piLab === 'probe') { status(); return; }
    if (d.__piLab === 'boot') { ensureBoot().catch(function () {}); return; }
    if (d.__piLab === 'run') { run(d); return; }
    if (d.__piLab === 'stop') { doStop(); return; }
    if (d.__piLab === 'template') { loadTemplate(d.template); return; }
    if (d.__piLab === 'teardown') {
      stopProc();
      try { if (wc) wc.teardown(); } catch (err) {}
      wc = null; booted = false; bootPromise = null; resetPreview();
      runActive = false;
      setBootState('idle');
      log('[teardown] 已释放实例'); status();
    }
  });

  $('btn-boot').onclick = function () { ensureBoot().catch(function () {}); };
  $('btn-run').onclick = function () { run({ template: $('template').value, files: state.files }); };
  $('btn-stop').onclick = doStop;
  $('btn-popup').onclick = function () { window.open('/lab?standalone=1', '_blank'); };
  $('btn-clear').onclick = function () { $('console').innerHTML = ''; };
  $('editor').addEventListener('input', function () { if (state.currentFile) state.files[state.currentFile] = this.value; });
  $('template').onchange = function () { loadTemplate(this.value); };

  // 宿主 API（供页面内嵌或自动化调用）
  window.__piLabRun = run;
  window.__piLabStop = doStop;
  window.__piLabCaps = caps;
  window.__piLabProbe = status;
  window.__piLabSetTemplate = loadTemplate;
  // 供自动化（agent-browser）直接读真实状态：不可能通过与 badge 文字不一致来“作弊”。
  window.__piLabBootState = function () { return { state: bootState, reason: bootReason, booted: booted, elapsedSec: bootState === 'booting' ? bootElapsedSec() : 0, badgeState: ($('b-state') || {}).textContent || '' }; };

  var qs = new URLSearchParams(location.search);
  loadTemplate(qs.get('template') || 'static');
  renderCaps();
  out({ __piLabReady: true });
})();
</script>
</body>
</html>
`;
function labReply() {
  return new Response(LAB_HTML, {
    status: 200,
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Content-Security-Policy": LAB_CSP,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      // boot 的 stackblitz.com/headless iframe 必须带 Referer：no-referrer 会让该请求
      // 无 Referer 且永不返回（实测 pending >60s），导致 boot 永远挂起。
      // 跨源只发 scheme+host（浏览器默认口径），不泄露路径。
      "Referrer-Policy": "strict-origin-when-cross-origin"
    }
  });
}
__name(labReply, "labReply");
__name2(labReply, "labReply");
__name22(labReply, "labReply");
async function handleAsset(request, env, logger) {
  if (!env.ASSETS) return jsonReply({ error: { message: "static assets unavailable" } }, 503);
  const res = await env.ASSETS.fetch(request.url);
  if (res.status >= 400) logger.info("asset", "static asset miss", { path: new URL(request.url).pathname.slice(0, 120) }, { status: res.status, force: true });
  const headers = new Headers(res.headers);
  headers.set("Content-Security-Policy", ASSET_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  const pathname = new URL(request.url).pathname;
  if (/\.(js|css)$/i.test(pathname)) headers.set("SourceMap", pathname + ".map");
  if (CONTAINER_INLINE_COI && (pathname === "/" || pathname.endsWith(".html"))) {
    // v25: credentialless 同样满足 COI，且不会阻断 GitHub 头像等无 CORP 的跨源图片
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "credentialless");
    // OA-GAP-Q2: 本页即 WC boot 页（main.tsx 懒工厂在主页内 boot），与
    // containerReply/labReply 同理不能发 no-referrer——stackblitz.com/headless
    // iframe 无 Referer 时 boot 永远 pending（OA-CSPFIX 1876 第二根因，Q2
    // 对照实验在 wctestnoref/wctestcsp 两页复证）。仅 HTML 文档放宽，
    // JS/CSS 等资产仍 no-referrer；跨源只发 origin，不泄路径。
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  }
  // 收窄：只有**真实命中**的资产才 immutable；已删/不存在的资产 404 必须 no-store，
  // 否则浏览器与 CDN 会把 404 缓存一年（57A 入口切换时旧闭包 404 的实测缺陷）。
  const isHashed = res.ok && (pathname.startsWith("/assets/") || /^\/favicon\.[0-9a-z]+\.ico$/i.test(pathname));
  if (res.status >= 400) headers.set("Cache-Control", "no-store");
  else if (isHashed) headers.set("Cache-Control", "public, max-age=31536000, immutable");
  else if (pathname === "/" || pathname.endsWith(".html")) headers.set("Cache-Control", "public, max-age=30, stale-while-revalidate=86400");
  else headers.set("Cache-Control", "public, max-age=604800, stale-while-revalidate=86400");
  return new Response(res.body, { status: res.status, headers });
}
__name(handleAsset, "handleAsset");
__name2(handleAsset, "handleAsset");
__name22(handleAsset, "handleAsset");
// ── pi-log 接线：每请求一个 Logger，统一 access 事件 + 关键链路埋点 ──
function isStaticPath(p) {
  return p.startsWith("/assets/") || /\.(js|css|ico|png|svg|woff2?|ttf|txt|map|wasm|json)$/i.test(p);
}
function withTraceHeader(response, traceId) {
  try {
    response.headers.set("X-Trace-Id", traceId);
    return response;
  } catch (_) {
    const h = new Headers(response.headers);
    h.set("X-Trace-Id", traceId);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
  }
}
const baseFetch = async (request, env, ctx) => {
    const path = new URL(request.url).pathname;
    const isLogPath = path.startsWith("/api/logs/");
    const logger = new Logger(request, env, ctx, { isAsset: isStaticPath(path) });
    let response = null;
    let pendingErr = null;
    const routeKind = isLogPath ? "log"
      : path === "/api/proxy" ? "proxy"
      : path === "/api/github" ? "github"
      : path.startsWith("/proxy/pyodide/") || path.startsWith("/pyodide/") ? "pyodide"
      : path === "/sandbox" || path === "/sandbox.html" ? "sandbox"
      : path === "/preview" || path === "/preview.html" ? "preview"
      : path === "/container" || path === "/container.html" ? "container"
      : path === "/lab" || path === "/lab.html" ? "lab"
      : isStaticPath(path) ? "asset" : "access";
    try {
      const logRes = await handleLogsApi(request, env, ctx, logger);
      if (logRes) response = logRes;
      else if (path === "/api/proxy") response = await handleProxy(request, env, logger);
      else if (path === "/api/github") response = await handleGithub(request, logger);
      else if (path === "/sandbox" || path === "/sandbox.html") response = sandboxReply();
      else if (path === "/preview" || path === "/preview.html") response = previewReply();
      else if (path === "/container" || path === "/container.html") response = containerReply();
      else if (path === "/lab" || path === "/lab.html") response = labReply();
      else if (path.startsWith(PYODIDE_PROXY_PREFIX) || path.startsWith(PYODIDE_LEGACY_PREFIX)) response = await pyodideReply(request, logger);
      else if (path.startsWith("/api/")) response = jsonReply({ error: { message: "not found" } }, 404);
      else response = await handleAsset(request, env, logger);
    } catch (e) {
      pendingErr = { name: (e && e.name) || "Error", message: (e && e.message) || String(e) };
      logger.error("system", "unhandled exception", { route_kind: routeKind }, { force: true, err: pendingErr });
      response = jsonReply({ error: { message: "internal error", traceId: logger.traceId } }, 500);
    }
    response = withTraceHeader(response, logger.traceId);
    // 日志系统自身流量不产生 access 事件，避免自激放大；异常已在上方单独记录。
    if (isLogPath) await logger.flush();
    else await logger.finish(response, { attrs: { route_kind: routeKind }, err: pendingErr });
    return response;
  };
// P8 MCP gateway: `/api/mcp/*` goes to handleMcpProxy; every other request is
// delegated to the existing handler above, byte-for-byte unchanged.
var index_default = {
  fetch: withMcpProxy(baseFetch),
};
export {
  assertGithubUrl,
  assertSafeUrl,
  index_default as default
};

