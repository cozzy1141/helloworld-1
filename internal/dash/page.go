package dash

// Page 是面板的完整页面（内联 CSS/JS，没有任何外部依赖）。
//
// 刻意不引前端工具链：bridge 的部署单元是"一个二进制 + 一个 token"，
// 加 npm/vite 会让构建从 20 秒变成十分钟，也让面板无法随二进制走。
//
// 视觉设计：深色运维大屏，强调信息密度与一眼可读的健康状态。
// 所有配色集中在 CSS 变量里；SVG 渐变按卡片序号生成唯一 id，避免多卡片串色。
const Page = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>bridge · 后端面板</title>
<style>
:root{
  --bg:#0b0f14; --bg2:#0f151d; --card:#141b25; --card2:#19212d; --raised:#1e2836;
  --fg:#e6edf3; --dim:#8b98a9; --faint:#5c6879; --line:#222c3a; --line2:#2d3a4b;
  --ok:#3fb950; --warn:#d29922; --bad:#f85149; --accent:#4aa8ff; --accent2:#7c6cff;
  --shadow:0 4px 20px rgba(0,0,0,.28);
}
*{box-sizing:border-box}
body{margin:0;padding:0;background:
  radial-gradient(900px 380px at 15% -80px,rgba(74,168,255,.07),transparent 70%),
  radial-gradient(700px 320px at 100% -60px,rgba(124,108,255,.06),transparent 70%),
  var(--bg);
  color:var(--fg);font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  min-height:100vh}
.wrap{max-width:1680px;margin:0 auto;padding:22px 26px 40px}

/* ── 顶栏 ── */
.top{display:flex;align-items:center;gap:18px;flex-wrap:wrap;padding:16px 20px;
  background:linear-gradient(120deg,var(--card),var(--card2));border:1px solid var(--line);
  border-radius:14px;box-shadow:var(--shadow);position:relative;overflow:hidden}
.top::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;
  background:linear-gradient(180deg,var(--accent),var(--accent2))}
.brand{display:flex;align-items:center;gap:11px;min-width:150px}
.mark{width:36px;height:36px;border-radius:10px;flex:none;
  background:linear-gradient(135deg,var(--accent),var(--accent2));
  display:grid;place-items:center;font-size:19px;font-weight:700;color:#fff;
  box-shadow:0 3px 14px rgba(74,168,255,.35)}
.brand h1{font-size:16px;margin:0;font-weight:650;letter-spacing:.3px;line-height:1.1}
.brand .sub{font-size:10.5px;color:var(--dim);margin-top:2px}
.stats{display:flex;gap:10px;flex:1;flex-wrap:wrap}
.stat{min-width:92px;padding:7px 13px;border:1px solid var(--line);border-radius:10px;
  background:var(--bg2)}
.stat .v{font-size:19px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.1}
.stat .k{font-size:10px;color:var(--dim);margin-top:3px;letter-spacing:.4px}
.stat.good .v{color:var(--ok)} .stat.bad .v{color:var(--bad)} .stat.warn .v{color:var(--warn)}
.clock{text-align:right;margin-left:auto}
.clock .t{font-size:20px;font-weight:650;font-variant-numeric:tabular-nums;letter-spacing:.5px}
.clock .d{font-size:10.5px;color:var(--dim);margin-top:1px}

/* ── 区标题 ── */
.sect{display:flex;align-items:center;gap:10px;margin:24px 2px 12px;
  color:var(--dim);font-size:11px;letter-spacing:1.4px;text-transform:uppercase}
.sect::after{content:"";flex:1;height:1px;background:linear-gradient(90deg,var(--line2),transparent)}
.sect .cnt{color:var(--accent);font-variant-numeric:tabular-nums}

/* ── 卡片网格 ── */
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(400px,1fr));gap:15px}
.card{background:linear-gradient(160deg,var(--card),var(--card2));border:1px solid var(--line);
  border-radius:13px;padding:16px 18px;box-shadow:var(--shadow);position:relative;
  min-width:0;transition:transform .18s,border-color .18s}
.card:hover{transform:translateY(-2px);border-color:var(--line2)}
.card.down{border-color:rgba(248,81,73,.5);
  background:linear-gradient(160deg,rgba(248,81,73,.06),var(--card2))}
.card .accent{position:absolute;left:0;top:14px;bottom:14px;width:2px;border-radius:2px;
  background:linear-gradient(180deg,var(--accent),var(--accent2))}
.card.down .accent{background:var(--bad)}

