#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v28 catalog 韧性加载补丁（确定性 / 可回滚 / 幂等）

背景：浏览器偶发 `Failed to fetch dynamically imported module:
      /assets/catalog-data-v3.js?v=085b779a`。该文件在线 200 且可解析，
      故报错并非资源缺失，而是加载器脆弱：

  1. `oc()` 用 `ey ??= (async()=>{...})()` 记忆化 Promise。Promise 一旦 reject，
     `ey` 永久是那个 rejected promise，`??=` 不会重赋值 → 该 tab 内目录永久失效；
  2. 裸 `import()` 的网络级失败会抛出未捕获拒绝，浏览器控制台直接打印
     "Failed to fetch dynamically imported module"。

改动（单一锚点）：把 catalog 加载器替换为韧性实现
  - 主路径 fetch 文本 + 正则解析 JSON（不触发动态 import 的控制台报错），失败带 cache-bust 重试；
  - 兜底路径动态 import（cache-bust），并捕获拒绝，避免未捕获异常；
  - 无论成功/失败都清空 `ey`：成功后由 `$s` 缓存结果，失败后允许后续调用重试；
  - 彻底失败返回 null，`sy()` 已有 `if(!$s)return` 守卫，优雅降级（仅少了模型标注，不崩）。

用法：
  python3 scripts/patch_catalog_resilience_v28.py \
      --src tests/fixtures/legacy-index/index-e654a4f253.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piCatalogResilienceV28"

OLD = '''let $s = null,
  ey = null;
function oc() {
  return (ey ??= (async () => {
    $s = (
      await Zg(async () => {
        const { DATA: t } = await import("./catalog-data-v3.js?v=085b779a");
        return { DATA: t };
      }, [])
    ).DATA;
  })());
}
'''

NEW = '''let $s = null,
  ey = null;
// v28 catalog 韧性加载：修复瞬断被 ey??= 永久缓存 + 裸 import() 未捕获拒绝。
// 主路径用 fetch 解析（无动态 import 控制台报错），失败 cache-bust 重试，再退回 import。
// 无论成败都清空 ey：成功由 $s 缓存，失败则允许后续调用重试；彻底失败返回 null 优雅降级。
const __piCatUrl = "./catalog-data-v3.js?v=085b779a";
function __piCatAbs() {
  // 惰性计算绝对 URL；不依赖模块元信息（避免在 vm/非 module 环境解析失败）。
  // 资产固定在站点 /assets/ 下，location 可用时取 origin 拼接，否则回退相对路径。
  try { return new URL("/assets/catalog-data-v3.js?v=085b779a", location.href).href; }
  catch (e) { return __piCatUrl; }
}
function __piParseCatalog(txt) {
  const m = String(txt).match(/export\\s+const\\s+DATA\\s*=\\s*(\\{[\\s\\S]*\\})\\s*;?\\s*$/);
  if (!m || !m[1]) return null;
  const d = JSON.parse(m[1]);
  return d && Object.keys(d).length > 100 ? d : null;
}
async function __piLoadCatalog() {
  const abs = __piCatAbs();
  for (let i = 0; i < 2; i++) {
    try {
      const u = i === 0 ? abs : abs + "&cb=" + Date.now();
      const r = await fetch(u, { cache: "no-store" });
      if (r.ok) {
        const d = __piParseCatalog(await r.text());
        if (d) return d;
      }
    } catch (e) {}
  }
  for (let i = 0; i < 2; i++) {
    try {
      const u = i === 0 ? __piCatUrl : __piCatUrl + "&r=" + Date.now();
      const mod = await Zg(async () => await import(u), []);
      if (mod && mod.DATA && Object.keys(mod.DATA).length > 100) return mod.DATA;
    } catch (e) {}
  }
  return null;
}
function oc() {
  if ($s) return Promise.resolve($s);
  if (!ey) {
    ey = __piLoadCatalog().then((d) => {
      if (d) $s = d;
      ey = null;
      return d;
    }).catch(() => {
      ey = null;
      return null;
    });
  }
  return ey;
}
'''


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--html", required=True)
    args = ap.parse_args()

    src = Path(args.src)
    out = Path(args.out)
    html_path = Path(args.html)
    s = src.read_text(encoding="utf-8")

    if MARK in s:
        print("[SKIP] 已打过 v28 韧性补丁", file=sys.stderr)
        return 0
    n = s.count(OLD)
    if n != 1:
        print(f"[FAIL] 加载器锚点数量={n}，应为 1", file=sys.stderr)
        return 2

    patched = s.replace(OLD, NEW, 1)

    post = {
        "v28 幂等标记/注释": "v28 catalog 韧性加载" in patched,
        "fetch 主路径": 'fetch(u, { cache: "no-store" })' in patched,
        "解析函数存在": "function __piParseCatalog(txt)" in patched,
        "cache-bust cb/r": '"&cb=" + Date.now()' in patched and '"&r=" + Date.now()' in patched,
        "import 兜底保留": "await import(u)" in patched,
        "成功清 ey": "if (d) $s = d;\n      ey = null;" in patched,
        "失败清 ey(可重试)": "ey = null;\n      return null;" in patched,
        "旧永久缓存模式已移除": "(ey ??= (async" not in patched,
        "裸 import 旧句已移除": 'import("./catalog-data-v3.js?v=085b779a")' not in patched,
        "sy 守卫仍在": "if (!$s) return;" in patched,
        "内核未受影响": "class qg" in patched and "class Um" in patched,
    }
    for k, v in post.items():
        print(f"[{'POST-OK' if v else 'POST-FAIL'}] {k}")
    if not all(post.values()):
        print("后置校验失败", file=sys.stderr)
        return 2

    new_name = f"index-{sha10(patched.encode('utf-8'))}.js"
    (out / new_name).write_text(patched, encoding="utf-8")

    html = html_path.read_text(encoding="utf-8")
    if src.name not in html:
        print(f"[FAIL] index.html 未找到 {src.name}", file=sys.stderr)
        return 2
    html_path.write_text(html.replace(src.name, new_name), encoding="utf-8")

    print("[OK] v28 catalog 韧性补丁完成")
    print(f"  基线: {src.name}")
    print(f"  产物: {new_name}")
    print(f"  sha256: {hashlib.sha256(patched.encode()).hexdigest()}")
    print(f"  index.html -> {new_name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
