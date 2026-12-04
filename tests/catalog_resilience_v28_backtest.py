#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v28 catalog 韧性加载回测（测真实产物）

从产物 JS 原样抽取 catalog 加载器（__piCatUrl / __piCatAbs / __piParseCatalog /
__piLoadCatalog / oc 及 \$s、ey 状态），在 Node 里用可控的 fetch / import 桩回放：

  1) fetch 首次成功 → 返回目录、\$s 缓存、二次 oc() 不再拉取；
  2) fetch 首次瞬断、第二次成功 → 恢复（验证 cache-bust 重试）；
  3) fetch 全失败但动态 import 成功 → 回退路径生效，且不抛未捕获异常；
  4) fetch + import 全失败 → 返回 null（不抛），ey 被清空 → 下次调用重试成功；
  5) 旧实现缺陷负向对照：ey??= 记忆化 rejected promise 会导致永久失败（证实修复必要性）。

另做静态校验：旧永久缓存模式已移除、fetch 主路径与 cache-bust 存在、sy 守卫仍在。

用法：
  python3 tests/catalog_resilience_v28_backtest.py --js tests/fixtures/legacy-index/index-907c42b0c2.js
"""
import argparse
import subprocess
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const JS_PATH = process.argv[2];
const src = fs.readFileSync(JS_PATH, 'utf8');

// 抽取加载器源码片段（从 `let $s = null,` 到 `function oc(){...}` 结束）
const anchor = 'let $s = null,\n  ey = null;';
const start = src.indexOf(anchor);
if (start < 0) { console.error('MISSING loader anchor'); process.exit(2); }
const fnStart = src.indexOf('function oc()', start);
let d = 0, fnEnd = -1;
for (let i = fnStart; i < src.length; i++) {
  if (src[i] === '{') d++;
  else if (src[i] === '}') { d--; if (d === 0) { fnEnd = i + 1; break; } }
}
const loaderSrc = src.slice(start, fnEnd);

// 构造 >100 keys 的目录（真实产物有 2311，解析器要求 >100）
const _obj = { claude: [200000, 8192, 7, 'Claude'], gpt: [128000, 16384, 5, 'GPT'] };
for (let i = 0; i < 150; i++) _obj['m' + i] = [1000, 100, 1, 'M' + i];
const CATALOG = 'export const DATA = ' + JSON.stringify(_obj) + ';\n';
let pass = 0, fail = 0;
function chk(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : ''));
  cond ? pass++ : fail++;
}

// 关键：imp 是可替换的动态 import 桩；fetch 桩可注入。
// import.meta.url 在 new Function 里不可用，但 __piCatAbs 用 try/catch 兜底，故安全。
function makeRealm(fetchImpl, impImpl) {
  // 真实产物是 ES module，import.meta.url 合法；但这里在 new Function 中回放，
  // 需把它替换为普通字符串（__piCatAbs 的 try/catch 语义不受影响）。
  const injectable = loaderSrc
    .replace('await import(u)', 'await impFn(u)')
    .replace('import.meta.url', '"http://local.test/assets/index.js"');
  return new Function('fetchFn', 'impFn', 'Zg', `
    const fetch = fetchFn;
    ${injectable}
    return { oc, getState: () => ({ s: $s, ey }), parse: __piParseCatalog };
  `)(fetchImpl, impImpl, async (f) => await f());
}

(async () => {
  // 用例 1：fetch 首次成功 + 缓存
  {
    let calls = 0;
    const r = makeRealm(
      async () => { calls++; return { ok: true, text: async () => CATALOG }; },
      async () => { throw new Error('should not import'); }
    );
    const a = await r.oc();
    chk('fetch 成功返回目录', !!a && a.claude[0] === 200000, 'keys=' + (a ? Object.keys(a).length : 0));
    const b = await r.oc();
    chk('$s 缓存命中(不再拉取)', calls === 1 && b === a, 'fetchCalls=' + calls);
    chk('成功后 ey 被清空', r.getState().ey === null);
  }

  // 用例 2：fetch 首次瞬断、第二次成功（cache-bust 重试）
  {
    let calls = 0, urls = [];
    const r = makeRealm(
      async (u) => { calls++; urls.push(u); if (calls === 1) throw new Error('transient'); return { ok: true, text: async () => CATALOG }; },
      async () => { throw new Error('should not import'); }
    );
    const a = await r.oc();
    chk('fetch 瞬断后重试成功', !!a, 'calls=' + calls);
    chk('重试使用 cache-bust cb 参数', calls === 2 && /cb=/.test(urls[1]), urls[1] || '');
  }

  // 用例 3：fetch 全失败 → 动态 import 兜底成功
  {
    let impCalls = 0, impUrls = [];
    const parsed = JSON.parse(CATALOG.slice(CATALOG.indexOf('{'), CATALOG.lastIndexOf('}') + 1));
    const r = makeRealm(
      async () => { throw new Error('fetch down'); },
      async (u) => { impCalls++; impUrls.push(u); if (impCalls === 1) throw new Error('first import transient'); return { DATA: parsed }; }
    );
    const a = await r.oc();
    chk('fetch 全失败 → import 兜底成功', !!a && !!a.gpt, 'impCalls=' + impCalls);
    chk('import 兜底瞬断后重试带 cache-bust r 参数', impCalls === 2 && /r=/.test(impUrls[1]), (impUrls[1] || '') + ' impCalls=' + impCalls);
  }

  // 用例 4：全失败 → 返回 null、不抛、ey 清空、下次重试成功
  {
    let phase = 0, fetchCalls = 0;
    const r = makeRealm(
      async () => {
        fetchCalls++;
        if (phase === 0) throw new Error('all down');
        return { ok: true, text: async () => CATALOG };
      },
      async () => { throw new Error('import down'); }
    );
    const a = await r.oc();
    chk('全失败返回 null 且不抛', a === null, 'fetchCalls=' + fetchCalls);
    chk('全失败后 ey 清空(可重试)', r.getState().ey === null && r.getState().s === null);
    phase = 1;
    const b = await r.oc();
    chk('后续调用重试成功(旧实现会永久失败)', !!b && !!b.claude, 'fetchCalls=' + fetchCalls);
  }

  // 用例 5：独立 oracle —— 证实旧 ey??= 模式会永久缓存 rejected promise
  {
    let calls = 0;
    let ey = null, $s = null;
    function oldOc() {
      return (ey ??= (async () => { calls++; throw new Error('boom'); })());
    }
    await oldOc().catch(() => {});
    await oldOc().catch(() => {});
    chk('负向对照: 旧实现仅尝试 1 次(永久缓存失败)', calls === 1, 'calls=' + calls);
  }

  console.log('RESULT ' + pass + '/' + (pass + fail));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(3); });
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    args = ap.parse_args()

    js = Path(args.js)
    s = js.read_text(encoding="utf-8")

    static = {
        "旧永久缓存模式已移除": "(ey ??= (async" not in s,
        "裸 import 固定 URL 已移除": 'import("./catalog-data-v3.js?v=085b779a")' not in s,
        "fetch 主路径存在": 'fetch(u, { cache: "no-store" })' in s,
        "解析函数存在": "function __piParseCatalog(txt)" in s,
        "cache-bust cb/r 存在": '"&cb=" + Date.now()' in s and '"&r=" + Date.now()' in s,
        "import 兜底保留": "await import(u)" in s,
        "sy 空目录守卫仍在": "if (!$s) return;" in s,
    }
    print("=== 静态校验 ===")
    sc_ok = True
    for k, v in static.items():
        print(("PASS" if v else "FAIL") + " | " + k)
        sc_ok = sc_ok and v

    print("\n=== 行为回放（Node） ===")
    hf = Path("/tmp/catalog_resilience_v28_harness.js")
    hf.write_text(HARNESS, encoding="utf-8")
    r = subprocess.run(["node", str(hf), str(js.resolve())], capture_output=True, text=True)
    print(r.stdout.rstrip())
    if r.stderr.strip():
        print("[node stderr]", r.stderr.strip()[:1000])

    ok = sc_ok and (r.returncode == 0)
    print("\nFINAL:", "ALL PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