.ch{display:flex;align-items:center;gap:9px}
.name{font-size:15px;font-weight:700;letter-spacing:.2px}
.dot{width:9px;height:9px;border-radius:50%;flex:none}
.dot.ok{background:var(--ok);box-shadow:0 0 0 3px rgba(63,185,80,.16),0 0 10px var(--ok)}
.dot.bad{background:var(--bad);box-shadow:0 0 0 3px rgba(248,81,73,.16),0 0 10px var(--bad)}
.dot.warn{background:var(--warn)}
.tag{font-size:10px;color:var(--dim);border:1px solid var(--line2);border-radius:5px;
  padding:1px 7px;background:var(--bg2)}
.tag.kind{color:var(--accent);border-color:rgba(74,168,255,.4);background:rgba(74,168,255,.08)}
.pill{margin-left:auto;font-size:10.5px;padding:2px 9px;border-radius:20px;
  font-variant-numeric:tabular-nums;border:1px solid transparent}
.pill.ok{color:var(--ok);background:rgba(63,185,80,.1);border-color:rgba(63,185,80,.28)}
.pill.bad{color:var(--bad);background:rgba(248,81,73,.1);border-color:rgba(248,81,73,.3)}
.url{color:var(--faint);font-size:10.5px;white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;margin:7px 0 12px}
.url b{color:var(--dim);font-weight:400}

.cap{display:grid;grid-template-columns:1fr 1fr;gap:6px 16px;margin-bottom:10px}
.row{display:grid;grid-template-columns:42px 1fr 78px;align-items:center;gap:8px;margin:3px 0}
.lbl{color:var(--dim);font-size:10.5px}
.bar{height:7px;background:var(--bg2);border-radius:5px;overflow:hidden;
  border:1px solid var(--line);position:relative}
.bar i{display:block;height:100%;border-radius:4px;
  background:linear-gradient(90deg,var(--accent),var(--accent2));
  transition:width .5s cubic-bezier(.4,0,.2,1)}
