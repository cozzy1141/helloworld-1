var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker/index.js
var __defProp2 = Object.defineProperty;
var __name2 = /* @__PURE__ */ __name((target, value) => __defProp2(target, "name", { value, configurable: true }), "__name");
var __defProp22 = Object.defineProperty;
var __name22 = /* @__PURE__ */ __name2((target, value) => __defProp22(target, "name", { value, configurable: true }), "__name");
var __defProp222 = Object.defineProperty;
var __name222 = /* @__PURE__ */ __name22((target, value) => __defProp222(target, "name", { value, configurable: true }), "__name");
var __defProp2222 = Object.defineProperty;
var __name2222 = /* @__PURE__ */ __name222((target, value) => __defProp2222(target, "name", { value, configurable: true }), "__name");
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
__name222(isPrivateIpv4, "isPrivateIpv4");
__name2222(isPrivateIpv4, "isPrivateIpv4");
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
__name222(assertSafeUrl, "assertSafeUrl");
__name2222(assertSafeUrl, "assertSafeUrl");
function validSeg(s) {
  return !!s && s.length <= 300 && !s.includes("..") && !/[\0-\x1f]/.test(s);
}
__name(validSeg, "validSeg");
__name2(validSeg, "validSeg");
__name22(validSeg, "validSeg");
__name222(validSeg, "validSeg");
__name2222(validSeg, "validSeg");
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
__name222(assertGithubUrl, "assertGithubUrl");
__name2222(assertGithubUrl, "assertGithubUrl");
var PYODIDE_PROXY_PREFIX = "/proxy/pyodide/";
var PYODIDE_LEGACY_PREFIX = "/pyodide/";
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
__name(pyodideMime, "pyodideMime");
__name2(pyodideMime, "pyodideMime");
function pyodideRelativePath(pathname) {
  const rel = pathname.startsWith(PYODIDE_PROXY_PREFIX) ? pathname.slice(PYODIDE_PROXY_PREFIX.length) : pathname.slice(PYODIDE_LEGACY_PREFIX.length);
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch (e) {
    return null;
  }
  if (!decoded || decoded.length > 300 || decoded.endsWith("/")) return null;
  const segs = decoded.split("/");
  if (!/^v[0-9][A-Za-z0-9._+-]*$/.test(segs[0])) return null;
  for (const s of segs) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._+~@-]*$/.test(s) || s.includes("..") || s.includes("\\")) return null;
  }
  return segs.join("/");
}
__name(pyodideRelativePath, "pyodideRelativePath");
__name2(pyodideRelativePath, "pyodideRelativePath");
async function pyodideReply(request) {
  if (request.method !== "GET" && request.method !== "HEAD")
    return jsonReply({ error: { message: "method not allowed" } }, 405, { Allow: "GET, HEAD" });
  const rel = pyodideRelativePath(new URL(request.url).pathname);
  if (!rel) return jsonReply({ error: { message: "invalid pyodide path" } }, 400);
  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheKey = new Request("https://pyodide-cache.internal/" + rel);
  const big = /\.(wasm|zip|whl|gz|tgz)$/i.test(rel);
  const timeoutMs = big ? 2e4 : 8e3;
  const diag = [];
  const attempt = /* @__PURE__ */ __name2(async (origin) => {
    try {
      const r = await fetch(origin + rel, {
        method: request.method,
        redirect: "manual",
        cf: { cacheTtl: 86400, cacheEverything: true },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!r.ok) {
        void r.body?.cancel?.();
        throw new Error("HTTP " + r.status);
      }
      return { r, origin };
    } catch (e) {
      diag.push(origin.replace("https://", "") + ":" + (e?.message || "fail"));
      throw e;
    }
  }, "attempt");
  let winner = null;
  const first = PYODIDE_UPSTREAM_ORIGINS.slice(0, 2).map(attempt);
  try {
    winner = await Promise.any(first);
  } catch (e) {
  }
  first.forEach((p) => p.then((res) => {
    if (res !== winner) void res.r.body?.cancel?.();
  }, () => {
  }));
  if (!winner) {
    for (const origin of PYODIDE_UPSTREAM_ORIGINS.slice(2)) {
      try {
        winner = await attempt(origin);
        break;
      } catch (e) {
      }
    }
  }
  if (!winner) {
    const cached = cache ? await cache.match(cacheKey) : null;
    if (cached) {
      const h = new Headers(cached.headers);
      h.set("X-Pyodide-Source", "edge-cache-fallback");
      h.set("X-Pyodide-Diagnostic", diag.join(" | ").slice(0, 300));
      return new Response(request.method === "HEAD" ? null : cached.body, { status: 200, headers: h });
    }
    return jsonReply({ error: { message: "pyodide upstream unavailable", diagnostic: diag } }, 502);
  }
  const upstream = winner.r;
  const out = new Headers();
  const inferred = pyodideMime(rel);
  const ct = upstream.headers.get("Content-Type");
  out.set("Content-Type", inferred !== "application/octet-stream" ? inferred : ct || inferred);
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
  if (request.method === "GET" && cache) {
    try {
      const ch = new Headers(out);
      ch.delete("Vary");
      ch.delete("X-Pyodide-Source");
      await cache.put(cacheKey, new Response(response.clone().body, { status: 200, headers: ch }));
    } catch (e) {
    }
  }
  return response;
}
__name(pyodideReply, "pyodideReply");
__name2(pyodideReply, "pyodideReply");
__name22(pyodideReply, "pyodideReply");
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
  // Pyodide v314.0.7\uFF1A\u8FD0\u884C\u65F6\u7ECF\u672C\u7AD9\u540C\u6E90\u53CD\u5411\u4EE3\u7406 /proxy/pyodide/** \u62C9\u53D6 cdn.jsdelivr.net\uFF0C
  // Worker \u5728 Cloudflare \u8FB9\u7F18\u7F13\u5B58\uFF1B\u6D4F\u89C8\u5668\u65E0\u9700\u76F4\u8FDE\u5916\u90E8 CDN\uFF0C\u9996\u6B21\u52A0\u8F7D\u901A\u5E38\u5728 3-15 \u79D2\u5185\u5B8C\u6210\u3002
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
    // v3 \u9884\u70ED\u901A\u9053\uFF1A\u7236\u9875\u9762\u5728\u7A7A\u95F2\u671F\u63D0\u524D\u89E6\u53D1\uFF0C\u628A Pyodide \u52A0\u8F7D\u79FB\u51FA\u6267\u884C\u9884\u7B97\u3002
    // \u4E0D\u5360\u7528 busy\uFF0CensurePyodide \u81EA\u5E26 pyodidePromise \u5355\u4F8B\uFF0C\u4E0E pi-execute \u5E76\u53D1\u4E5F\u53EA\u52A0\u8F7D\u4E00\u6B21\u3002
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
    progress(token, '\u6B63\u5728\u6309\u9700\u52A0\u8F7D Python \u8FD0\u884C\u65F6\uFF08\u540C\u6E90\u53CD\u5411\u4EE3\u7406 /proxy/pyodide \u2192 jsdelivr \u591A\u955C\u50CF\uFF0C\u901A\u5E38 3-15 \u79D2\uFF09\u2026');
    var bootLogs = [];
    var capture = function (s) { if (s) bootLogs.push(String(s)); };
    // \u6D4F\u89C8\u5668\u4F1A\u7F13\u5B58\u5931\u8D25\u7684\u52A8\u6001 import()\uFF1A\u91CD\u8BD5\u65F6\u52A0 bust \u53C2\u6570\uFF0C\u5426\u5219\u540C\u4E00 URL \u4F1A\u4E00\u76F4\u6CBF\u7528\u5931\u8D25\u7ED3\u679C
    // \u56FA\u5B9A bust \u53C2\u6570\uFF1A\u907F\u514D\u6D4F\u89C8\u5668\u6CBF\u7528\u65E7\u7248\u672C\u7F13\u5B58\u8FC7\u7684\u65E0 CORS \u5934 / \u5931\u8D25\u7ED3\u679C\uFF1B\u91CD\u8BD5\u65F6\u518D\u53E0\u52A0 pi_retry
    var modUrl = PYODIDE_INDEX + 'pyodide.mjs?pi_v=2' +
                 (pyodideLoadCount > 1 ? '&pi_retry=' + pyodideLoadCount : '');
    var loading = import(modUrl).then(function (mod) {
      return mod.loadPyodide({ indexURL: PYODIDE_INDEX, stdout: capture, stderr: capture });
    }).then(function (py) {
      pyodide = py;
      try { py.FS.mkdirTree('/workspace'); py.FS.chdir('/workspace'); } catch (e) {}
      progress(token, 'Python \u8FD0\u884C\u65F6\u5C31\u7EEA\uFF08v314.0.7\uFF0C\u7ECF /proxy/pyodide \u53CD\u5411\u4EE3\u7406\uFF09\u3002');
      return py;
    });
    var timer;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        reject(new Error('[Pyodide] \u52A0\u8F7D\u8D85\u65F6\uFF08' + (PYODIDE_BOOT_TIMEOUT / 1000) + 's\uFF09\u3002'
          + '\u8FD0\u884C\u65F6\u7531\u7AD9\u70B9\u540C\u6E90\u53CD\u5411\u4EE3\u7406 /proxy/pyodide \u62C9\u53D6 cdn.jsdelivr.net\uFF0C\u65E0\u9700\u76F4\u8FDE\u5916\u90E8 CDN\uFF1B\u8BF7\u52FF\u91CD\u590D\u91CD\u8BD5\u540C\u4E00\u64CD\u4F5C\uFF0C\u6539\u7528 language="javascript" \u5B8C\u6210\u7EAF\u8BA1\u7B97\uFF0C\u6216\u5237\u65B0\u9875\u9762\u540E\u518D\u8BD5\u3002'));
      }, PYODIDE_BOOT_TIMEOUT);
    });
    pyodidePromise = Promise.race([loading, timeout]).then(function (py) {
      clearTimeout(timer); return py;
    }).catch(function (e) {
      clearTimeout(timer);
      pyodidePromise = null;                 // \u5141\u8BB8\u4E0B\u6B21\u91CD\u8BD5\uFF0C\u4E0D\u4F1A\u6C38\u4E45\u5361\u6B7B
      if (!retry && pyodideLoadCount < 2) {
        progress(token, '\u9996\u6B21\u52A0\u8F7D\u5931\u8D25\uFF0C\u6B63\u5728\u81EA\u52A8\u91CD\u8BD5\uFF08\u5207\u6362\u7F13\u5B58\u952E\u4E0E\u955C\u50CF\uFF09\u2026');
        return ensurePyodide(token, true);
      }
      bootLogs.forEach(function (l) { progress(token, l); });
      progress(token, 'Python \u8FD0\u884C\u65F6\u52A0\u8F7D\u5931\u8D25\uFF08\u591A\u955C\u50CF + \u8FB9\u7F18\u7F13\u5B58\u5747\u5DF2\u5C1D\u8BD5\uFF09\u3002\u6B63\u5728\u5C1D\u8BD5\u7528 JavaScript \u7B49\u4EF7\u6267\u884C\u7EAF\u8BA1\u7B97\u4EFB\u52A1\uFF1B\u590D\u6742 Python \u8BF7\u5237\u65B0\u9875\u9762\u540E\u91CD\u8BD5\u3002');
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

  // [py-fallback] \u8FD0\u884C\u65F6\u4E0D\u53EF\u7528\u65F6\uFF0C\u628A\u300C\u7EAF\u6587\u4EF6/\u5B57\u7B26\u4E32\u68C0\u67E5\u300D\u7C7B Python \u767D\u540D\u5355\u7B49\u4EF7\u8F6C\u6210 JS\u3002
  // \u4EFB\u4F55\u4E00\u884C\u4E0D\u8BA4\u8BC6\u5C31\u8FD4\u56DE null \u2014\u2014 \u4E0D\u964D\u7EA7\u3001\u4E0D\u4F2A\u9020\u7ED3\u679C\uFF0C\u539F\u6837\u628A\u9519\u8BEF\u4EA4\u7ED9\u4E0A\u5C42\u3002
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
    // \u5141\u8BB8\u94FE\u5F0F\u65E0\u53C2\u65B9\u6CD5\uFF0C\u4F8B\u5982 s.rstrip().endswith('</html>')
    x = x.replace(/([\\w$]+(?:\\.\\w+\\(\\))*)\\.rstrip\\(\\)/g, '$1.trimEnd()');
    x = x.replace(/([\\w$]+(?:\\.\\w+\\(\\))*)\\.strip\\(\\)/g, '$1.trim()');
    x = x.replace(/([\\w$]+(?:\\.\\w+\\(\\))*)\\.startswith\\((['"])(.*?)\\2\\)/g, '$1.startsWith($2$3$2)');
    x = x.replace(/([\\w$]+(?:\\.\\w+\\(\\))*)\\.endswith\\((['"])(.*?)\\2\\)/g, '$1.endsWith($2$3$2)');
    x = x.replace(/([\\w$]+(?:\\.\\w+\\(\\))*)\\.count\\((['"])(.*?)\\2\\)/g, '($1.split($2$3$2).length - 1)');
    if (/\\b(open|len|import|print|True|False|None)\\b/.test(x)) return null;
    if (/\\.startswith|\\.endswith|\\.rstrip|\\.count|\\.strip\\(/.test(x)) return null;
    if (/\\b(json|re|os|math|sys|pd|np|micropip|openpyxl|Path|subprocess|asyncio)\\b/.test(x)) return null;
    // \u53BB\u6389\u5DF2\u77E5\u5408\u6CD5\u65B9\u6CD5/\u5B57\u9762\u91CF\u540E\uFF0C\u4ECD\u51FA\u73B0 .xxx( \u8C03\u7528 => \u672A\u77E5 Python API\uFF0C\u62D2\u7EDD\u964D\u7EA7
    var probe = x.replace(/'[^']*'|"[^"]*"/g, '""')
                 .replace(/fs\\.readFileSync|fs\\.statSync/g, '')
                 .replace(/\\.(readFileSync|statSync|size|length|split|startsWith|endsWith|trimEnd|trim)\\b/g, '');
    if (/\\.\\w+\\(/.test(probe)) return null;
    return x;
  }
  function pyToJs(code) {
    var lines = String(code || '').split('\\n');
    // Python \u6253\u5370 True/False\uFF0CJS \u6253\u5370 true/false\uFF1B\u5305\u4E00\u5C42\u4FDD\u6301\u8F93\u51FA\u4E00\u81F4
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
    if (!/Pyodide|loadPyodide|\u52A0\u8F7D\u5931\u8D25|\u8FD0\u884C\u65F6|timeout|Failed to fetch|dynamically imported|upstream/i.test(msg))
      return Promise.reject(err);
    var js = pyToJs(d.code);
    if (!js) return Promise.reject(err);
    return runJs({ code: js, token: d.token }).then(function (r) {
      r.logs.unshift('[\u81EA\u52A8\u964D\u7EA7] Python \u8FD0\u884C\u65F6\u4E0D\u53EF\u7528\uFF0C\u5DF2\u7528 JS Worker \u7B49\u4EF7\u6267\u884C\uFF08\u4EC5\u9650\u7EAF\u6587\u4EF6/\u5B57\u7B26\u4E32\u68C0\u67E5\uFF09\u3002');
      r.error = null;
      return r;
    });
  }

  function runPython(d) {
    return ensurePyodide(d.token).then(function (py) {
      var logs = [];
      syncFsToPyodide(py);
      var error = null;
      py.setStdout({ batched: function (s) { if (s) logs.push(s); } });
      py.setStderr({ batched: function (s) { if (s) logs.push(s); } });
      return Promise.resolve()
        .then(function () {
          return py.loadPackagesFromImports(d.code, {
            messageCallback: function (msg) { progress(d.token, String(msg)); },
            errorCallback: function () {}
          });
        })
        .then(function () { return py.runPythonAsync(d.code); })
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
  "script-src 'self' 'sha256-wzQpQEujdNwn9dcUJw3RsOXqDI7oKioq41yvXThKXUM=' 'sha256-ufxZ7fpI6hol0RYv9HWRwhKXzCiVvQ6ruLMf63AukZs='",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://avatars.githubusercontent.com https://github.com",
  "connect-src 'self'",
  "font-src 'self' data:",
  "frame-src 'self'",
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
__name222(jsonReply, "jsonReply");
__name2222(jsonReply, "jsonReply");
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
__name222(sameOrigin, "sameOrigin");
__name2222(sameOrigin, "sameOrigin");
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
__name222(forwardableHeaders, "forwardableHeaders");
__name2222(forwardableHeaders, "forwardableHeaders");
var MAX_PROXY_BODY = 2e6;
var MAX_PROXY_REDIRECTS = 3;
var PROXY_FETCH_TIMEOUT_MS = 15e3;
function isProxyRedirect(res) {
  return res.status >= 300 && res.status < 400 || res.status === 0 || res.type === "opaqueredirect";
}
__name(isProxyRedirect, "isProxyRedirect");
function proxyHopHeaders(base, hop) {
  if (hop === 0) return new Headers(base);
  const out = new Headers();
  for (const k of ["accept", "accept-language", "user-agent"]) {
    const v = base.get(k);
    if (v) out.set(k, v);
  }
  return out;
}
__name(proxyHopHeaders, "proxyHopHeaders");
async function handleProxy(request, env) {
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
    return jsonReply({ error: { message: `upstream rejected: ${e?.message || e}` } }, 400);
  }
  const limiter = env.MODEL_LIMITER;
  if (limiter) {
    let limit = { success: true };
    try {
      limit = await limiter.limit({ key: request.headers.get("cf-connecting-ip") || "anon" });
    } catch {
    }
    if (!limit.success) return jsonReply({ error: { message: "rate limited, retry later" } }, 429, { "retry-after": "1" });
  }
  const method = payload.body == null ? "GET" : "POST";
  const headers = new Headers();
  for (const [k, v] of Object.entries(payload.headers || {})) headers.set(k, String(v));
  if (method === "POST" && !headers.has("content-type")) headers.set("content-type", "application/json");
  let current = target;
  let upstream = null;
  try {
    for (let hop = 0; hop <= MAX_PROXY_REDIRECTS; hop++) {
      const r = await fetch(current.toString(), {
        method: hop === 0 ? method : "GET",
        headers: proxyHopHeaders(headers, hop),
        body: hop === 0 && method === "POST" ? JSON.stringify(payload.body) : void 0,
        redirect: "manual",
        signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS)
      });
      if (!isProxyRedirect(r)) {
        upstream = r;
        break;
      }
      const location = r.headers.get("location");
      void r.body?.cancel?.();
      if (!location || hop >= MAX_PROXY_REDIRECTS) {
        return jsonReply({ error: { message: "upstream redirect rejected" } }, 502);
      }
      try {
        current = assertSafeUrl(new URL(location, current.toString()).toString());
      } catch (e) {
        return jsonReply({ error: { message: `redirect rejected: ${e?.message || e}` } }, 400);
      }
    }
    if (!upstream) return jsonReply({ error: { message: "upstream redirect rejected" } }, 502);
    return new Response(upstream.body, { status: upstream.status, headers: forwardableHeaders(upstream) });
  } catch (e) {
    return jsonReply({ error: { message: `upstream fetch failed: ${e?.message || e}` } }, 502);
  }
}
__name(handleProxy, "handleProxy");
__name2(handleProxy, "handleProxy");
__name22(handleProxy, "handleProxy");
__name222(handleProxy, "handleProxy");
__name2222(handleProxy, "handleProxy");
function __piB64(bytes) {
  var s = "", CH = 32768;
  for (var i = 0; i < bytes.length; i += CH)
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(s);
}
__name(__piB64, "__piB64");
__name2(__piB64, "__piB64");
function __piEncRel(rel) {
  return rel.split("/").map(function(x) {
    return encodeURIComponent(x);
  }).join("/");
}
__name(__piEncRel, "__piEncRel");
__name2(__piEncRel, "__piEncRel");
async function __piGithubFallback(target) {
  var segs;
  try {
    segs = target.pathname.split("/").filter(Boolean).map(function(s) {
      try {
        return decodeURIComponent(s);
      } catch (e) {
        return s;
      }
    });
  } catch (e) {
    return null;
  }
  var owner = segs[1], repo = segs[2];
  if (!owner || !repo || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  var UA = { "User-Agent": "one-agent-skills/1.0 (+https://agent.stickland.top)" };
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
        var r = await fetch(urls[k], { method: "GET", headers: UA, redirect: "manual" });
        if (!r.ok) continue;
        var buf = new Uint8Array(await r.arrayBuffer());
        if (!buf.length) continue;
        return jsonReply({
          name: rel.split("/").pop(),
          path: rel,
          type: "file",
          encoding: "base64",
          content: __piB64(buf),
          size: buf.length,
          download_url: urls[k],
          __piFallback: "raw"
        }, 200);
      } catch (e) {
      }
    }
    return null;
  }
  if (segs[3] === "git" && segs[4] === "trees") {
    var ref2 = segs[5] || "main";
    try {
      var r2 = await fetch("https://data.jsdelivr.com/v1/packages/gh/" + owner + "/" + repo + "@" + encodeURIComponent(ref2), { method: "GET", headers: UA, redirect: "manual" });
      if (!r2.ok) return null;
      var d = await r2.json();
      var tree = [];
      var walk = /* @__PURE__ */ __name2(function(files, pre) {
        for (var q = 0; q < (files || []).length; q++) {
          var f = files[q];
          var p = (pre ? pre + "/" : "") + f.name;
          if (f.type === "directory") walk(f.files, p);
          else tree.push({ type: "blob", path: p });
        }
      }, "walk");
      walk(d.files, "");
      if (!tree.length) return null;
      return jsonReply({ tree, truncated: false, __piFallback: "jsdelivr-data" }, 200);
    } catch (e) {
      return null;
    }
  }
  if (segs.length === 3) {
    for (var m = 0; m < 2; m++) {
      var br = m ? "master" : "main";
      try {
        var r3 = await fetch("https://cdn.jsdelivr.net/gh/" + owner + "/" + repo + "@" + br + "/SKILL.md", { method: "HEAD", headers: UA, redirect: "manual" });
        if (r3.ok) return jsonReply({ default_branch: br, __piFallback: "jsdelivr-head" }, 200);
      } catch (e) {
      }
    }
    return jsonReply({ default_branch: "main", __piFallback: "default-assumed" }, 200);
  }
  return null;
}
__name(__piGithubFallback, "__piGithubFallback");
__name2(__piGithubFallback, "__piGithubFallback");
async function handleGithub(request) {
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
    return jsonReply({ error: { message: `github url rejected: ${e?.message || e}` } }, 400);
  }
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
    const r0 = await fetch(url, { method: "GET", headers, redirect: "manual" });
    if (isProxyRedirect(r0)) {
      void r0.body?.cancel?.();
      return jsonReply({ error: { message: "github redirect denied" } }, 502);
    }
    upstream = r0;
  } catch (e) {
    netErr = e;
  }
  const needFallback = !upstream || upstream.status === 403 || upstream.status === 429 || upstream.status >= 500;
  if (needFallback) {
    const fb = await __piGithubFallback(target);
    if (fb) return fb;
  }
  if (!upstream) {
    return jsonReply({ error: { message: `GitHub \u8BFB\u53D6\u5931\u8D25\uFF08\u7F51\u7EDC\u5F02\u5E38\uFF09\uFF1A${netErr?.message || "unknown"}\uFF1B\u514D\u9650\u989D\u56DE\u9000\u901A\u9053\u4E5F\u4E0D\u53EF\u7528\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5` } }, 502);
  }
  if (upstream.status === 403 || upstream.status === 429) {
    return jsonReply({ error: { message: `GitHub API \u9650\u989D\u6216\u6743\u9650\u4E0D\u8DB3\uFF08HTTP ${upstream.status}\uFF09\u3002\u516C\u5F00\u4ED3\u5E93\u8BF7\u5728\u4E0A\u65B9\u7684 GitHub Token \u5904\u586B\u5165\u4EFB\u610F\u6709\u6548 Token \u63D0\u5347\u9650\u989D\uFF0C\u6216\u7A0D\u540E\u91CD\u8BD5\uFF1B\u79C1\u6709\u4ED3\u5E93\u5FC5\u987B\u586B Token\u3002` } }, upstream.status);
  }
  return new Response(upstream.body, { status: upstream.status, headers: forwardableHeaders(upstream) });
}
__name(handleGithub, "handleGithub");
__name2(handleGithub, "handleGithub");
__name22(handleGithub, "handleGithub");
__name222(handleGithub, "handleGithub");
__name2222(handleGithub, "handleGithub");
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
__name222(sandboxReply, "sandboxReply");
__name2222(sandboxReply, "sandboxReply");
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
__name222(previewReply, "previewReply");
__name2222(previewReply, "previewReply");
var CONTAINER_INLINE_COI = false;
var CONTAINER_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https://esm.sh https://cdn.jsdelivr.net",
  "connect-src 'self' https://esm.sh https://cdn.jsdelivr.net https://*.webcontainer.io https://*.stackblitz.io https://*.staticblitz.com https://registry.npmjs.org data: blob:",
  "worker-src blob: https://*.webcontainer.io https://*.stackblitz.io",
  "frame-src https://*.webcontainer.io https://*.stackblitz.io",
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
<style>
  html,body{margin:0;padding:0;height:100%;background:#0f1115;color:#e6e8ec;
    font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  #app{display:flex;flex-direction:column;height:100%;box-sizing:border-box;padding:14px}
  h1{font-size:14px;margin:0 0 8px;font-weight:600;letter-spacing:.02em}
  #bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
  .badge{padding:2px 8px;border-radius:999px;border:1px solid #343841;color:#9aa3b2}
  .badge.ok{color:#7ee2a8;border-color:#2c6a49}
  .badge.bad{color:#f0a5a5;border-color:#7a3b3b}
  button{background:#1c2029;color:#e6e8ec;border:1px solid #343841;border-radius:6px;
    padding:5px 10px;cursor:pointer;font:inherit}
  button:hover{background:#262b36}
  #log{flex:1;overflow:auto;white-space:pre-wrap;word-break:break-word;
    background:#080a0d;border:1px solid #232833;border-radius:6px;padding:10px;margin:0;color:#b9c2d0}
  #hint{color:#8b95a6;margin:8px 0 0;font-size:12px}
  /* v15 \xB7 \u542F\u52A8 / \u8FD0\u884C\u52A0\u8F7D\u5708\uFF1Aboot \u4E0E npm \u5DE5\u7A0B\u6267\u884C\u53EF\u80FD\u8017\u65F6\u6570\u5341\u79D2\uFF0C\u5148\u7ED9\u53EF\u89C1\u53CD\u9988 */
  .spinner{display:inline-block;flex:none;box-sizing:border-box;width:11px;height:11px;
    border:2px solid #343841;border-top-color:#7ee2a8;border-radius:50%;
    animation:wc-spin .8s linear infinite}
  @keyframes wc-spin{to{transform:rotate(360deg)}}
  .badge.busy{color:#e8cf94;border-color:#6b5a2c}
  #run-state{display:none;align-items:center;gap:7px;color:#9aa3b2;font-size:12px}
  #run-state.on{display:inline-flex}
  button.is-loading{position:relative;color:transparent!important}
  button.is-loading:before{content:"";position:absolute;left:50%;top:50%;
    width:12px;height:12px;margin:-7px 0 0 -7px;box-sizing:border-box;
    border:2px solid #343841;border-top-color:#7ee2a8;border-radius:50%;
    animation:wc-spin .8s linear infinite}
  @media (prefers-reduced-motion: reduce){.spinner,button.is-loading:before{animation:none}}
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
    <span id="run-state"><span class="spinner"></span><span id="run-state-text">\u8FD0\u884C\u4E2D\u2026</span></span>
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
  // v15\uFF1Aboot \u671F\u95F4\u7981\u7528\u6309\u94AE\u5E76\u663E\u793A\u65CB\u8F6C\u5708\uFF0C\u5FBD\u6807\u5207\u6362\u4E3A\u300C\u542F\u52A8\u4E2D\u300D\u3002
  function bootState(mode, text) {
    var el = document.getElementById('b-boot');
    if (el) { el.className = 'badge' + (mode ? ' ' + mode : ''); el.textContent = text; }
    var btn = document.getElementById('btn-boot');
    if (btn) { btn.disabled = mode === 'busy'; btn.classList.toggle('is-loading', mode === 'busy'); }
  }
  // v15\uFF1Arun \u671F\u95F4\u5728\u72B6\u6001\u6761\u663E\u793A\u65CB\u8F6C\u5708 + \u5F53\u524D\u9636\u6BB5\uFF0C\u7ED3\u675F\u540E\u9690\u85CF\u3002
  function runState(on, text) {
    var el = document.getElementById('run-state'), tx = document.getElementById('run-state-text');
    if (tx && text) tx.textContent = text;
    if (el) el.className = on ? 'on' : '';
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
    bootState(c.booted ? 'ok' : '', c.booted ? '\u8FD0\u884C\u65F6\uFF1A\u5C31\u7EEA' : '\u8FD0\u884C\u65F6\uFF1A\u672A\u542F\u52A8');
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
    bootState('busy', '\u8FD0\u884C\u65F6\uFF1A\u542F\u52A8\u4E2D\u2026');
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
        bootState('ok', '\u8FD0\u884C\u65F6\uFF1A\u5C31\u7EEA');
        log('[boot] \u5C31\u7EEA\u3002workdir=' + (wc.workdir || '(auto)'));
        status();
        return wc;
      });
    })().catch(function (e) {
      bootPromise = null;
      var msg = String(e && e.message || e);
      bootState('bad', '\u8FD0\u884C\u65F6\uFF1A\u542F\u52A8\u5931\u8D25');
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
    runState(true, '\u51C6\u5907\u8FD0\u884C\u73AF\u5883\u2026');
    function progress(msg) { runState(true, msg); out({ type: 'pi-container-progress', token: token, message: msg }); log('[run] ' + msg); }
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
        runState(false); out(res); log('[run] \u7ED3\u675F\uFF0Cexit=' + code + '\uFF0C' + res.durationMs + 'ms');
        return res;
      }); })
      .catch(function (e) {
        var msg = String(e && e.message || e);
        var res = { type: 'pi-container-result', token: token, logs: logs, files: [],
                    error: msg, durationMs: Date.now() - started };
        runState(false); out(res); log('[run] \u5931\u8D25\uFF1A' + msg);
        return res;
      });
  }

  window.addEventListener('message', function (e) {
    if (!allowed(e)) return;
    var d = e.data;
    if (!d || typeof d !== 'object' || !d.__piContainer) return;
    if (d.__piContainer === 'probe') { status(); return; }
    if (d.__piContainer === 'boot') { ensureBoot().catch(function () {}); return; }
    if (d.__piContainer === 'run') { run(d); return; }
    if (d.__piContainer === 'teardown') {
      try { if (wc) wc.teardown(); } catch (err) {}
      wc = null; booted = false; bootPromise = null;
      bootState('', '\u8FD0\u884C\u65F6\uFF1A\u672A\u542F\u52A8'); log('[teardown] \u5DF2\u91CA\u653E\u5B9E\u4F8B'); status();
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
      "Referrer-Policy": "no-referrer"
    }
  });
}
__name(containerReply, "containerReply");
__name2(containerReply, "containerReply");
__name22(containerReply, "containerReply");
__name222(containerReply, "containerReply");
__name2222(containerReply, "containerReply");
async function handleAsset(request, env) {
  if (!env.ASSETS) return jsonReply({ error: { message: "static assets unavailable" } }, 503);
  const res = await env.ASSETS.fetch(request.url);
  const headers = new Headers(res.headers);
  headers.set("Content-Security-Policy", ASSET_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  const pathname = new URL(request.url).pathname;
  if (/\.(js|css)$/i.test(pathname)) headers.set("SourceMap", pathname + ".map");
  if (CONTAINER_INLINE_COI && (pathname === "/" || pathname.endsWith(".html"))) {
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  }
  if (res.status >= 400) {
    headers.set("Cache-Control", "no-store, max-age=0");
  } else {
    const isHashed = pathname.startsWith("/assets/") || /^\/favicon\.[0-9a-z]+\.ico$/i.test(pathname);
    if (isHashed) headers.set("Cache-Control", "public, max-age=31536000, immutable");
    else if (pathname === "/" || pathname.endsWith(".html")) headers.set("Cache-Control", "public, max-age=30, stale-while-revalidate=86400");
    else headers.set("Cache-Control", "public, max-age=604800, stale-while-revalidate=86400");
  }
  return new Response(res.body, { status: res.status, headers });
}
__name(handleAsset, "handleAsset");
__name2(handleAsset, "handleAsset");
__name22(handleAsset, "handleAsset");
__name222(handleAsset, "handleAsset");
__name2222(handleAsset, "handleAsset");
var index_default = {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/api/proxy") return handleProxy(request, env);
    if (path === "/api/github") return handleGithub(request);
    if (path === "/sandbox" || path === "/sandbox.html") return sandboxReply();
    if (path === "/preview" || path === "/preview.html") return previewReply();
    if (path === "/container" || path === "/container.html") return containerReply();
    if (path.startsWith(PYODIDE_PROXY_PREFIX) || path.startsWith(PYODIDE_LEGACY_PREFIX)) return pyodideReply(request);
    if (path.startsWith("/api/")) return jsonReply({ error: { message: "not found" } }, 404);
    return handleAsset(request, env);
  }
};
export {
  assertGithubUrl,
  assertSafeUrl,
  index_default as default
};
//# sourceMappingURL=index.js.map