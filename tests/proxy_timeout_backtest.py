#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v29 /api/proxy TTFB 超时 + 客户端断连取消 回测（测真实源码）

从 src/index.js 原样抽取 handleProxy / proxyTtfbTimeoutMs / sameOrigin /
jsonReply / forwardableHeaders，在 Node 里用可控 fetch / AbortSignal 回放：

  1) 正常上游：状态码/body/retry-after 透传，set-cookie 丢弃，signal 未被 abort；
  2) 上游迟迟不回头 → 1s 后 504，fetch 收到的 signal 被 abort（不悬挂）；
  3) 客户端先断连 → 立刻 499，上游 signal 被 abort（不空等）；
  4) 请求进来前已 abort → 直接 499，不发第二次请求；
  5) 响应头已到、body 慢于超时 → 仍完整读完（超时只覆盖 TTFB，不腰斩流式）；
  6) 网络错误 → 502，且只请求 1 次（不产生重复副作用）；
  7) 超时配置：默认 30s、非法值回落、下限 1s / 上限 120s 夹取。

另做静态校验：fetch 必须带 signal、计时器与 abort 监听必须清理。

用法：
  python3 tests/proxy_timeout_backtest.py --src src/index.js
"""
import argparse
import subprocess
import sys
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const SRC = fs.readFileSync(process.argv[2], 'utf8');

function cutFn(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) throw new Error('MISSING ' + signature);
  // 跳过参数里的默认值 {}，从函数体的第一个 { 开始配对
  const m = /\)\s*\{/.exec(src.slice(start));
  if (!m) throw new Error('MISSING BODY ' + signature);
  const bodyStart = start + m.index + m[0].length - 1;
  let d = 0;
  for (let i = bodyStart; i < src.length; i++) {
    if (src[i] === '{') d++;
    else if (src[i] === '}') { d--; if (d === 0) return src.slice(start, i + 1); }
  }
  throw new Error('UNTERMINATED ' + signature);
}
const pieces = {
  sameOrigin: cutFn(SRC, 'function sameOrigin('),
  jsonReply: cutFn(SRC, 'function jsonReply('),
  forwardableHeaders: cutFn(SRC, 'function forwardableHeaders('),
  proxyTtfbTimeoutMs: cutFn(SRC, 'function proxyTtfbTimeoutMs('),
  handleProxy: cutFn(SRC, 'async function handleProxy('),
};
const maxBodyLine = SRC.split('\n').find((l) => l.startsWith('var MAX_PROXY_BODY ='));
const timeoutDefaultLine = SRC.split('\n').find((l) => l.startsWith('var PROXY_TTFB_TIMEOUT_DEFAULT ='));
if (!maxBodyLine || !timeoutDefaultLine) throw new Error('MISSING proxy constants');

const safeUrl = (u) => { const x = new URL(u); return x.origin + x.pathname; };
const assertSafeUrl = (u) => {
  const x = new URL(u);
  if (x.protocol !== 'https:') throw new Error('仅允许 https');
  return x;
};

function build(fetchImpl) {
  return new Function('fetch', 'safeUrl', 'assertSafeUrl', `
    ${maxBodyLine}
    ${timeoutDefaultLine}
    ${pieces.sameOrigin}
    ${pieces.jsonReply}
    ${pieces.forwardableHeaders}
    ${pieces.proxyTtfbTimeoutMs}
    ${pieces.handleProxy}
    return { handleProxy, proxyTtfbTimeoutMs };
  `)(fetchImpl, safeUrl, assertSafeUrl);
}

function makeReq(body, signal) {
  return {
    url: 'https://local.test/api/proxy',
    headers: new Headers({ origin: 'https://local.test', 'content-type': 'application/json' }),
    signal,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}
function makeLogger() {
  const logs = [];
  const child = () => ({ spanId: 'span', parentSpanId: 'parent' });
  return {
    logs,
    child,
    info: (...a) => logs.push(['info', ...a]),
    warn: (...a) => logs.push(['warn', ...a]),
    error: (...a) => logs.push(['error', ...a]),
  };
}
const BODY = { url: 'https://upstream.test/v1/chat/completions', headers: { 'X-Test': '1' }, body: { model: 'x' } };

let pass = 0, fail = 0;
function chk(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : ''));
  cond ? pass++ : fail++;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  // 1) 正常上游
  {
    let calls = 0, gotSignal = null, gotInit = null;
    const fetchImpl = async (url, init) => {
      calls++; gotSignal = init.signal; gotInit = init;
      return new Response('hello', {
        status: 200,
        headers: { 'content-type': 'text/plain', 'retry-after': '3', 'x-request-id': 'r1', 'set-cookie': 'sid=secret' },
      });
    };
    const { handleProxy } = build(fetchImpl);
    const res = await handleProxy(makeReq(BODY), {}, makeLogger());
    const text = await res.text();
    chk('正常上游状态码透传', res.status === 200);
    chk('正常上游 body 透传', text === 'hello', text);
    chk('retry-after 透传', res.headers.get('retry-after') === '3');
    chk('x-request-id 透传', res.headers.get('x-request-id') === 'r1');
    chk('set-cookie 丢弃', res.headers.get('set-cookie') === null);
    chk('fetch 收到 AbortSignal', !!gotSignal && typeof gotSignal.aborted === 'boolean');
    chk('正常完成后 signal 未 abort', gotSignal && !gotSignal.aborted);
    chk('POST + content-type 自动补齐', gotInit.method === 'POST' && gotInit.headers.get('content-type') === 'application/json');
    chk('正常路径只请求 1 次', calls === 1, 'calls=' + calls);
  }

  // 2) 上游 TTFB 超时
  {
    let calls = 0, gotSignal = null;
    const fetchImpl = (url, init) => new Promise((resolve, reject) => {
      calls++; gotSignal = init.signal;
      init.signal.addEventListener('abort', () => {
        const e = new Error('aborted by timeout');
        e.name = 'AbortError';
        reject(e);
      }, { once: true });
    });
    const { handleProxy } = build(fetchImpl);
    const t0 = Date.now();
    const res = await handleProxy(makeReq(BODY), { PROXY_TTFB_TIMEOUT_MS: '1000' }, makeLogger());
    const ms = Date.now() - t0;
    const j = JSON.parse(await res.text());
    chk('上游卡住 → 504', res.status === 504, 'status=' + res.status + ' ms=' + ms);
    chk('超时耗时贴近配置(1s)', ms >= 950 && ms < 1800, 'ms=' + ms);
    chk('超时后上游 signal 被 abort', gotSignal && gotSignal.aborted === true);
    chk('504 给出可读原因', /upstream timeout after 1000ms/.test(j.error.message), j.error.message);
    chk('超时不重试(避免重复请求)', calls === 1, 'calls=' + calls);
  }

  // 3) 客户端断连
  {
    let gotSignal = null, calls = 0;
    const fetchImpl = (url, init) => new Promise((resolve, reject) => {
      calls++; gotSignal = init.signal;
      init.signal.addEventListener('abort', () => {
        const e = new Error('client gone');
        e.name = 'AbortError';
        reject(e);
      }, { once: true });
    });
    const { handleProxy } = build(fetchImpl);
    const client = new AbortController();
    const p = handleProxy(makeReq(BODY, client.signal), { PROXY_TTFB_TIMEOUT_MS: '5000' }, makeLogger());
    setTimeout(() => client.abort(new Error('user stop')), 60);
    const t0 = Date.now();
    const res = await p;
    const ms = Date.now() - t0;
    const j = JSON.parse(await res.text());
    chk('客户端断连 → 499', res.status === 499, 'status=' + res.status + ' ms=' + ms);
    chk('客户端断连不空等超时', ms < 900, 'ms=' + ms);
    chk('客户端断连向上游传播 abort', gotSignal && gotSignal.aborted === true);
    chk('499 原因可读', j.error.message === 'client closed request', j.error.message);
    chk('断连不重试', calls === 1, 'calls=' + calls);
  }

  // 4) 请求进来前已 abort
  {
    let calls = 0;
    const fetchImpl = async (url, init) => {
      calls++;
      if (init.signal.aborted) { const e = new Error('already aborted'); e.name = 'AbortError'; throw e; }
      return new Response('should-not-happen');
    };
    const { handleProxy } = build(fetchImpl);
    const client = new AbortController();
    client.abort();
    const res = await handleProxy(makeReq(BODY, client.signal), { PROXY_TTFB_TIMEOUT_MS: '5000' }, makeLogger());
    chk('预中止请求 → 499', res.status === 499, 'status=' + res.status);
    chk('预中止也会走到上游一次即止', calls === 1, 'calls=' + calls);
  }

  // 5) 响应头已到、body 慢于超时：不得腰斩流式输出
  {
    let gotSignal = null;
    const fetchImpl = async (url, init) => {
      gotSignal = init.signal;
      const stream = new ReadableStream({
        start(c) {
          setTimeout(() => {
            c.enqueue(new TextEncoder().encode('late-but-ok'));
            c.close();
          }, 1200);
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
    };
    const { handleProxy } = build(fetchImpl);
    const t0 = Date.now();
    const res = await handleProxy(makeReq(BODY), { PROXY_TTFB_TIMEOUT_MS: '1000' }, makeLogger());
    const body = await res.text();
    const ms = Date.now() - t0;
    chk('TTFB 后 body 不受 1s 墙钟限制', body === 'late-but-ok' && ms >= 1150, 'ms=' + ms + ' body=' + body);
    chk('TTFB 后上游 signal 未被 abort', gotSignal && gotSignal.aborted === false);
  }

  // 6) 网络错误不重试
  {
    let calls = 0;
    const fetchImpl = async () => { calls++; throw new TypeError('fetch failed'); };
    const { handleProxy } = build(fetchImpl);
    const res = await handleProxy(makeReq(BODY), {}, makeLogger());
    const j = JSON.parse(await res.text());
    chk('网络错误 → 502', res.status === 502, 'status=' + res.status);
    chk('网络错误文案保留原因', /upstream fetch failed: fetch failed/.test(j.error.message), j.error.message);
    chk('网络错误只请求 1 次', calls === 1, 'calls=' + calls);
  }

  // 7) 配置夹取
  {
    const { proxyTtfbTimeoutMs } = build(async () => new Response('x'));
    chk('缺省 30s', proxyTtfbTimeoutMs({}) === 30000, String(proxyTtfbTimeoutMs({})));
    chk('非法值回落 30s', proxyTtfbTimeoutMs({ PROXY_TTFB_TIMEOUT_MS: 'abc' }) === 30000);
    chk('0 回落 30s', proxyTtfbTimeoutMs({ PROXY_TTFB_TIMEOUT_MS: '0' }) === 30000);
    chk('过小夹到 1s', proxyTtfbTimeoutMs({ PROXY_TTFB_TIMEOUT_MS: '10' }) === 1000);
    chk('过大夹到 120s', proxyTtfbTimeoutMs({ PROXY_TTFB_TIMEOUT_MS: '999999' }) === 120000);
    chk('合法值原样生效', proxyTtfbTimeoutMs({ PROXY_TTFB_TIMEOUT_MS: '4500' }) === 4500);
  }

  console.log('RESULT ' + pass + '/' + (pass + fail));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(3); });
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="src/index.js")
    args = ap.parse_args()

    src_path = Path(args.src).resolve()
    src = src_path.read_text(encoding="utf-8")

    harness = Path("/tmp/proxy_timeout_backtest_harness.js")
    harness.write_text(HARNESS, encoding="utf-8")
    r = subprocess.run(["node", str(harness), str(src_path)], capture_output=True, text=True)
    print(r.stdout.strip())
    if r.returncode != 0:
        print(r.stderr.strip(), file=sys.stderr)
        print("[FAIL] 行为回测未通过", file=sys.stderr)
        return 1

    static = {
        "fetch 显式携带 AbortSignal": "signal: ctl.signal" in src,
        "TTFB 计时器存在": "setTimeout(() => { timedOut = true; ctl.abort(); }, ttfbMs)" in src,
        "响应头到达后清计时器": "clearTimeout(timer)" in src,
        "客户端 abort 监听会移除": 'removeEventListener("abort", onClientAbort)' in src,
        "超时/断连分别返回 504/499": "clientAborted ? 499 : timedOut ? 504 : 502" in src,
        "超时配置项存在": "PROXY_TTFB_TIMEOUT_MS" in src,
        "流式 body 未被缓冲": "new Response(upstream.body" in src,
    }
    print("=== 静态校验 ===")
    ok = True
    for k, v in static.items():
        print(f"[{'PASS' if v else 'FAIL'}] {k}")
        ok = ok and v
    print("[OK] v29 proxy 超时/取消回测全部通过" if ok else "[FAIL] 静态校验失败")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
