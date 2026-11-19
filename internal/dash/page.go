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
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:14px;margin-top:18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.hd{display:flex;align-items:baseline;gap:8px;margin-bottom:2px}
.name{font-size:14px;font-weight:600}
.tag{font-size:11px;color:var(--dim);border:1px solid var(--line);border-radius:4px;padding:0 5px}
.dot{width:8px;height:8px;border-radius:50%;display:inline-block;margin-left:auto}
.ok{background:var(--ok)}.warn{background:var(--warn)}.bad{background:var(--bad)}.idle{background:#484f58}
.url{color:var(--dim);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:10px}
.row{display:grid;grid-template-columns:64px 1fr 100px;align-items:center;gap:8px;margin:5px 0}
.lbl{color:var(--dim);font-size:11px}
.bar{height:6px;background:var(--card2);border-radius:3px;overflow:hidden}
.bar i{display:block;height:100%;background:var(--accent);border-radius:3px;transition:width .4s}
.bar i.warn{background:var(--warn)}.bar i.bad{background:var(--bad)}
.val{text-align:right;font-variant-numeric:tabular-nums;font-size:11.5px}
.spark{margin-top:12px;padding-top:10px;border-top:1px solid var(--line)}
.spark svg{display:block;width:100%;height:38px}
.legend{display:flex;gap:12px;font-size:10.5px;color:var(--dim);margin-top:4px;flex-wrap:wrap}
.legend b{font-weight:600}
.legend .m{color:var(--accent)}.legend .l{color:var(--warn)}
.note{font-size:11px;color:var(--warn);margin-top:8px;word-break:break-all}
.err{font-size:11px;color:var(--bad);margin-top:8px;word-break:break-all}
.empty{color:var(--dim);margin-top:10px}
details{margin-top:10px;border-top:1px solid var(--line);padding-top:8px}
summary{cursor:pointer;color:var(--dim);font-size:11px;outline:none}
summary::marker{color:var(--dim)}
table{width:100%;border-collapse:collapse;margin-top:6px;font-size:11px}
th{text-align:left;color:var(--dim);font-weight:400;padding:2px 6px 2px 0;border-bottom:1px solid var(--line)}
td{padding:2px 6px 2px 0;vertical-align:top}
td.num{text-align:right;font-variant-numeric:tabular-nums}
td.cmd{max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#c9d1d9}
tr.agent td:first-child::before{content:"◆ ";color:var(--accent)}
button{background:var(--card2);color:var(--dim);border:1px solid var(--line);border-radius:4px;
padding:0 6px;font:inherit;font-size:10.5px;cursor:pointer}
button:hover{color:var(--bad);border-color:var(--bad)}
.queue{margin-top:14px}
.qhd{display:flex;align-items:baseline;gap:10px;margin-bottom:8px}
.qlist{margin:6px 0 0;padding-left:0;list-style:none}
.qlist li{display:grid;grid-template-columns:64px 68px 1fr;gap:8px;padding:3px 0;
border-bottom:1px dashed var(--line);font-size:11.5px}
.qlist li:last-child{border-bottom:0}
.pill{border-radius:4px;padding:0 6px;font-size:10.5px;border:1px solid var(--line)}
.pill.run{color:var(--ok);border-color:var(--ok)}
.pill.wait{color:var(--warn);border-color:var(--warn)}
#toast{position:fixed;right:18px;bottom:18px;background:var(--card2);border:1px solid var(--line);
border-radius:6px;padding:8px 12px;font-size:12px;opacity:0;transition:opacity .2s;pointer-events:none}
#toast.show{opacity:1}
footer{margin-top:20px;color:var(--dim);font-size:11px}
footer a{color:var(--accent);text-decoration:none}
</style></head><body>
<h1>bridge<span id="ver">后端面板</span></h1>
<div class="url" id="sub">正在加载…</div>
<div id="queue"></div>
<div class="grid" id="grid"></div>
<footer id="foot"></footer>
<div id="toast"></div>
<script>
const grid = document.getElementById('grid');
const foot = document.getElementById('foot');
const sub  = document.getElementById('sub');
const qbox = document.getElementById('queue');
const ver  = document.getElementById('ver');
const toastEl = document.getElementById('toast');
let timer = null, fails = 0;

const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const pct = v => (v == null || isNaN(v) ? 0 : Math.max(0, Math.min(100, v)));
const barCls = v => v >= 90 ? 'bad' : v >= 75 ? 'warn' : '';
const jobPct = (a, m) => m > 0 ? Math.min(100, a * 100 / m) : 0;

function bytes(v) {
  v = Number(v) || 0;
  if (v <= 0) return '0';
  if (v < 1024) return v.toFixed(0) + 'B/s';
  if (v < 1048576) return (v / 1024).toFixed(1) + 'K/s';
  return (v / 1048576).toFixed(1) + 'M/s';
}

function dur(s) {
  s = Number(s) || 0;
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return (s / 3600).toFixed(1) + 'h';
  return (s / 86400).toFixed(1) + 'd';
}

function toast(msg, bad) {
  toastEl.textContent = msg;
  toastEl.style.color = bad ? 'var(--bad)' : 'var(--ok)';
  toastEl.classList.add('show');
  setTimeout(() => toastEl.classList.remove('show'), 2600);
}

function spark(hist, cores) {
  if (!hist || hist.length < 2) return '<div class="legend" style="margin:6px 0 0">趋势采集中…</div>';
  const W = 300, H = 38, n = hist.length;
  const x = i => (i / (n - 1) * W).toFixed(1);
  const memPts = hist.map((s, i) => x(i) + ',' + (H - pct(s.mem) / 100 * H).toFixed(1)).join(' ');
  // 负载按最大值归一即可看出形状；核数只用于文字说明。
  const maxL = Math.max(1, ...hist.map(s => Number(s.load) || 0));
  const lPts = hist.map((s, i) => x(i) + ',' + (H - (Number(s.load) || 0) / maxL * H).toFixed(1)).join(' ');
  return '<div class="spark"><svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' +
    '<polyline fill="none" stroke="#58a6ff" stroke-width="1.6" points="' + memPts + '"/>' +
    '<polyline fill="none" stroke="#d29922" stroke-width="1.2" stroke-dasharray="3 2" points="' + lPts + '"/>' +
    '</svg><div class="legend"><span class="m">— 内存 %</span>' +
    '<span class="l">--- 负载 1m</span><span>' + n + ' 点 · ' + (cores || 1) + ' 核</span></div></div>';
}

function procTable(b) {
  const list = b.procs || [];
  if (!b.sys || !b.sys.ok) return '';
  if (!list.length) {
    const why = b.procs_err ? esc(b.procs_err) : '无数据（执行端可能是旧版本）';
    return '<details><summary>进程</summary><div class="empty">' + why + '</div></details>';
  }
  const agents = list.filter(p => p.agent).length;
  const rows = list.map(p =>
    '<tr class="' + (p.agent ? 'agent' : '') + '">' +
    '<td class="num">' + p.pid + '</td>' +
    '<td class="num">' + (Number(p.cpu) || 0).toFixed(0) + '%</td>' +
    '<td class="num">' + (p.rss_mb || 0) + 'M</td>' +
    '<td class="num">' + dur(p.etimes) + '</td>' +
    '<td class="cmd" title="' + esc(p.user + ' · ' + p.cmd) + '">' + esc(p.cmd) + '</td>' +
    '<td><button data-b="' + esc(b.name) + '" data-p="' + p.pid + '">kill</button></td></tr>').join('');
  return '<details' + (agents ? ' open' : '') + '><summary>进程 top ' + list.length +
    (b.procs_total > list.length ? ' / ' + b.procs_total : '') +
    (agents ? ' · ◆ ' + agents + ' 个 Agent' : '') + '</summary>' +
    '<table><thead><tr><th>PID</th><th>CPU</th><th>RSS</th><th>时长</th><th>命令</th><th></th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table></details>';
}

function card(b) {
  const s = b.sys || {};
  const okCls = b.ok ? 'ok' : 'bad';
  const jobs = jobPct(b.active, b.max_jobs);
  const sess = b.max_sessions > 0 ? jobPct(b.sessions, b.max_sessions) : 0;
  const mem = pct(s.mem_used_pct), disk = pct(s.disk_used_pct);
  const swapPct = s.swap_total_mb > 0 ? Math.min(100, s.swap_used_mb * 100 / s.swap_total_mb) : 0;
  const cpuPct = pct(s.cpu_pct);
  const idle = b.session_idle_s > 0 ? Math.round(b.session_idle_s / 60) + 'm' : '—';
  let h = '<div class="card"><div class="hd"><span class="name">' + esc(b.name) + '</span>' +
    '<span class="tag">' + (b.local ? '本机' : '远端') + '</span>' +
    '<span class="dot ' + okCls + '" title="' + (b.ok ? '健康' : '不可用') + '"></span></div>' +
    '<div class="url" title="' + esc(b.url) + '">' + esc(b.local ? '(local)' : b.url) +
    ' · ' + (b.latency_ms || 0) + 'ms' + (s.uptime_s ? ' · up ' + dur(s.uptime_s) : '') + '</div>';

  h += row('任务', b.active + '/' + b.max_jobs, jobs, jobs);
  h += row('会话', b.max_sessions > 0 ? b.sessions + '/' + b.max_sessions : '—', sess, sess);
  if (s.mem_total_mb) {
    h += row('内存', s.mem_avail_mb + '/' + s.mem_total_mb + 'M', mem, mem);
    h += row('Swap', s.swap_used_mb + '/' + s.swap_total_mb + 'M', swapPct, swapPct);
    h += row('CPU', (Number(s.cpu_pct) || 0).toFixed(0) + '% · ' + (s.cpu || 1) + '核', cpuPct, cpuPct);
    const loadW = Math.min(100, (s.load1 || 0) * 100 / Math.max(1, s.cpu || 1));
    h += row('负载', (s.load1 || 0).toFixed(2) + ' ' + (s.load5 || 0).toFixed(2) + ' ' + (s.load15 || 0).toFixed(2), loadW, loadW);
    h += row('磁盘', s.disk_used_mb + '/' + s.disk_total_mb + 'M', disk, disk);
    if (s.zram_total_mb > 0) {
      const z = Math.min(100, (s.zram_used_mb || 0) * 100 / s.zram_total_mb);
      h += row('zram', (s.zram_used_mb || 0) + '/' + s.zram_total_mb + 'M', z, z);
    }
    h += '<div class="legend"><span>进程 ' + (s.procs || 0) + '</span>' +
         '<span>网络 ↓' + bytes(s.net_rx_bps) + ' ↑' + bytes(s.net_tx_bps) + '</span>' +
         '<span>回收 ' + idle + '</span></div>';
    if (s.kernel) {
      h += '<div class="legend"><span title="' + esc(s.cpu_model) + '">' + esc(s.os || s.kernel) +
           ' · ' + esc(s.kernel) + '</span></div>';
    }
    h += spark(b.history, s.cpu);
  } else if (b.ok) {
    // 只有"活着但没画像"才提示版本落后；连不上的后端由 note 说明原因。
    h += '<div class="err">画像缺失：执行端未提供 /v1/sysinfo（旧版本）</div>';
  }
  if (!b.ok && b.note) h += '<div class="note">' + esc(b.note) + '</div>';
  else if (b.err) h += '<div class="err">画像失败：' + esc(b.err) + '</div>';
  h += procTable(b);
  return h + '</div>';
}

function queueCard(q) {
  if (!q || !q.available) {
    if (!q || !q.path) return '';
    return '<div class="card queue"><div class="qhd"><span class="name">串行闸门</span>' +
      '<span class="tag">heavy-queue</span></div>' +
      '<div class="err">读不到状态：' + esc(q.err || q.path) + '</div></div>';
  }
  const item = (x, cls) => '<li><span class="pill ' + cls + '">' + x.pid + '</span>' +
    '<span>' + (x.elapsed_s ? dur(x.elapsed_s) : '—') + '</span>' +
    '<span class="cmd" title="' + esc(x.cmd) + '">' + esc(x.cmd) + '</span></li>';
  const runs = (q.running || []).map(x => item(x, 'run')).join('');
  const waits = (q.queued || []).map(x => item(x, 'wait')).join('');
  return '<div class="card queue"><div class="qhd"><span class="name">串行闸门</span>' +
    '<span class="tag">' + (q.enabled ? '启用' : '停用') + '</span>' +
    '<span class="tag">并发 ' + q.running_n + '/' + q.max_concurrent + '</span>' +
    '<span class="tag">排队 ' + q.queued_n + '</span></div>' +
    (runs || waits ? '<ul class="qlist">' + runs + waits + '</ul>'
      : '<div class="legend">当前没有排队或运行中的重活</div>') +
    '</div>';
}

function row(label, val, w, raw) {
  const cls = barCls(raw == null ? 0 : raw);
  return '<div class="row"><span class="lbl">' + label + '</span>' +
    '<span class="bar"><i class="' + cls + '" style="width:' + (w || 0).toFixed(1) + '%"></i></span>' +
    '<span class="val">' + esc(val) + '</span></div>';
}

async function tick() {
  try {
    const r = await fetch('api/state', {cache: 'no-store'});
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const st = await r.json();
    fails = 0;
    ver.textContent = '后端面板' + (st.version ? ' · ' + st.version : '');
    qbox.innerHTML = queueCard(st.queue);
    grid.innerHTML = (st.backends || []).map(card).join('') || '<div class="empty">没有配置后端</div>';
    sub.textContent = '采集于 ' + new Date(st.ts * 1000).toLocaleTimeString() +
      ' · ' + (st.backends || []).length + ' 个后端 · 5s 自动刷新';
    document.title = (st.backends || []).filter(b => !b.ok).map(b => b.name).join(',') || 'bridge';
    if (document.title !== 'bridge') document.title = '⚠ ' + document.title + ' · bridge';
    if (st.history_err) foot.textContent = '趋势落盘失败：' + st.history_err;
  } catch (e) {
    fails++;
    foot.textContent = '拉取失败（' + fails + '）：' + e.message;
  }
  clearTimeout(timer);
  timer = setTimeout(tick, 5000);
}

// kill：一次点击就要付出一次 confirm，且必须带自定义头（跨站请求发不出它）。
grid.addEventListener('click', async ev => {
  const btn = ev.target.closest('button[data-p]');
  if (!btn) return;
  const backend = btn.dataset.b, pid = Number(btn.dataset.p);
  if (!confirm('终止 ' + backend + ' 上的进程 ' + pid + ' ？\n(先发 TERM，进程会自行退出)')) return;
  btn.disabled = true;
  try {
    const r = await fetch('api/kill', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Bridge-Dash': '1'},
      body: JSON.stringify({backend: backend, pid: pid, signal: 'TERM'})
    });
    const j = await r.json().catch(() => ({msg: 'HTTP ' + r.status}));
    toast(j.msg || (j.ok ? '已发送' : '失败'), !j.ok);
  } catch (e) {
    toast('请求失败：' + e.message, true);
  }
  btn.disabled = false;
  setTimeout(tick, 700);
});

tick();
</script></body></html>`
