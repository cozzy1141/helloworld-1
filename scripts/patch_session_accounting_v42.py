#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v42 会话级用量归属补丁

问题（v41 回归）：
  v41 在 `__piUsageSettle()` 里用全局 `__piActiveSessionId` 决定账本桶。
  该全局在 `Eg()` 启动请求时写入，但请求是并发流式执行的 —— 两个会话同时跑时，
  后启动的会话会改写全局，先启动的会话 settle 时就被记到后启动的桶里。
  结果：一个会话账本为 0（预算形同虚设），另一个会话被叠加别人的消耗。

修法：
  1) 请求创建时把 sessionId 固定到配置对象 `__piAccountSession` 上；
  2) `__piUsageSettle()` / `__piBudgetV40Guard()` / label 只认配置上的 id；
  3) 压缩请求（Cg）显式继承所属会话，子代理继承父会话；
  4) 保留无 id 时回退全局的行为（旧调用/旧测试零回归）。

用法：
  python3 scripts/patch_session_accounting_v42.py \
      --src tests/fixtures/legacy-index/index-bf013bef6d.js [--dry-run]
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

MARK = "__piSessionAccountingV42"

HELPER = """// v42: 会话级账本归属。v41 在 settle 时读全局 __piActiveSessionId，并发会话
// 谁最后启动就记到谁头上；这里改为请求创建时把 id 固定到配置上，全程不再读全局。
function __piAccountV42Sid(cfg) {
  try {
    if (cfg && Object.prototype.hasOwnProperty.call(cfg, "__piAccountSession"))
      return String(cfg.__piAccountSession == null ? "" : cfg.__piAccountSession);
  } catch (_) {}
  try { const g = globalThis.__piActiveSessionId; return g ? String(g) : void 0; } catch (_) {}
  return void 0;
}
// 给没有显式 id 的配置补上所属会话（压缩/子代理用）；显式空串表示 default 桶。
function __piAccountV42Cfg(cfg, store) {
  const o = Object.assign({}, cfg || {});
  if (Object.prototype.hasOwnProperty.call(o, "__piAccountSession")) return o;
  let sid, has = !1;
  try {
    if (store && (store.id !== void 0 || store.sessionId !== void 0)) {
      sid = store.id || store.sessionId || "";
      has = !0;
    }
  } catch (_) {}
  if (!has) {
    try { sid = globalThis.__piActiveSessionId || ""; } catch (_) { sid = ""; }
  }
  o.__piAccountSession = String(sid || "");
  return o;
}
"""


