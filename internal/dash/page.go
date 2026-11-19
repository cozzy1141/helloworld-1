package dash

// Page 是面板的完整页面（内联 CSS/JS，没有任何外部依赖）。
//
// 刻意不引前端工具链：bridge 的部署单元是"一个二进制 + 一个 token"，
// 加 npm/vite 会让 ECS 上的构建从 20 秒变成十分钟，也让面板无法随二进制走。
const Page = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>bridge · 后端面板</title>
<style>
:root{--bg:#0f1216;--card:#171b21;--card2:#1d222a;--fg:#e6edf3;--dim:#8b949e;--line:#262d36;
--ok:#3fb950;--warn:#d29922;--bad:#f85149;--accent:#58a6ff}
*{box-sizing:border-box}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);
font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
h1{font-size:15px;margin:0 0 4px;font-weight:600;letter-spacing:.3px}
h1 span{color:var(--dim);font-weight:400;margin-left:8px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:14px;margin-top:18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.hd{display:flex;align-items:baseline;gap:8px;margin-bottom:2px}
.name{font-size:14px;font-weight:600}
.tag{font-size:11px;color:var(--dim);border:1px solid var(--line);border-radius:4px;padding:0 5px}
.dot{width:8px;height:8px;border-radius:50%;display:inline-block;margin-left:auto}
.ok{background:var(--ok)}.warn{background:var(--warn)}.bad{background:var(--bad)}.idle{background:#484f58}
.url{color:var(--dim);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:10px}
.row{display:grid;grid-template-columns:64px 1fr 96px;align-items:center;gap:8px;margin:5px 0}
.lbl{color:var(--dim);font-size:11px}
.bar{height:6px;background:var(--card2);border-radius:3px;overflow:hidden}
.bar i{display:block;height:100%;background:var(--accent);border-radius:3px;transition:width .4s}
.bar i.warn{background:var(--warn)}.bar i.bad{background:var(--bad)}
.val{text-align:right;font-variant-numeric:tabular-nums;font-size:11.5px}
.spark{margin-top:12px;padding-top:10px;border-top:1px solid var(--line)}
.spark svg{display:block;width:100%;height:38px}
.legend{display:flex;gap:12px;font-size:10.5px;color:var(--dim);margin-top:4px}
.legend b{font-weight:600}
.legend .m{color:var(--accent)}.legend .l{color:var(--warn)}
.note{font-size:11px;color:var(--warn);margin-top:8px;word-break:break-all}
.err{font-size:11px;color:var(--bad);margin-top:8px;word-break:break-all}
.empty{color:var(--dim);margin-top:10px}
footer{margin-top:20px;color:var(--dim);font-size:11px}
footer a{color:var(--accent);text-decoration:none}
</style></head><body>
<h1>bridge<span>后端面板 · 只读</span></h1>
<div class="url" id="sub">正在加载…</div>
<div class="grid" id="grid"></div>
<footer id="foot"></footer>
<script>
const grid = document.getElementById('grid');
const foot = document.getElementById('foot');
const sub  = document.getElementById('sub');
let timer = null, fails = 0;

const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const pct = v => (v == null ? 0 : Math.max(0, Math.min(100, v)));
const barCls = v => v >= 90 ? 'bad' : v >= 75 ? 'warn' : '';
const jobPct = (a, m) => m > 0 ? Math.min(100, a * 100 / m) : 0;

function spark(hist) {
  if (!hist || hist.length < 2) return '<div class="legend" style="margin:0">趋势采集中…</div>';
  const W = 300, H = 38, n = hist.length;
  const x = i => (i / (n - 1) * W).toFixed(1);
  const memPts = hist.map((s, i) => x(i) + ',' + (H - pct(s.mem) / 100 * H).toFixed(1)).join(' ');
  // 负载按核数归一：load 1.0 在 2 核机器上只算半载，直接画 0-100 会失真。
  const cores = hist[0].cores || 2;
  const maxL = Math.max(1, ...hist.map(s => s.load || 0));
  const lPts = hist.map((s, i) => x(i) + ',' + (H - (s.load || 0) / maxL * H).toFixed(1)).join(' ');
  return '<div class="spark"><svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' +
    '<polyline fill="none" stroke="#58a6ff" stroke-width="1.6" points="' + memPts + '"/>' +
    '<polyline fill="none" stroke="#d29922" stroke-width="1.2" stroke-dasharray="3 2" points="' + lPts + '"/>' +
    '</svg><div class="legend"><span class="m">— 内存 %</span>' +
    '<span class="l">--- 负载 1m</span><span>' + n + ' 点 · ' + cores + ' 核</span></div></div>';
}

function card(b) {
  const s = b.sys || {};
  const okCls = b.ok ? 'ok' : 'bad';
  const jobs = jobPct(b.active, b.max_jobs);
  const sess = b.max_sessions > 0 ? jobPct(b.sessions, b.max_sessions) : 0;
  const mem = pct(s.mem_used_pct), disk = pct(s.disk_used_pct);
  const swapPct = s.swap_total_mb > 0 ? Math.min(100, s.swap_used_mb * 100 / s.swap_total_mb) : 0;
  const idle = b.session_idle_s > 0 ? Math.round(b.session_idle_s / 60) + 'm' : '—';
  let h = '<div class="card"><div class="hd"><span class="name">' + esc(b.name) + '</span>' +
    '<span class="tag">' + (b.local ? '本机' : '远端') + '</span>' +
    '<span class="dot ' + okCls + '" title="' + (b.ok ? '健康' : '不可用') + '"></span></div>' +
    '<div class="url" title="' + esc(b.url) + '">' + esc(b.local ? '(local)' : b.url) +
    ' · ' + b.latency_ms + 'ms' + (s.uptime_s ? ' · up ' + fmtUp(s.uptime_s) : '') + '</div>';

  h += row('任务', b.active + '/' + b.max_jobs, jobs, jobs);
  h += row('会话', b.max_sessions > 0 ? b.sessions + '/' + b.max_sessions : '—', sess, sess);
  if (s.mem_total_mb) {
    h += row('内存', s.mem_avail_mb + '/' + s.mem_total_mb + 'M', mem, mem);
    h += row('Swap', s.swap_used_mb + '/' + s.swap_total_mb + 'M', swapPct, swapPct);
    h += row('负载', (s.load1 || 0).toFixed(2) + ' ' + (s.load5 || 0).toFixed(2) + ' ' + (s.load15 || 0).toFixed(2),
             Math.min(100, (s.load1 || 0) * 100 / Math.max(1, s.cpu || 1)),
             Math.min(100, (s.load1 || 0) * 100 / Math.max(1, s.cpu || 1)));
    h += row('磁盘', s.disk_used_mb + '/' + s.disk_total_mb + 'M', disk, disk);
    h += '<div class="legend"><span>进程 ' + (s.procs || 0) + '</span>' +
         '<span>会话回收 ' + idle + '</span><span>' + (s.cpu || 0) + ' 核</span></div>';
    h += spark((b.history || []).map(p => ({mem: p.mem, load: p.load, cores: s.cpu})));
  } else if (b.ok) {
    // 只有"活着但没画像"才提示版本落后；连不上的后端由 note 说明原因。
    h += '<div class="err">画像缺失：执行端未提供 /v1/sysinfo（旧版本）</div>';
  }
  if (!b.ok && b.note) h += '<div class="note">' + esc(b.note) + '</div>';
  else if (b.err) h += '<div class="err">画像失败：' + esc(b.err) + '</div>';
  return h + '</div>';
}

function row(label, val, w, raw) {
  const cls = barCls(raw == null ? 0 : raw);
  return '<div class="row"><span class="lbl">' + label + '</span>' +
    '<span class="bar"><i class="' + cls + '" style="width:' + (w || 0).toFixed(1) + '%"></i></span>' +
    '<span class="val">' + esc(val) + '</span></div>';
}

function fmtUp(s) {
  if (s < 120) return s + 's';
  if (s < 7200) return Math.round(s / 60) + 'm';
  if (s < 172800) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}

async function tick() {
  try {
    const r = await fetch('api/state', {cache: 'no-store'});
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const st = await r.json();
    fails = 0;
    grid.innerHTML = (st.backends || []).map(card).join('') || '<div class="empty">没有配置后端</div>';
    sub.textContent = '采集于 ' + new Date(st.ts * 1000).toLocaleTimeString() +
      ' · ' + (st.backends || []).length + ' 个后端 · 5s 自动刷新';
    document.title = (st.backends || []).filter(b => !b.ok).map(b => b.name).join(',') || 'bridge';
    if (document.title !== 'bridge') document.title = '⚠ ' + document.title + ' · bridge';
  } catch (e) {
    fails++;
    foot.textContent = '拉取失败（' + fails + '）：' + e.message;
  }
  clearTimeout(timer);
  timer = setTimeout(tick, 5000);
}
tick();
</script></body></html>`