.bar i.warn{background:linear-gradient(90deg,#d29922,#e3b341)}
.bar i.bad{background:linear-gradient(90deg,#f85149,#ff7b72)}
.val{text-align:right;font-variant-numeric:tabular-nums;font-size:11px;color:var(--fg)}
.val.dim{color:var(--dim)}

.metrics{display:grid;grid-template-columns:repeat(2,1fr);gap:5px 16px;
  padding-top:9px;border-top:1px solid var(--line)}
.metric{display:flex;align-items:center;gap:7px;min-width:0}
.metric .ml{color:var(--dim);font-size:10.5px;min-width:30px}
.metric .mb{flex:1;height:5px;background:var(--bg2);border-radius:4px;overflow:hidden}
.metric .mb i{display:block;height:100%;border-radius:4px;background:var(--accent)}
.metric .mb i.warn{background:var(--warn)} .metric .mb i.bad{background:var(--bad)}
.metric .mv{font-size:10.5px;color:var(--dim);font-variant-numeric:tabular-nums;
  min-width:74px;text-align:right;white-space:nowrap}

.extra{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.chip{font-size:10px;color:var(--dim);background:var(--bg2);border:1px solid var(--line);
  border-radius:6px;padding:2px 8px;white-space:nowrap}
.chip b{color:var(--fg);font-weight:600}
.chip.net b.dn{color:var(--accent)} .chip.net b.up{color:#a371f7}

.spark{margin-top:12px;padding-top:10px;border-top:1px solid var(--line)}
.spark svg{display:block;width:100%;height:44px}
.legend{display:flex;gap:14px;font-size:10px;color:var(--faint);margin-top:5px;flex-wrap:wrap}
.legend b{font-weight:600}
.legend .m{color:var(--accent)} .legend .l{color:var(--warn)}
.legend i{display:inline-block;width:12px;height:2px;vertical-align:middle;margin-right:4px;
  border-radius:2px}

.note{font-size:10.5px;color:var(--warn);margin-top:9px;padding:6px 9px;
  background:rgba(210,153,34,.08);border-radius:6px;border-left:2px solid var(--warn)}
.err{font-size:10.5px;color:var(--bad);margin-top:9px;padding:6px 9px;
  background:rgba(248,81,73,.07);border-radius:6px;border-left:2px solid var(--bad)}
.empty{color:var(--faint);margin-top:8px;text-align:center;padding:16px}

details{margin-top:11px;border-top:1px solid var(--line);padding-top:8px}
summary{cursor:pointer;color:var(--dim);font-size:10.5px;outline:none;list-style:none;
  display:flex;align-items:center;gap:6px}
summary::-webkit-details-marker{display:none}
summary::before{content:"▸";color:var(--accent);font-size:11px}
details[open] summary::before{content:"▾"}
table{width:100%;table-layout:fixed;border-collapse:collapse;margin-top:7px;font-size:10.5px}
th{text-align:left;color:var(--faint);font-weight:500;padding:3px 6px 4px 0;
  border-bottom:1px solid var(--line)}
th:nth-child(1),th:nth-child(2),th:nth-child(3),th:nth-child(4){width:44px}
th:last-child{width:42px}
td{padding:3px 6px 3px 0;vertical-align:top;border-bottom:1px solid rgba(255,255,255,.025)}
td.num{text-align:right;font-variant-numeric:tabular-nums}
td.cmd{max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#c2ccd8}
tr.agent td:first-child::before{content:"◆ ";color:var(--accent)}
button{background:var(--bg2);color:var(--dim);border:1px solid var(--line2);border-radius:5px;
  padding:1px 8px;font:inherit;font-size:10px;cursor:pointer;transition:.15s}
button:hover{color:var(--bad);border-color:var(--bad);background:rgba(248,81,73,.08)}
button:disabled{opacity:.4;cursor:default}

/* ── 串行闸门 ── */
.queue .qhd{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-bottom:4px}
.queue .qhd .name{font-size:13px}
.qlist{margin:9px 0 0;padding:0;list-style:none}
.qlist li{display:grid;grid-template-columns:66px 62px 1fr;gap:9px;padding:5px 0;
  border-bottom:1px dashed var(--line);font-size:11px;align-items:center}
.qlist li:last-child{border-bottom:0}
.qpill{border-radius:5px;padding:1px 7px;font-size:10.5px;border:1px solid var(--line2);
  text-align:center;font-variant-numeric:tabular-nums}
.qpill.run{color:var(--ok);background:rgba(63,185,80,.1);border-color:rgba(63,185,80,.35)}
.qpill.wait{color:var(--warn);background:rgba(210,153,34,.1);border-color:rgba(210,153,34,.35)}

#toast{position:fixed;right:20px;bottom:20px;background:var(--raised);
  border:1px solid var(--line2);border-radius:9px;padding:10px 15px;font-size:12px;
  box-shadow:var(--shadow);opacity:0;transform:translateY(8px);transition:.22s;
  pointer-events:none;z-index:99}
#toast.show{opacity:1;transform:none}
#toast.ok{border-left:3px solid var(--ok)} #toast.bad{border-left:3px solid var(--bad)}
footer{margin-top:26px;display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;
  color:var(--faint);font-size:10.5px}
footer b{color:var(--dim);font-weight:500}
@media(max-width:640px){
  .wrap{padding:14px}
  .grid{grid-template-columns:1fr}
  .cap,.metrics{grid-template-columns:1fr}
  .top{gap:12px}
  .brand{order:1;flex:1}
  .clock{order:2;margin-left:auto;text-align:right;width:auto}
  .stats{order:3;flex:1 0 100%;display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
  .stat{min-width:0;padding:6px 8px}
  .stat .v{font-size:16px}
}
</style></head><body>
<div class="wrap">
  <header class="top">
    <div class="brand">
      <div class="mark">b</div>
      <div><h1>bridge</h1><div class="sub" id="ver">后端面板</div></div>
    </div>
    <div class="stats" id="stats"></div>
    <div class="clock">
      <div class="t" id="clock">--:--:--</div>
      <div class="d" id="sub">正在加载…</div>
    </div>
  </header>

  <div class="sect">串行闸门 <span class="cnt" id="qcnt"></span></div>
  <div id="queue"></div>

  <div class="sect">后端节点 <span class="cnt" id="bcnt"></span></div>
  <div class="grid" id="grid"></div>

  <footer>
    <span id="foot">bridge · 控制面只读快照</span>
    <span>5s 自动刷新 · HMAC 采集 · <b>脱敏在产出侧完成</b></span>
  </footer>
</div>
<div id="toast"></div>
<script>
const grid = document.getElementById('grid');
const foot = document.getElementById('foot');
const sub  = document.getElementById('sub');
const qbox = document.getElementById('queue');
const ver  = document.getElementById('ver');
const statsEl = document.getElementById('stats');
const clockEl = document.getElementById('clock');
const bcnt = document.getElementById('bcnt');
const qcnt = document.getElementById('qcnt');
const toastEl = document.getElementById('toast');
let timer = null, fails = 0, sparkSeq = 0;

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
function tickClock() {
  clockEl.textContent = new Date().toLocaleTimeString('zh-CN', {hour12:false});
}
tickClock(); setInterval(tickClock, 1000);

function toast(msg, bad) {
  toastEl.textContent = msg;
  toastEl.className = 'show ' + (bad ? 'bad' : 'ok');
  setTimeout(() => toastEl.className = '', 2600);
}

function spark(hist, cores, idx) {
  if (!hist || hist.length < 2) return '<div class="legend" style="margin-top:8px">趋势采集中…</div>';
  const W = 320, H = 44, n = hist.length;
  const x = i => (i / (n - 1) * W).toFixed(1);
  const memY = v => (H - pct(v) / 100 * (H - 4)).toFixed(1);
  const memPts = hist.map((s, i) => x(i) + ',' + memY(s.mem)).join(' ');
  const maxL = Math.max(0.001, ...hist.map(s => Number(s.load) || 0));
  const lPts = hist.map((s, i) => x(i) + ',' + (H - (Number(s.load) || 0) / maxL * (H - 4)).toFixed(1)).join(' ');
  const gid = 'g' + idx;
  return '<div class="spark"><svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' +
    '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0%" stop-color="#4aa8ff" stop-opacity=".32"/>' +
    '<stop offset="100%" stop-color="#4aa8ff" stop-opacity="0"/></linearGradient></defs>' +
    '<polygon points="0,' + H + ' ' + memPts + ' ' + W + ',' + H + '" fill="url(#' + gid + ')"/>' +
    '<polyline fill="none" stroke="#4aa8ff" stroke-width="1.8" stroke-linejoin="round" points="' + memPts + '"/>' +
    '<polyline fill="none" stroke="#d29922" stroke-width="1.2" stroke-dasharray="3 2" points="' + lPts + '"/>' +
    '</svg><div class="legend"><span class="m"><i style="background:#4aa8ff"></i>内存 %</span>' +
    '<span class="l"><i style="background:#d29922"></i>负载 1m</span>' +
    '<span>' + n + ' 点 · ' + (cores || 1) + ' 核</span></div></div>';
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

function metric(label, val, w, raw, text) {
  const cls = barCls(raw == null ? 0 : raw);
  return '<div class="metric"><span class="ml">' + label + '</span>' +
    '<span class="mb"><i class="' + cls + '" style="width:' + (w || 0).toFixed(1) + '%"></i></span>' +
    '<span class="mv">' + esc(text) + '</span></div>';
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
  const idx = sparkSeq++;
  let h = '<div class="card' + (b.ok ? '' : ' down') + '"><span class="accent"></span>' +
    '<div class="ch"><span class="dot ' + okCls + '"></span>' +
    '<span class="name">' + esc(b.name) + '</span>' +
    '<span class="tag kind">' + (b.local ? '本机' : '远端') + '</span>' +
    '<span class="pill ' + okCls + '">' + (b.ok ? '健康' : '不可用') + ' · ' + (b.latency_ms || 0) + 'ms</span></div>' +
    '<div class="url"><b>' + esc(b.local ? '(local)' : b.url) + '</b>' +
    (s.uptime_s ? ' · up ' + dur(s.uptime_s) : '') + '</div>';

  h += '<div class="cap">' +
    row('任务', b.active + '/' + b.max_jobs, jobs, jobs) +
    row('会话', b.max_sessions > 0 ? b.sessions + '/' + b.max_sessions : '—', sess, sess) + '</div>';

  if (s.mem_total_mb) {
    h += '<div class="metrics">' +
      metric('内存', mem, mem, mem, s.mem_avail_mb + '/' + s.mem_total_mb + 'M') +
      metric('Swap', swapPct, swapPct, swapPct, s.swap_used_mb + '/' + s.swap_total_mb + 'M') +
      metric('CPU', cpuPct, cpuPct, cpuPct, (Number(s.cpu_pct) || 0).toFixed(0) + '% · ' + (s.cpu || 1) + '核') +
      metric('磁盘', disk, disk, disk, s.disk_used_mb + '/' + s.disk_total_mb + 'M') + '</div>';

    const loadW = Math.min(100, (s.load1 || 0) * 100 / Math.max(1, s.cpu || 1));
    h += '<div class="extra">' +
      '<span class="chip">负载 <b>' + (s.load1 || 0).toFixed(2) + ' ' + (s.load5 || 0).toFixed(2) + ' ' + (s.load15 || 0).toFixed(2) + '</b></span>' +
      (s.zram_total_mb > 0 ? '<span class="chip">zram <b>' + (s.zram_used_mb || 0) + '/' + s.zram_total_mb + 'M</b></span>' : '') +
      '<span class="chip">进程 <b>' + (s.procs || 0) + '</b></span>' +
      '<span class="chip net">↓<b class="dn">' + bytes(s.net_rx_bps) + '</b> ↑<b class="up">' + bytes(s.net_tx_bps) + '</b></span>' +
      '<span class="chip">回收 <b>' + idle + '</b></span>' +
      (s.kernel ? '<span class="chip" title="' + esc(s.cpu_model) + '">' + esc(s.os || s.kernel) + '</span>' : '') +
      '</div>';
    h += spark(b.history, s.cpu, idx);
  } else if (b.ok) {
    h += '<div class="err">画像缺失：执行端未提供 /v1/sysinfo（旧版本）</div>';
  }
  if (!b.ok && b.note) h += '<div class="note">' + esc(b.note) + '</div>';
  else if (b.err) h += '<div class="err">画像失败：' + esc(b.err) + '</div>';
  h += procTable(b);
  return h + '</div>';
}

function stats(st) {
  const bs = st.backends || [];
  const total = bs.length;
  const up = bs.filter(b => b.ok).length;
  const down = total - up;
  const jobs = bs.reduce((a, b) => a + (Number(b.active) || 0), 0);
  const maxJobs = bs.reduce((a, b) => a + (Number(b.max_jobs) || 0), 0);
  const sess = bs.reduce((a, b) => a + (Number(b.sessions) || 0), 0);
  bcnt.textContent = total;
  const unit = (v, k, cls) => '<div class="stat ' + (cls || '') + '"><div class="v">' + v + '</div><div class="k">' + k + '</div></div>';
  return unit(up + '/' + total, '在线节点', down ? 'bad' : 'good') +
    unit(jobs + '/' + maxJobs, '运行中任务') +
    unit(sess, '活动会话') +
    unit(down, '不可用', down ? 'bad' : 'good');
}

function queueCard(q) {
  if (!q || !q.available) {
    if (!q || !q.path) { qcnt.textContent = ''; return ''; }
    qcnt.textContent = '!';
    return '<div class="card queue"><div class="qhd"><span class="name">串行闸门</span>' +
      '<span class="tag">heavy-queue</span></div>' +
      '<div class="err">读不到状态：' + esc(q.err || q.path) + '</div></div>';
  }
  qcnt.textContent = (q.running_n || 0) + '/' + (q.max_concurrent || 0);
  const item = (x, cls) => '<li><span class="qpill ' + cls + '">' + x.pid + '</span>' +
    '<span>' + (x.elapsed_s ? dur(x.elapsed_s) : '—') + '</span>' +
    '<span class="cmd" title="' + esc(x.cmd) + '">' + esc(x.cmd) + '</span></li>';
  const runs = (q.running || []).map(x => item(x, 'run')).join('');
  const waits = (q.queued || []).map(x => item(x, 'wait')).join('');
  return '<div class="card queue"><div class="qhd"><span class="name">串行闸门</span>' +
    '<span class="tag">' + (q.enabled ? '启用' : '停用') + '</span>' +
    '<span class="tag">并发 ' + q.running_n + '/' + q.max_concurrent + '</span>' +
    '<span class="tag">排队 ' + q.queued_n + '</span></div>' +
    (runs || waits ? '<ul class="qlist">' + runs + waits + '</ul>'
      : '<div class="legend" style="margin-top:10px">当前没有排队或运行中的重活</div>') +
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
    sparkSeq = 0;
    const bs = st.backends || [];
    ver.textContent = '后端面板' + (st.version ? ' · ' + st.version : '');
    statsEl.innerHTML = stats(st);
    qbox.innerHTML = queueCard(st.queue);
    grid.innerHTML = bs.map(card).join('') || '<div class="empty">没有配置后端</div>';
    sub.textContent = '采集于 ' + new Date(st.ts * 1000).toLocaleTimeString('zh-CN', {hour12:false}) +
      ' · ' + bs.length + ' 个后端 · 5s 自动刷新';
    const bad = bs.filter(b => !b.ok).map(b => b.name);
    document.title = bad.length ? '⚠ ' + bad.join(',') + ' · bridge' : 'bridge · 后端面板';
    if (st.history_err) foot.textContent = '趋势落盘失败：' + st.history_err;
    else foot.innerHTML = 'bridge · 控制面只读快照 · <b>HMAC 采集</b>';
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