def apply(src: str) -> str:
    # A. helper 放在 Key 之前（函数声明提升，但保持可读顺序）
    a = "function __piBudgetV41Key() {\n"
    if src.count(a) != 1:
        raise SystemExit("v41 Key 锚点不唯一，拒绝修改")
    src = src.replace(a, HELPER + a, 1)

    # B. Key 接受显式 sid（空串=default；undefined=旧行为回退全局）
    a = '  try { const k = globalThis.__piActiveSessionId; if (k) return String(k); } catch (_) {}\n  return "default";'
    if src.count(a) != 1:
        raise SystemExit("Key 回退锚点不唯一，拒绝修改")
    src = src.replace(
        a,
        '  if (sid !== void 0 && sid !== null) return String(sid) || "default";\n'
        + a,
        1,
    )
    src = src.replace("function __piBudgetV41Key() {", "function __piBudgetV41Key(sid) {", 1)

    # C. Accrue / Book / Merge 接受可选 sid，旧调用不传参时行为不变
    a = "function __piBudgetV41Accrue(msg, usage) {"
    if src.count(a) != 1:
        raise SystemExit("Accrue 锚点不唯一")
    src = src.replace(a, "function __piBudgetV41Accrue(msg, usage, sid) {", 1)

    a = "const S = __piBudgetV41Store(), k = __piBudgetV41Key();"
    if src.count(a) != 1:
        raise SystemExit("Accrue key 锚点不唯一")
    src = src.replace(a, "const S = __piBudgetV41Store(), k = __piBudgetV41Key(sid);", 1)

    a = "function __piBudgetV41Book() {"
    if src.count(a) != 1:
        raise SystemExit("Book 锚点不唯一")
    src = src.replace(a, "function __piBudgetV41Book(sid) {", 1)

    a = "const row = __piBudgetV41Store()[__piBudgetV41Key()];"
    if src.count(a) != 1:
        raise SystemExit("Book key 锚点不唯一")
    src = src.replace(a, "const row = __piBudgetV41Store()[__piBudgetV41Key(sid)];", 1)

    a = "function __piBudgetV41Merge(tot) {"
    if src.count(a) != 1:
        raise SystemExit("Merge 锚点不唯一")
    src = src.replace(a, "function __piBudgetV41Merge(tot, sid) {", 1)

    a = "const t = tot || {}, b = __piBudgetV41Book();"
    if src.count(a) != 1:
        raise SystemExit("Merge Book 锚点不唯一")
    src = src.replace(a, "const t = tot || {}, b = __piBudgetV41Book(sid);", 1)

    # D. settle：用请求配置上的会话，不再读全局
    a = "  __piBudgetV41Accrue(msg, u);\n"
    if src.count(a) != 1:
        raise SystemExit("settle 记账锚点不唯一")
    src = src.replace(a, "  __piBudgetV41Accrue(msg, u, __piAccountV42Sid(cfg));\n", 1)

    # E. guard：按本次请求的会话桶判断预算
    a = "const b = __piBudgetV40Cfg(), tot = __piBudgetV41Merge(__piUsageTotals(messages || []));"
    if src.count(a) != 1:
        raise SystemExit("guard 锚点不唯一")
    src = src.replace(
        a,
        "const b = __piBudgetV40Cfg(), tot = __piBudgetV41Merge(__piUsageTotals(messages || []), __piAccountV42Sid(cfg));",
        1,
    )

    # F. label：按指定会话展示，避免后台会话结算后污染前台数字
    a = "function __piBudgetV40Label(sess) {"
    if src.count(a) != 1:
        raise SystemExit("label 锚点不唯一")
    src = src.replace(a, "function __piBudgetV40Label(sess, sid) {", 1)

    a = "const __m = __piBudgetV41Merge(sess), s = sess || {}, used = __m.billed, cost = __m.cost;"
    if src.count(a) != 1:
        raise SystemExit("label merge 锚点不唯一")
    src = src.replace(a, "const __m = __piBudgetV41Merge(sess, sid), s = sess || {}, used = __m.billed, cost = __m.cost;", 1)

    a = "function __piUsageLabel(turn, sess) {"
    if src.count(a) != 1:
        raise SystemExit("usage label 锚点不唯一")
    src = src.replace(a, "function __piUsageLabel(turn, sess, sid) {", 1)

    a = "const __b = __piBudgetV40Label(s);"
    if src.count(a) != 1:
        raise SystemExit("usage label 调用锚点不唯一")
    src = src.replace(a, "const __b = __piBudgetV40Label(s, sid);", 1)

    # G. UI：前台会话 id 只在渲染时读取，不写成全局
    a = "const __ul = __piUsageLabel(__turn, __sess);"
    if src.count(a) != 1:
        raise SystemExit("UI usage label 锚点不唯一")
    src = src.replace(a, "const __ul = __piUsageLabel(__turn, __sess, w.activeSessionId);", 1)

    # H. Eg：请求创建即固定会话 id（放在 ni() 之前）
    a = """    const i = xr(),
      r = { ...t() },
      o = s?.signal;"""
    if src.count(a) != 1:
        raise SystemExit("Eg 创建锚点不唯一")
    src = src.replace(
        a,
        """    const i = xr(),
      r = { ...t() },
      o = s?.signal,
      __sid = (s && s.sessionId) || "";
    r.__piAccountSession = __sid;""",
        1,
    )

    # I. 压缩请求继承会话（Fg 有 session 树，id 是稳定来源）
    a = 'k = await Cg(n, f, "你是会话压缩器，只输出摘要。", s);'
    if src.count(a) != 1:
        raise SystemExit("Fg 压缩调用锚点不唯一")
    src = src.replace(a, 'k = await Cg(__piAccountV42Cfg(n, e), f, "你是会话压缩器，只输出摘要。", s);', 1)

    # J. 子代理继承父会话（在启动任何 await 之前固定）
    a = """  catch (e) { return fail("读取供应商配置失败：" + String((e && e.message) || e), "config_failed"); }
"""
    if src.count(a) != 1:
        raise SystemExit("子代理 hostCfg 锚点不唯一")
    src = src.replace(
        a,
        a
        + """
  // v42: 子代理的请求沿用父会话账本桶，而不是运行期间被别的会话改写的全局 id。
  if (!Object.prototype.hasOwnProperty.call(hostCfg, "__piAccountSession")) {
    let __sid, __has = !1;
    try {
      const __s = host.getSession && host.getSession();
      if (__s) { __sid = __s.id || __s.sessionId || ""; __has = !0; }
    } catch (_) {}
    if (!__has) { try { __sid = globalThis.__piActiveSessionId || ""; } catch (_) { __sid = ""; } }
    hostCfg.__piAccountSession = __sid;
  }
""",
        1,
    )

    for needle in (
        "function __piAccountV42Sid(",
        "function __piAccountV42Cfg(",
        "function __piBudgetV41Key(sid) {",
        "__piBudgetV41Accrue(msg, u, __piAccountV42Sid(cfg));",
        "__piAccountV42Sid(cfg));",
        "r.__piAccountSession = __sid;",
        "__piAccountV42Cfg(n, e)",
        "hostCfg.__piAccountSession = __sid;",
        "__piUsageLabel(__turn, __sess, w.activeSessionId)",
    ):
        if needle not in src:
            raise SystemExit(f"插入失败：缺 {needle}")
    return src


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--html", default="public/index.html")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    src_path = Path(args.src)
    src = src_path.read_text(encoding="utf-8")
    if MARK in src:
        print(f"已是 {MARK}，跳过（幂等）")
        return 0
    out_src = apply(src)
    out_src += f"\n// MARK {MARK}\n"

    h = hashlib.sha256(out_src.encode("utf-8")).hexdigest()
    name = f"index-{h[:10]}.js"
    out_dir = Path(args.out) if args.out else src_path.parent
    print(f"新产物：{out_dir / name}  ({len(out_src)} chars, sha256 {h[:16]}…)")
    if args.dry_run:
        return 0
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / name).write_text(out_src, encoding="utf-8")

    html_path = Path(args.html)
    if html_path.exists():
        html = html_path.read_text(encoding="utf-8")
        if name in html:
            print("index.html 已引用新产物")
        elif src_path.name in html:
            html_path.write_text(html.replace(src_path.name, name), encoding="utf-8")
            print(f"index.html: {src_path.name} → {name}")
        else:
            new_html, k = re.subn(r"assets/index-[0-9a-f]{6,}\.js", f"assets/{name}", html)
            if k:
                html_path.write_text(new_html, encoding="utf-8")
                print(f"index.html: 旧 hash 引用 → {name}（{k} 处）")
            else:
                print("警告：index.html 未引用旧产物，未改动", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
