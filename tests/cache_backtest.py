#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v27 缓存命中率 + 字段位置回测（测真实产物）

两件事：
  1) 从产物 JS 里原样抽取 __piCacheRate 函数，Node 里回放多组 usage 输入，
     断言修正后的命中率：格式感知分母、夹取 [0,100]、重复上报兜底。
     用独立于被测函数的 oracle 复算期望值。
  2) 静态校验 DOM 结构：#context-label 位于 .composer-caption（Enter 行），
     且已不在 .composer-send（按钮行）。

用法：
  python3 tests/cache_backtest.py --js tests/fixtures/legacy-index/index-3b8be6b8e3.js
"""
import argparse
import json
import subprocess
import re
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const JS_PATH = process.argv[2];
const src = fs.readFileSync(JS_PATH, 'utf8');
const start = src.indexOf('function __piCacheRate(');
if (start < 0) { console.error('MISSING __piCacheRate'); process.exit(2); }
let d = 0, end = -1;
for (let i = start; i < src.length; i++) {
  if (src[i] === '{') d++;
  else if (src[i] === '}') { d--; if (d === 0) { end = i + 1; break; } }
}
const fnSrc = src.slice(start, end);
const __piCacheRate = (new Function(fnSrc + '\nreturn __piCacheRate;'))();

// 独立 oracle：与被测函数不同写法，按相同规则复算
function oracle(m) {
  const u = m && m.usage; if (!u) return null;
  const p = x => (Number.isFinite(x) && x > 0 ? x : 0);
  const cr = p(u.cacheRead), cw = p(u.cacheWrite), inp = p(u.input);
  if (cr <= 0) return null;
  const f = String((m && m.api) || '').toLowerCase();
  let tot = (f === 'anthropic' || f === 'claude') ? inp + cr + cw : inp;
  if (cr >= tot) tot = inp + cr + cw;
  if (!(tot > 0)) return null;
  let pct = Math.round(cr / tot * 100);
  pct = pct < 0 ? 0 : (pct > 100 ? 100 : pct);
  return { pct, cr, total: tot, fmt: f };
}

const cases = [
  // name, message, expectPct or null
  ['anthropic 缓存为主(旧版会算 3775%)',
    {api:'anthropic', usage:{input:800, cacheRead:30200, cacheWrite:0}}, 97],
  ['anthropic 无缓存',
    {api:'anthropic', usage:{input:31000, cacheRead:0, cacheWrite:0}}, null],
  ['openai 正常缓存(input 已含缓存)',
    {api:'openai', usage:{input:31000, cacheRead:30200}}, 97],
  ['openai 重复上报假100%(cr==input) 兜底',
    {api:'openai', usage:{input:31000, cacheRead:31000}}, 50],
  ['openai cr>input 兜底',
    {api:'openai', usage:{input:1000, cacheRead:4000}}, 80],
  ['responses 格式',
    {api:'responses', usage:{input:31000, cacheRead:30200}}, 97],
  ['claude 别名 + cacheWrite',
    {api:'claude', usage:{input:1000, cacheRead:20000, cacheWrite:5000}}, 77],
  ['无 usage', {api:'openai'}, null],
  ['弹高到100上限',
    {api:'anthropic', usage:{input:1, cacheRead:99999}}, 100],
];

let pass = 0, fail = 0;
for (const [name, m, expect] of cases) {
  const got = __piCacheRate(m);
  const gotPct = got ? got.pct : null;
  const exp = oracle(m);
  const expPct = exp ? exp.pct : null;
  const ok = gotPct === expect && gotPct === expPct;
  console.log((ok ? 'PASS' : 'FAIL') + ' | ' + name + ' | got=' + gotPct + ' oracle=' + expPct + ' expect=' + expect);
  if (ok) pass++; else fail++;
}
console.log('RESULT ' + pass + '/' + (pass + fail));
process.exit(fail ? 1 : 0);
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    args = ap.parse_args()
    js = Path(args.js)
    src = js.read_text(encoding="utf-8")

    # Node 行为回测
    hf = Path("/tmp/cache_backtest_harness.js")
    hf.write_text(HARNESS, encoding="utf-8")
    r = subprocess.run(["node", str(hf), str(js.resolve())],
                       capture_output=True, text=True)
    print(r.stdout.strip())
    if r.returncode != 0:
        print(r.stderr.strip(), file=__import__("sys").stderr)
        print("[FAIL] 行为回测未通过", file=__import__("sys").stderr)
        return 1

    # 静态 DOM 位置校验
    static = {
        "context-label 在 caption(Enter 行)":
            '<span id="context-label" class="context-label"></span><span>Enter 发送' in src,
        "context-label 已移出 composer-send":
            '<div class="composer-send"><span id="context-label"' not in src,
        "旧式无夹取算法已移除": "(n.cacheRead / n.input)" not in src,
        "title 透出原始值": 'setAttribute("title"' in src,
    }
    ok = True
    for k, v in static.items():
        print(f"[{'PASS' if v else 'FAIL'}] {k}")
        ok = ok and v
    print("[OK] v27 缓存回测全部通过" if ok else "[FAIL] 静态校验失败")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
