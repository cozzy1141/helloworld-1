#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""OA-P1 redo 回测：事件面 A1-A18 / compat B1-B12 / usage C1-C13 / 静态 D1-D14。

真实产物 + 真实 HookBus/compat/usage 运行时（Node vm 中直接执行 bundle 里的
P1 注入块），外加 provider JSON 深比较与静态接线门禁。共 57 项。

用法：
  python3 tests/p1_events_compat_usage_backtest.py \
      --js tests/fixtures/legacy-index/index-9d9cfceffd.js \
      --compat public/assets/providers/compat
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

HARNESS = r'''
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const JS = process.argv[1];
const COMPAT = process.argv[2];
const PIDATA = process.argv[3];
const src = fs.readFileSync(JS, 'utf8');
const results = [];
function check(id, ok, detail) { results.push({ id: id, pass: !!ok, detail: String(detail || '').slice(0, 500) }); }
function between(a, b) { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error('marker missing: ' + a); return src.slice(i, j); }

// ── 从真实产物抽出三段代码（不做 mock / 重写） ──
const hookSrc = between('const __piHookBus = (() => {', '// __PI_P1_BEGIN: event plane');
const eventSrc = between('// __PI_P1_BEGIN: event plane', '// __PI_P1_END: event plane');
const usageSrc = between('// __PI_P1_BEGIN: usage + provider compat', '// __PI_P1_END: usage + provider compat');
const PRE = `
function __piV49Warn(){}
function __piToolBudgetV45(){ return { instant: false }; }
function __hbTruncate(s,n){ return String(s||'').slice(0,n); }
function __piUsageIsAnthropic(msg){ return String((msg&&msg.provider)||'').toLowerCase()==='anthropic'; }
function __piUsageNum(x){ return Number.isFinite(x)&&x>0?x:0; }
const window = globalThis.window || (globalThis.window = {});
`;
const EXPOSE = `
return { bus: __piHookBus, P: __PI_P1_POINTS, EVENTS: __PI_P1_EVENTS,
  LEGACY: __PI_LEGACY_POINTS, ADAPTERS: __piHookBus.ADAPTERS,
  compat: __piProviderCompat, apply: __piApplyProviderCompat,
  toPi: __piUsageToPi, fromPi: __piUsageFromPi, combine: __piUsageCombine,
  group: __piUsageGroup, totals: __piUsageTotalsPi, entry: __piUsageEntry, cost: __piUsagePiCost,
  dispatch: __piP1DispatchEvent, decide: __piP1Decide, emit: __piP1Emit, has: has };
`;
const M = new Function(PRE + hookSrc + eventSrc + usageSrc + EXPOSE)();
const { bus, P, EVENTS, LEGACY, ADAPTERS } = M;

function reg(id, hooks) {
  return bus.register({ id: id, apiVersion: bus.API, enabled: true, trusted: true, state: {}, hooks: hooks });
}
function usePatch(name) {
  bus._internals.USE[name] = (ctx, st, o) => (o && o.patch) || {};
  return name;
}
const UP = usePatch('p1-test-patch');
function h(point, patch, priority, extra) {
  return Object.assign({ point: point, use: UP, priority: priority || 10,
    caps: { writes: P[point].writes }, opts: { patch: patch } }, extra || {});
}

(async () => {
  // ── A 事件面 18 项 ──
  const EXPECT_EVENTS = ['project_trust','resources_discover','mcp_servers_change','session_start','session_info_changed','session_before_switch','session_before_fork','session_before_compact','session_compact','session_compact_failed','session_shutdown','session_before_tree','session_tree','context','context_with_system','before_provider_request','before_provider_headers','after_provider_response','provider_stream_event','before_agent_start','agent_start','agent_end','agent_before_settle','agent_settled','ui_prompt_start','ui_prompt_end','turn_start','turn_end','message_start','message_update','message_end','tool_execution_start','tool_execution_update','tool_execution_end','model_select','thinking_level_select','user_bash','input','tool_call','tool_result','cache_warming_decision'];
  check('A1', EVENTS.length === 41 && EXPECT_EVENTS.every((e) => EVENTS.includes(e)), '41 events: ' + EVENTS.length);
  const EXPECT_LEGACY = ['transformContext','convertToLlm','onPayload','onResponse','onProviderStreamEvent','onEvent','onCompact','prepareRequest','prepareNextTurn','prepareNextTurnWithContext','getSteeringMessages','getFollowUpMessages','beforeToolCall','getApiKey','afterToolCall','finishTurn','streamFn'];
  check('A2', Object.keys(LEGACY).length === 17 && EXPECT_LEGACY.every((e) => LEGACY[e]) && !bus.POINTS.transformContext, 'legacy 17, POINTS 已切到 41');
  check('A3', Object.keys(ADAPTERS).length === 58 && EXPECT_LEGACY.every((e) => !!ADAPTERS[e]) && EVENTS.every((e) => !!ADAPTERS[e]), 'adapters 41+17=' + Object.keys(ADAPTERS).length);
  const kinds = Object.values(P).reduce((a,d)=>(a[d.kind]=(a[d.kind]||0)+1,a),{});
  check('A4', kinds.Decide === 13 && kinds.Waterfall === 6 && kinds.Observe === 21 && kinds.Bail === 1, JSON.stringify(kinds));
  check('A5', Object.values(P).every((d) => ['warn','fallback'].includes(d.onError) && Array.isArray(d.writes) && d.writes.length > 0), 'kind/onError/writes 齐全');
  check('A6', M.has('context') === false && bus.stats().points === 41 && bus.stats().legacyPoints === 17 && bus.stats().adapters === 58, JSON.stringify(bus.stats()));

  const empty = await bus.run('context', { messages: ['x'] });
  check('A7', empty.skipped === 'no_handlers' && empty.trace.length === 0 && empty.patches.length === 0 && empty.control === 'continue', 'zero-handler 快返回 ' + empty.skipped);

  reg('a-decide', [h('session_before_switch', { cancel: true }, 10)]);
  const dec = await bus.run('session_before_switch', { reason: 'new', targetId: 's2' });
  const decOut = await M.decide('session_before_switch', { reason: 'new' });
  check('A8', dec.result.cancel === true && decOut.cancelled === true && decOut.control === 'decide', 'Decide cancel 回写');
  bus.unregister('a-decide');

  reg('a-bail-1', [h('tool_call', { block: false }, 1)]);
  reg('a-bail-2', [h('tool_call', { block: true, reason: 'stop' }, 20)]);
  const bail = await bus.run('tool_call', { toolCall: { name: 'bash' } });
  check('A9', bail.control === 'bail' && bail.result.reason === 'stop' && bail.trace.length === 2, 'Bail 优先级 ' + bail.control);
  bus.unregister('a-bail-1'); bus.unregister('a-bail-2');

  reg('a-wf-1', [h('context', { messages: ['low'] }, 20)]);
  reg('a-wf-2', [h('context', { messages: ['high'] }, 10)]);
  const wf = await bus.run('context', { messages: ['orig'] });
  check('A10', wf.kind === 'Waterfall' && wf.patches.length === 2 && wf.ctx.messages[0] === 'low', 'Waterfall 叠加 ' + JSON.stringify(wf.ctx.messages));
  bus.unregister('a-wf-1'); bus.unregister('a-wf-2');

  reg('a-obs', [h('agent_start', { observed: 'ok' }, 10)]);
  const obs = await bus.run('agent_start', { agent: {} });
  check('A11', obs.kind === 'Observe' && obs.observed.length === 1 && obs.result.observed === undefined && !('messages' in obs.ctx), 'Observe 只读');
  bus.unregister('a-obs');

  const CORE = ['agent_start','agent_end','turn_start','turn_end','message_start','message_update','message_end','tool_execution_start','tool_execution_update','tool_execution_end'];
  check('A12', src.includes('const __PI_P1_CORE = {') && CORE.every((e) => new RegExp('\\b' + e + ':\\s*"' + e + '"').test(src.slice(src.indexOf('const __PI_P1_CORE = {'), src.indexOf('async function __piP1DispatchEvent')))), 'core 10 事件映射');

  reg('a-msg', [h('message_end', { message: { role: 'assistant', content: 'rewritten' } }, 10)]);
  const evt1 = { type: 'message_end', message: { role: 'assistant', content: 'original' } };
  await M.dispatch(evt1, { runSessionId: 's1' });
  check('A13', evt1.message.content === 'rewritten', 'message_end 回写 ' + evt1.message.content);
  bus.unregister('a-msg');

  reg('a-turn', [h('turn_end', { action: 'end' }, 10)]);
  const evt2 = { type: 'turn_end', messages: [] };
  await M.dispatch(evt2, { runSessionId: 's1' });
  check('A14', evt2.__hookAction === 'end', 'turn_end 决策 ' + evt2.__hookAction);
  bus.unregister('a-turn');

  reg('a-settle-1', [h('agent_before_settle', { entries: ['e1','e2'], action: 'continue' }, 10)]);
  reg('a-settle-2', [h('agent_settled', { observed: 'settled' }, 10)]);
  const evt3 = { type: 'agent_end', messages: ['old'] };
  await M.dispatch(evt3, { runSessionId: 's1', stopped: false });
  check('A15', evt3.messages.length === 2 && evt3.__hookAction === 'continue', 'agent_end → before_settle → settled');
  bus.unregister('a-settle-1'); bus.unregister('a-settle-2');

  check('A16', ['startup|startup','new|"new"','resume|"resume"','fork|"fork"'].every((x) => src.includes(x.split('|')[1])) &&
    src.includes('await Jn(fork.id, "fork", t.id)') && src.includes('await Jn(clone.id, "new", t.id)') &&
    src.includes('__piP1Emit("session_start"') && !src.includes('await Jn(fork.id);'), 'session_start 四原因 / fork+clone 各一次');
  check('A17', src.includes('e === "auto" ? "threshold" : e') && src.includes('session_before_compact') &&
    src.includes('session_compact_failed') && src.includes('willRetry: !!n') && src.includes('customInstructions: null'), 'compact reason/字段映射');
  const merged = ADAPTERS.before_provider_headers.denorm({ Authorization: 'old', 'X-A': '1' },
    { patches: [{}], ctx: { headers: { Authorization: null, 'X-B': '2' } } });
  check('A18', !('Authorization' in merged) && merged['X-A'] === '1' && merged['X-B'] === '2' &&
    src.includes('__p1wa === "stop"') && src.includes("d.body.prompt_cache_key = String(t.sessionId || \"warm\")"), 'header null 删除 + cache warming key');

  // ── B compat 12 项 ──
  const cd = path.join(COMPAT);
  const idx = JSON.parse(fs.readFileSync(path.join(cd, 'index.json'), 'utf8'));
  const emb = JSON.parse(fs.readFileSync(path.join(cd, 'embedded.json'), 'utf8'));
  const files = fs.readdirSync(cd).filter((f) => f.endsWith('.json'));
  check('B1', files.length === 45 && Object.keys(idx.files).length === 44, '43 provider + index + embedded = ' + files.length);
  const idxOk = Object.keys(idx.files).every((f) => {
    const b = fs.readFileSync(path.join(cd, f));
    return idx.files[f].bytes === b.length && idx.files[f].sha256 === crypto.createHash('sha256').update(b).digest('hex');
  });
  check('B2', idxOk, 'index.json 字节数/sha256 校验');
  check('B3', emb.stats.providers === 43 && emb.stats.models === 1851 && emb.stats.compat === 1549 &&
    emb.stats.apis === 14 && emb.stats.hosts === 40 && emb.source === '@earendil-works/pi-ai@1.6.1', JSON.stringify(emb.stats));
  let deepOk = true, deepN = 0;
  for (const f of files) {
    if (f === 'index.json' || f === 'embedded.json') continue;
    const up = path.join(PIDATA, f);
    if (!fs.existsSync(up)) { deepOk = false; continue; }
    const norm = (o) => JSON.stringify(o, Object.keys(o).sort());
    const canon = function walk(o) { if (Array.isArray(o)) return o.map(walk); if (o && typeof o === 'object') { const r = {}; for (const k of Object.keys(o).sort()) r[k] = walk(o[k]); return r; } return o; };
    if (norm(canon(JSON.parse(fs.readFileSync(path.join(cd, f), 'utf8')))) !== norm(canon(JSON.parse(fs.readFileSync(up, 'utf8'))))) deepOk = false;
    deepN++;
  }
  check('B4', deepOk && deepN === 43, '43 provider JSON 与 pi-ai 1.6.1 深比较 (' + deepN + ')');
  check('B5', Object.keys(emb.providers).length === 43 && emb.providers.deepseek['openai-completions'].defaults.thinkingFormat === 'deepseek' && emb.providers.openai['openai-responses'].defaults.supportsStrictMode === true, '按 mode 的 compat defaults');
  const mo = emb.providers.moonshotai['openai-completions'];
  check('B6', mo.overrides['chat:kimi-k3'] && mo.overrides['chat:kimi-k3'].supportsReasoningEffort === true && mo.defaults.supportsReasoningEffort === false, '模型 override 与默认值差异');
  check('B7', Object.values(emb.providers).every((pv) => Object.values(pv).every((e) => JSON.stringify(e.known) === JSON.stringify(e.known.slice().sort()))), 'known 模型清单有序');
  const byId = M.compat({ providerId: 'deepseek', format: 'openai-completions', model: 'chat:deepseek-flash' });
  check('B8', byId.used && byId.source === 'providerId' && byId.api === 'openai-completions' && byId.compat.thinkingFormat === 'deepseek', 'providerId 优先');
  const byHost = M.compat({ baseUrl: 'https://api.deepseek.com/v1', format: 'openai-completions' });
  check('B9', byHost.used && byHost.source === 'baseUrl' && byHost.provider === 'deepseek', 'baseUrl host 推断 ' + byHost.provider);
  const byModel = M.compat({ model: 'chat:kimi-k3', format: 'openai-completions' });
  check('B10', byModel.used && byModel.source === 'modelId' && byModel.known, 'modelId 兜底 ' + byModel.provider);
  const unsupported = { body: { a: 1 }, headers: {} };
  check('B11', M.apply(unsupported, { format: 'mistral-conversations', providerId: 'mistral' }, []) === unsupported && M.apply(null, { format: 'openai-completions' }, []) === null, '非 3 API / 空请求安全 fallback');
  const req = { url: 'https://api.deepseek.com/chat/completions', headers: {}, body: { max_tokens: 100, store: true, temperature: 0.5, messages: [{ role: 'developer', content: 'sys' }, { role: 'assistant', content: '' }] } };
  const applied = M.apply(req, { providerId: 'deepseek', format: 'openai-completions', model: 'chat:deepseek-flash', sessionId: 'sess-1' }, req.body.messages);
  check('B12', applied.body.max_tokens === 100 && !('store' in applied.body) && applied.body.messages[0].role === 'system' &&
    applied.body.messages[1].reasoning_content === '' && applied.body.temperature === 0.5 && applied !== req && req.body.store === true,
    'compat 字段应用：maxTokens/store/developer/reasoning，输入不可变');

  // ── C usage 13 项 ──
  window.__piPricing = { claude: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
  const cmsg = { provider: 'anthropic', model: 'claude' };
  const u1 = { input: 1000, output: 200, cacheRead: 300, cacheWrite: 50, cacheWrite1h: 100, totalTokens: 1550, providerCost: 0.0123 };
  const pi1 = M.toPi(u1, cmsg);
  check('C1', pi1.cost && ['input','output','cacheRead','cacheWrite','total','totalFromProvider'].every((k) => k in pi1.cost), 'nested cost ' + JSON.stringify(pi1.cost));
  check('C2', src.includes('u.cost = c.known ? c.total : 0') && src.includes('costKnown: !0') &&
    src.includes('out.cost += u.cost'), 'v39/v40/v41/v42 扁平 cost:number 保留');
  check('C3', pi1.cost.total === 0.0123 && pi1.cost.totalFromProvider === true &&
    src.includes('u.costDetail = __p1Cost') && src.includes('u.totalFromProvider = __p1Cost.totalFromProvider'), 'costDetail + totalFromProvider（providerCost 优先）');
  check('C4', M.cost(cmsg, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 100, providerCost: undefined }).cacheWrite1h > 0 &&
    src.includes('ephemeral_1h_input_tokens'), 'cacheWrite1h 归一化');
  check('C5', src.indexOf('u.providerCost = __piP1ProviderCost') < src.indexOf('__p1Cost.totalFromProvider') &&
    src.indexOf('u.costDetail = __p1Cost') < src.indexOf('u.totalFromProvider = __p1Cost.totalFromProvider'), 'settle 顺序：providerCost → totalFromProvider');
  check('C6', src.includes('u.totalTokens = n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite)'), 'totalTokens 四项求和');
  const comb = M.combine([{ input: 10, output: 2, costDetail: { total: 0.1 }, totalFromProvider: true }, { input: 5, output: 1, costDetail: { total: 0.2 }, totalFromProvider: false }]);
  check('C7', comb.totalFromProvider === false && comb.input === 15 && comb.output === 3 && Math.abs(comb.cost - 0.3) < 1e-9, 'combine AND 语义 ' + comb.totalFromProvider);
  check('C8', comb.totalTokens === 18 && M.combine([]).totalFromProvider === true && M.combine([{ input: 3 }]).totalTokens === 3, 'combine sum/empty ' + comb.totalTokens);
  const grp = M.group([
    { message: { role: 'assistant', provider: 'openai', model: 'gpt-x' }, usage: { input: 10 } },
    { message: { role: 'toolResult' }, usage: { input: 2 } },
    { message: { type: 'compaction' }, usage: { input: 3 } },
  ]);
  check('C9', Object.keys(grp).sort().join(',') === 'Tools,openai/gpt-x,summaries', 'provider/model + Tools/summaries 分桶 ' + Object.keys(grp));
  const totals = M.totals([{ usage: { input: 10, totalFromProvider: true } }, { usage: { input: 5, totalFromProvider: false } }]);
  check('C10', totals.byGroup.Tools.totalFromProvider === false && totals.all.totalFromProvider === false && totals.all.input === 15, 'totalsPi byGroup/all AND');
  const back = M.fromPi({ input: 4, output: 2, totalTokens: 6, cost: { total: 0.5, totalFromProvider: true } });
  check('C11', back.providerCost === 0.5 && back.costDetail.total === 0.5 && M.entry({ kind: 'usage', provider: 'p', model: 'm' }).provider === 'p', 'fromPi / entry');
  const h1 = M.cost(cmsg, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 1000 });
  check('C12', Math.abs(h1.cacheWrite1h - (1000 * 3 * 2 / 1e6)) < 1e-9, 'Anthropic 1h cacheWrite 按 2× input ' + h1.cacheWrite1h);
  check('C13', ['toPi','fromPi','combine','group','totals','entry','cost'].every((k) => typeof window.__piUsageP1[k] === 'function') && typeof window.__piProviderCompatP1 === 'function', 'window.__piUsageP1 / __piProviderCompatP1 暴露');

  // ── D 静态接线与不变量 14 项 ──
  check('D1', fs.existsSync('tests/fixtures/legacy-index/index-6b43af336f.js') && src.includes('__piV49DoFork') && src.includes('__piUsageLedgerV39') && src.includes('__piBudgetGuardV40') && !src.includes('index-0b8c7508f5.js'), 'P0 基线标记保留');
  check('D2', crypto.createHash('sha256').update(src).digest('hex').slice(0,10) === path.basename(JS).replace('index-','').replace('.js',''), 'bundle 文件名 = sha256 前 10 位');
  check('D3', !/\d{13}/.test(eventSrc + usageSrc) && !/Math\.random/.test(eventSrc + usageSrc) && !/generatedAt/.test(usageSrc), '无时间戳/随机源（确定性）');
  check('D4', src.includes('async processEvents(e) {\n    await __piP1DispatchEvent(e, this);') && src.includes('static::零扩展快返回锚点') === false && src.includes('no_handlers'), 'agent core 10 事件桥接 + 零 handler 快路径');
  check('D5', src.includes('const d = ss(t, e, n, s, i),\n      u = await __piP1Provider(d, t, i, r);') && src.includes('async function __piP1Provider('), 'v40 B9 静态锚点 + P1 请求包装');
  check('D6', src.includes('await __piP1Run("before_provider_headers"') && src.includes('delete __nh[__k]') && src.includes('d.headers = __nh'), 'before_provider_headers 合并/删除接线');
  check('D7', src.includes('cache_warming_decision') && src.includes('__p1wa === "warm"') && src.includes('__p1wa === "stop"'), 'cache warming 决策/键接线');
  check('D8', src.includes('await Jn(t.id, "new")') && src.includes('await Jn(fork.id, "fork", t.id)') && src.includes('session_before_fork') && src.includes('session_before_switch'), 'switch/fork/clone reason 接线');
  check('D9', (src.match(/__piP1Emit\("session_start"/g) || []).length === 2 && !src.includes('await Jn(fork.id);') && !src.includes('await Jn(clone.id);'), 'session_start 只发一次（startup + switch 两处入口）');
  check('D10', src.includes('__p1reason = e === "auto" ? "threshold" : e') && src.includes('await __piP1Emit("session_compact"') && src.includes('await __piP1Emit("session_compact_failed"'), 'compact 三事件接线');
  check('D11', src.includes('await __piP1Run("tool_call"') && src.includes('await __piP1Run("tool_result"'), 'tool_call/tool_result 接线');
  check('D12', src.includes('__piP1Emit("ui_prompt_start"') && src.includes('__piP1Emit("ui_prompt_end"'), 'ui_prompt 接线');
  check('D13', src.includes('await __piP1Run("context",') && src.includes('await __piP1Run("context_with_system"') && src.includes('await __piP1Run("before_provider_request",'), 'context/provider 瀑布接线');
  check('D14', src.includes('__piHookBusNotifyMcpChange') && src.includes('__piHookBusSelectThinkingLevel') && src.includes('agent_before_settle') && src.includes('agent_settled') && src.includes('provider_stream_event'), 'MCP/thinking 宿主 API + settle 事件静态存在');

  process.stdout.write(JSON.stringify(results));
})().catch((e) => {
  process.stdout.write(JSON.stringify([{ id: 'FATAL', pass: false, detail: String(e && e.stack || e) }]));
  process.exit(2);
});
'''


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--compat", default="public/assets/providers/compat")
    ap.add_argument("--pi-data", default="node_modules/@earendil-works/pi-ai/dist/providers/data")
    args = ap.parse_args()

    p = subprocess.run(
        ["node", "-e", HARNESS, args.js, args.compat, args.pi_data],
        capture_output=True, text=True, timeout=300,
    )
    try:
        results = json.loads(p.stdout.strip().splitlines()[-1])
    except Exception:
        print("[FATAL] " + (p.stderr or p.stdout)[-2000:])
        return 2

    passed = sum(1 for r in results if r["pass"])
    for r in results:
        print(f"[{'PASS' if r['pass'] else 'FAIL'}] {r['id']} {r['detail']}")
    print(f"\n{passed}/{len(results)} PASS")
    return 0 if len(results) == 57 and passed == 57 else 1


if __name__ == "__main__":
    raise SystemExit(main())
