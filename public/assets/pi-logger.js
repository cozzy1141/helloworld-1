/* one-agent · 前端日志采集 SDK (pi-log v1)
 * 只做三件事：生成/传播 traceId、捕获未处理异常与长任务、批量同源上报。
 * 设计红线：不上报页面正文、URL 查询串、任何用户输入内容；失败完全静默。
 */
(function () {
  'use strict';
  var ENDPOINT = '/api/logs/ingest';
  var MAX_BUFFER = 20;
  var FLUSH_MS = 5000;
  var INFO_SAMPLE = 0.1;
  var MAX_MSG = 300;

  function hex(n) {
    var a = new Uint8Array(n);
    (self.crypto || self.msCrypto).getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  var sessionId = hex(8);
  var traceSeq = 0;
  function traceId() { traceSeq++; return sessionId + ('00000000' + traceSeq.toString(16)).slice(-8); }
  function now() { return Date.now(); }

  function scrub(s) {
    var t = String(s == null ? '' : s).slice(0, MAX_MSG);
    t = t.replace(/(bearer\s+)[a-z0-9._\-]{8,}/gi, '$1***');
    t = t.replace(/sk-[a-z0-9_\-]{12,}/gi, '***');
    t = t.replace(/gh[pousr]_[a-z0-9]{16,}/gi, '***');
    t = t.replace(/cfat_[a-z0-9]{20,}/gi, '***');
    t = t.replace(/([?&](?:token|key|api_key|secret|password|access_token)=)[^&\s]+/gi, '$1***');
    return t;
  }
  function safePath(u) {
    try { var x = new URL(String(u), location.href); return x.origin === location.origin ? x.pathname : '[external]'; }
    catch (e) { return '[invalid]'; }
  }

  var buffer = [];
  function push(level, kind, msg, attrs, extra) {
    if (buffer.length >= MAX_BUFFER) return;
    if (level === 'info' && !(extra && extra.force) && Math.random() > INFO_SAMPLE) return;
    var e = {
      tsMs: now(), level: level, kind: kind, msg: scrub(msg),
      attrs: attrs || {}, traceId: extra && extra.traceId ? extra.traceId : traceId(),
      spanId: hex(4)
    };
    if (extra) {
      if (extra.durMs !== undefined) e.durMs = extra.durMs;
      if (extra.status !== undefined) e.status = extra.status;
      if (extra.route !== undefined) e.route = extra.route;
      if (extra.err) e.err = { name: 'ClientError', message: scrub(extra.err) };
    }
    buffer.push(e);
    if (buffer.length >= MAX_BUFFER) flush();
  }

  var flushing = false;
  function flush(useBeacon) {
    if (!buffer.length || flushing) return;
    flushing = true;
    var batch = buffer.splice(0, MAX_BUFFER);
    var body = JSON.stringify({ events: batch, ingestSrc: 'client' });
    var done = function () { flushing = false; };
    try {
      if (useBeacon && navigator.sendBeacon) {
        if (navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }))) { done(); return; }
      }
      if (self.fetch) {
        self.fetch(ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body, keepalive: true })
          .then(done, done);
      } else done();
    } catch (e) { done(); }
  }
  setInterval(function () { flush(false); }, FLUSH_MS);
  self.addEventListener('pagehide', function () { flush(true); });
  self.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flush(true); });

  // 未处理异常 / Promise 拒绝
  self.addEventListener('error', function (ev) {
    push('error', 'client', 'window.error: ' + (ev.message || 'unknown'), {
      source: safePath(ev.filename || ''), line: ev.lineno || 0, col: ev.colno || 0
    }, { err: ev.error && ev.error.stack ? String(ev.error.stack).split('\n')[0] : ev.message });
  });
  self.addEventListener('unhandledrejection', function (ev) {
    var r = ev.reason;
    push('error', 'client', 'unhandledrejection', { type: r && r.name ? String(r.name) : 'unknown' },
      { err: r && (r.stack || r.message) ? String(r.stack || r.message).split('\n')[0] : String(r) });
  });

  // 长任务（>100ms）与首屏性能
  try {
    if (self.PerformanceObserver) {
      new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (en) {
          push('info', 'client', 'longtask', { durMs: Math.round(en.duration) });
        });
      }).observe({ entryTypes: ['longtask'] });
    }
  } catch (e) { }
  try {
    self.addEventListener('load', function () {
      setTimeout(function () {
        var n = performance.getEntriesByType('navigation')[0];
        if (n) push('info', 'client', 'navigation', { durMs: Math.round(n.duration), domContentLoadedMs: Math.round(n.domContentLoadedEventEnd) }, { force: true });
      }, 0);
    });
  } catch (e) { }

  // traceId 传播：仅对同源请求注入 X-Trace-Id；任何异常都退回原生 fetch。
  // 不读取/改写请求体，不触碰用户自定义头；可通过 __piLog.disableFetchPatch() 关闭。
  var patched = false, origFetch = null;
  function patchFetch() {
    if (patched || !self.fetch) return;
    origFetch = self.fetch;
    patched = true;
    self.fetch = function (input, init) {
      try {
        var url = typeof input === 'string' ? input : (input && input.url) ? input.url : '';
        var same = url.charAt(0) === '/' || url.indexOf(location.origin) === 0;
        if (same) {
          var opts = init ? Object.assign({}, init) : {};
          var h = new Headers(opts.headers || (input && input.headers) || undefined);
          if (!h.has('X-Trace-Id')) h.set('X-Trace-Id', traceId());
          opts.headers = h;
          return origFetch.call(self, input, opts);
        }
      } catch (e) { }
      return origFetch.call(self, input, init);
    };
  }
  patchFetch();

  self.__piLog = {
    traceId: traceId,
    log: function (msg, attrs) { push('info', 'client', msg, attrs, { force: true }); },
    warn: function (msg, attrs) { push('warn', 'client', msg, attrs); },
    error: function (msg, attrs, err) { push('error', 'client', msg, attrs, { err: err }); },
    flush: function () { flush(true); },
    bufferSize: function () { return buffer.length; },
    disableFetchPatch: function () { if (patched && origFetch) { self.fetch = origFetch; patched = false; } }
  };
})();
