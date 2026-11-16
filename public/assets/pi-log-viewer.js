/* one-agent · 日志台前端（同源外部脚本，符合现有 CSP） */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var timer = null;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function t(ms) { return ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '-'; }
  function headers() { return { 'X-Log-Key': $('key').value.trim() }; }

  function card(k, v, cls) {
    return '<div class="card"><div class="k">' + esc(k) + '</div><div class="v ' + (cls || '') + '">' + esc(v) + '</div></div>';
  }

  async function load() {
    var key = $('key').value.trim();
    $('status').textContent = '查询中…';
    if (!key) { $('status').textContent = '请先填写 Log Key'; return; }
    try {
      var st = await fetch('/api/logs/stats?window=' + encodeURIComponent($('window').value), { headers: headers() });
      if (st.status === 401) { $('status').textContent = 'Log Key 无效（401）'; return; }
      var s = await st.json();
      $('cards').innerHTML =
        card('事件总数', s.total) +
        card('error 占比', (s.error_rate * 100).toFixed(1) + '%', s.error_rate > 0.05 ? 'lv-error' : 'ok') +
        card('5xx / 4xx', s.status_5xx + ' / ' + s.status_4xx) +
        card('P50 / P95 / P99', s.p50_ms + ' / ' + s.p95_ms + ' / ' + s.p99_ms + ' ms') +
        card('Top 路由', (s.top_routes && s.top_routes[0] ? s.top_routes[0].route : '-')) +
        card('告警', (s.alerts || []).length, (s.alerts || []).length ? 'lv-warn' : 'ok');
      $('alerts').innerHTML = (s.alerts || []).map(function (a) {
        return '<div class="alert">[' + esc(a.severity) + '] ' + esc(a.rule) + ' — ' + esc(a.msg) + '</div>';
      }).join('');

      var p = new URLSearchParams({ limit: '100', window: '', q: '' });
      p.set('level', $('level').value);
      if ($('route').value.trim()) p.set('route', $('route').value.trim());
      var w = $('window').value;
      var ms = w === '1h' ? 3600000 : w === '24h' ? 86400000 : 604800000;
      p.set('from', String(Date.now() - ms));
      p.set('to', String(Date.now() + 60000));
      p.delete('window'); p.delete('q');
      var r = await fetch('/api/logs/query?' + p.toString(), { headers: headers() });
      var d = await r.json();
      $('rows').innerHTML = (d.events || []).map(function (e) {
        return '<tr><td>' + esc(t(e.ts_ms)) + '</td>' +
          '<td class="lv-' + esc(e.level) + '">' + esc(e.level) + '</td>' +
          '<td>' + esc(e.kind) + '</td><td>' + esc(e.route) + '</td>' +
          '<td>' + esc(e.status == null ? '-' : e.status) + '</td>' +
          '<td>' + esc(e.dur_ms == null ? '-' : e.dur_ms + 'ms') + '</td>' +
          '<td class="msg">' + esc(e.msg) + '</td>' +
          '<td><span class="tid" data-tid="' + esc(e.trace_id) + '">' + esc(String(e.trace_id).slice(0, 12)) + '…</span></td></tr>';
      }).join('') || '<tr><td colspan="8" class="muted">暂无事件</td></tr>';
      $('status').textContent = 'OK · ' + (d.total || 0) + ' 条 · ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
      Array.prototype.forEach.call(document.querySelectorAll('.tid'), function (el) {
        el.addEventListener('click', function () { showTrace(el.getAttribute('data-tid')); });
      });
    } catch (e) {
      $('status').textContent = '请求失败：' + String(e && e.message || e);
    }
  }

  async function showTrace(tid) {
    var box = $('trace');
    box.style.display = 'block';
    box.textContent = '加载链路 ' + tid + ' …';
    try {
      var r = await fetch('/api/logs/trace?traceId=' + encodeURIComponent(tid), { headers: headers() });
      var d = await r.json();
      box.textContent = 'traceId=' + tid + ' · ' + d.count + ' 个事件\n\n' +
        (d.events || []).map(function (e) {
          return t(e.ts_ms) + '  [' + e.level + '] ' + e.kind + '  ' + (e.route || '') +
            '  ' + (e.status == null ? '' : e.status) + '  ' + (e.dur_ms == null ? '' : e.dur_ms + 'ms') + '\n    ' + e.msg;
        }).join('\n');
    } catch (e) { box.textContent = '链路加载失败：' + String(e && e.message || e); }
  }

  $('refresh').addEventListener('click', load);
  $('key').addEventListener('keydown', function (e) { if (e.key === 'Enter') load(); });
  $('auto').addEventListener('click', function () {
    if (timer) { clearInterval(timer); timer = null; $('auto').textContent = '自动刷新：关'; }
    else { timer = setInterval(load, 15000); $('auto').textContent = '自动刷新：开'; load(); }
  });
  // key 记忆在当前会话，不写 localStorage（避免密钥长期驻留浏览器）
  if (location.hash && location.hash.length > 1) $('key').value = decodeURIComponent(location.hash.slice(1));
})();
