// Eval skeleton scoring page. Classic script (no modules, no deps) so it opens
// from file:// as well as over HTTP. Reads window.EVAL_TASKS (tasks.js).
//
// Runner integration (Phase D): call
//   window.EvalHarness.recordResult(taskId, { status:'pass'|'fail', tokens, cost, turns })
// to push a result; the page re-renders totals and the export reflects it.
(function () {
  'use strict';

  var tasks = window.EVAL_TASKS && Array.isArray(window.EVAL_TASKS.tasks) ? window.EVAL_TASKS.tasks : null;
  var state = Object.create(null); // id -> { status, tokens, cost, turns }
  var TIER_A_REQUIRED = 10;
  var TIER_B_REQUIRED = 40;

  function initState() {
    state = Object.create(null);
    if (!tasks) return;
    for (var i = 0; i < tasks.length; i++) {
      state[tasks[i].id] = { status: 'pending', tokens: 0, cost: 0, turns: 0 };
    }
  }

  function fmtCost(n) {
    var v = Number(n) || 0;
    return v === 0 ? '0' : v.toFixed(4);
  }

  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) { if (k === 'class') e.className = attrs[k]; else e.setAttribute(k, attrs[k]); }
    if (text != null) e.textContent = text;
    return e;
  }

  function buildTable(tableId, list) {
    var table = document.getElementById(tableId);
    var thead = table.querySelector('thead');
    var tbody = table.querySelector('tbody');
    thead.innerHTML = '';
    tbody.innerHTML = '';

    var htr = el('tr');
    ['ID', '类别', '任务', '状态', 'tokens', 'cost', 'turns'].forEach(function (h) { htr.appendChild(el('th', null, h)); });
    thead.appendChild(htr);

    list.forEach(function (t) {
      var tr = el('tr', { 'data-id': t.id });
      tr.appendChild(el('td', null, t.id));
      tr.appendChild(el('td', { class: 'cat' }, t.category));
      tr.appendChild(el('td', { class: 'title' }, t.title || ''));

      var tdStatus = el('td', { class: 'status' });
      var sel = el('select');
      ['pending', 'pass', 'fail'].forEach(function (v) {
        var o = el('option', { value: v }, v);
        if (state[t.id].status === v) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener('change', function () { state[t.id].status = sel.value; refresh(); });
      tdStatus.appendChild(sel);
      tr.appendChild(tdStatus);

      tr.appendChild(makeNum(t, 'tokens'));
      tr.appendChild(makeNum(t, 'cost'));
      tr.appendChild(makeNum(t, 'turns'));

      tbody.appendChild(tr);
      applyRowClass(tr, t.id);
    });
  }

  function makeNum(t, field) {
    var td = el('td');
    var inp = document.createElement('input');
    inp.type = 'number';
    inp.min = '0';
    inp.step = field === 'cost' ? '0.0001' : '1';
    inp.value = String(state[t.id][field]);
    inp.addEventListener('input', function () {
      var v = Number(inp.value);
      state[t.id][field] = isFinite(v) && v >= 0 ? v : 0;
      refresh();
    });
    td.appendChild(inp);
    return td;
  }

  function applyRowClass(tr, id) {
    tr.classList.remove('pass', 'fail', 'pending');
    tr.classList.add(state[id].status);
  }

  function totals() {
    var total = 0, pass = 0, fail = 0, pending = 0, tokens = 0, cost = 0, turns = 0;
    if (tasks) {
      tasks.forEach(function (t) {
        var s = state[t.id];
        total++;
        tokens += Number(s.tokens) || 0;
        cost += Number(s.cost) || 0;
        turns += Number(s.turns) || 0;
        if (s.status === 'pass') pass++;
        else if (s.status === 'fail') fail++;
        else pending++;
      });
    }
    return { total: total, pass: pass, fail: fail, pending: pending, tokens: tokens, cost: cost, turns: turns };
  }

  function renderCards() {
    var t = totals();
    var cards = document.getElementById('cards');
    cards.innerHTML = '';
    var defs = [
      ['通过 / 总数', t.pass + ' / ' + t.total],
      ['失败', String(t.fail)],
      ['待评', String(t.pending)],
      ['tokens', String(t.tokens)],
      ['cost (USD)', fmtCost(t.cost)],
      ['turns', String(t.turns)],
    ];
    defs.forEach(function (d) {
      var c = el('div', { class: 'card' });
      c.appendChild(el('div', { class: 'k' }, d[0]));
      c.appendChild(el('div', { class: 'v' }, d[1]));
      cards.appendChild(c);
    });
  }

  function gateInfo() {
    var aTotal = 0, aPass = 0, bTotal = 0, bPass = 0;
    if (tasks) tasks.forEach(function (t) {
      if (t.tier === 'A') {
        aTotal++;
        if (state[t.id] && state[t.id].status === 'pass') aPass++;
      } else if (t.tier === 'B') {
        bTotal++;
        if (state[t.id] && state[t.id].status === 'pass') bPass++;
      }
    });
    var tierA = { pass: aPass, total: aTotal, required: TIER_A_REQUIRED, ok: aPass >= TIER_A_REQUIRED };
    var tierB = { pass: bPass, total: bTotal, required: TIER_B_REQUIRED, ok: bPass >= TIER_B_REQUIRED };
    return {
      pass: aPass + bPass,
      total: aTotal + bTotal,
      required: TIER_A_REQUIRED + TIER_B_REQUIRED,
      ok: tierA.ok && tierB.ok,
      tierA: tierA,
      tierB: tierB,
    };
  }

  function renderGate() {
    var gate = document.getElementById('gate');
    if (!gate) return;
    var g = gateInfo();
    gate.className = 'banner' + (g.ok ? ' ok' : '');
    gate.textContent = '回归门（Tier A ' + g.tierA.required + '/' + g.tierA.total
      + ' + Tier B ' + g.tierB.required + '/' + g.tierB.total + '）：'
      + g.tierA.pass + '/' + g.tierA.total + ' + ' + g.tierB.pass + '/' + g.tierB.total
      + ' → ' + (g.ok ? 'PASS（允许合入）' : 'FAIL（回滚当阶段）');
  }

  function refresh() {
    renderCards();
    renderGate();
    if (tasks) tasks.forEach(function (t) {
      var tr = document.querySelector('tr[data-id="' + t.id + '"]');
      if (tr) applyRowClass(tr, t.id);
    });
  }

  function buildReport() {
    var t = totals();
    var rows = (tasks || []).map(function (task) {
      var s = state[task.id];
      return {
        id: task.id, tier: task.tier, category: task.category, title: task.title,
        status: s.status, tokens: Number(s.tokens) || 0, cost: Number(s.cost) || 0, turns: Number(s.turns) || 0,
      };
    });
    return {
      generatedAt: new Date().toISOString(),
      skeleton: 'one-agent/eval Phase D',
      bundle: 'tests/fixtures/legacy-index/index-6b43af336f.js',
      gate: gateInfo(),
      totals: { total: t.total, pass: t.pass, fail: t.fail, pending: t.pending, tokens: t.tokens, cost: t.cost, turns: t.turns },
      results: rows,
    };
  }

  // Apply a runner-produced report (eval/runner.mjs) to the page state.
  function loadReport(report) {
    if (!report || !Array.isArray(report.results) || !tasks) return false;
    var byId = Object.create(null);
    report.results.forEach(function (row) { byId[row.id] = row; });
    tasks.forEach(function (t) {
      var row = byId[t.id];
      if (!row) return;
      state[t.id] = {
        status: row.status === 'pass' ? 'pass' : row.status === 'fail' ? 'fail' : 'pending',
        tokens: Number(row.tokens) || 0,
        cost: Number(row.cost) || 0,
        turns: Number(row.turns) || 0,
      };
    });
    if (report.mode) {
      var banner = document.getElementById('banner');
      if (banner) {
        banner.className = 'banner ok';
        banner.textContent = '已载入报告：mode=' + report.mode + ' · pass '
          + (report.totals ? report.totals.pass : '?') + '/' + (report.totals ? report.totals.total : '?');
      }
    }
    // Rebuild rows so the selects/inputs reflect the loaded state.
    if (tasks) {
      buildTable('tierA', tasks.filter(function (t) { return t.tier === 'A'; }));
      buildTable('tierB', tasks.filter(function (t) { return t.tier === 'B'; }));
    }
    refresh();
    return true;
  }

  function exportReport() {
    var report = buildReport();
    var json = JSON.stringify(report, null, 2);
    var blob = new Blob([json], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'eval-report-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    return report;
  }

  function randomize() {
    if (!tasks) return;
    tasks.forEach(function (t) {
      var isA = t.tier === 'A';
      var pass = Math.random() > (isA ? 0.35 : 0.5);
      state[t.id] = {
        status: pass ? 'pass' : 'fail',
        tokens: Math.floor(Math.random() * 8000) + 500,
        cost: Math.round((Math.random() * 0.06 + 0.001) * 10000) / 10000,
        turns: Math.floor(Math.random() * 8) + 1,
      };
      var tr = document.querySelector('tr[data-id="' + t.id + '"]');
      if (tr) {
        var sel = tr.querySelector('select');
        if (sel) sel.value = state[t.id].status;
        var nums = tr.querySelectorAll('input[type="number"]');
        if (nums[0]) nums[0].value = String(state[t.id].tokens);
        if (nums[1]) nums[1].value = String(state[t.id].cost);
        if (nums[2]) nums[2].value = String(state[t.id].turns);
      }
    });
    refresh();
  }

  function setAll(status) {
    if (!tasks) return;
    tasks.forEach(function (t) {
      state[t.id].status = status;
      var tr = document.querySelector('tr[data-id="' + t.id + '"]');
      if (tr) { var sel = tr.querySelector('select'); if (sel) sel.value = status; }
    });
    refresh();
  }

  function boot() {
    var banner = document.getElementById('banner');
    if (!tasks) {
      banner.className = 'banner';
      banner.textContent = '错误：未找到 window.EVAL_TASKS（tasks.js 未加载或格式错误）。';
      return;
    }
    initState();

    var listA = tasks.filter(function (t) { return t.tier === 'A'; });
    var listB = tasks.filter(function (t) { return t.tier === 'B'; });
    buildTable('tierA', listA);
    buildTable('tierB', listB);
    refresh();

    banner.className = 'banner ok';
    banner.textContent = 'EVAL SKELETON OK · 已加载 ' + tasks.length + ' 个任务（Tier A ' + listA.length + ' / Tier B ' + listB.length + '）。';

    document.getElementById('btn-export').addEventListener('click', exportReport);
    document.getElementById('btn-reset').addEventListener('click', function () {
      if (!tasks) return;
      tasks.forEach(function (t) { state[t.id] = { status: 'pending', tokens: 0, cost: 0, turns: 0 }; });
      // re-render rows fully to reset numeric inputs
      buildTable('tierA', listA); buildTable('tierB', listB); refresh();
    });
    document.getElementById('btn-demo').addEventListener('click', randomize);
    document.getElementById('btn-all-pass').addEventListener('click', function () { setAll('pass'); });

    var loadInput = document.getElementById('btn-load');
    if (loadInput) {
      loadInput.addEventListener('change', function () {
        var file = loadInput.files && loadInput.files[0];
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
          try {
            loadReport(JSON.parse(String(reader.result)));
          } catch (e) {
            var banner = document.getElementById('banner');
            banner.className = 'banner';
            banner.textContent = '载入报告失败：' + (e && e.message);
          }
        };
        reader.readAsText(file);
      });
    }

    // Programmatic hook for the Phase D runner.
    window.EvalHarness = {
      recordResult: function (id, r) {
        if (!state[id]) return false;
        state[id].status = r.status === 'pass' ? 'pass' : r.status === 'fail' ? 'fail' : state[id].status;
        if (r.tokens != null) state[id].tokens = Number(r.tokens) || 0;
        if (r.cost != null) state[id].cost = Number(r.cost) || 0;
        if (r.turns != null) state[id].turns = Number(r.turns) || 0;
        var tr = document.querySelector('tr[data-id="' + id + '"]');
        if (tr) {
          var sel = tr.querySelector('select'); if (sel) sel.value = state[id].status;
          var nums = tr.querySelectorAll('input[type="number"]');
          if (nums[0]) nums[0].value = String(state[id].tokens);
          if (nums[1]) nums[1].value = String(state[id].cost);
          if (nums[2]) nums[2].value = String(state[id].turns);
        }
        refresh();
        return true;
      },
      exportReport: exportReport,
      getReport: buildReport,
      loadReport: loadReport,
      gate: gateInfo,
    };

    // Self-test: proves the page built without throwing.
    try {
      var rep = buildReport();
      if (rep.totals.total !== tasks.length) throw new Error('total mismatch');
      console.log('EVAL SKELETON OK: ' + rep.totals.total + ' tasks, tiers OK');
    } catch (e) {
      banner.className = 'banner';
      banner.textContent = '初始化失败：' + (e && e.message);
      console.error(e);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();