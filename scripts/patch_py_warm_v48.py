#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v48 Pyodide 沙箱预热状态失效 + 阶段化超时（不销毁运行时）

缺陷（issue #14 · P0「Pyodide 沙箱可靠性」）：
  1. `Nn()` 销毁 iframe 后只清了 `Mn/Jt`，没有让 `__piWarmState` 一起失效。
     于是「执行超时 kill → 重试」时新 iframe 被误判为 ready：`__piWarmup()` 直接
     返回 true 且不再发 `pi-warmup`，Pyodide 冷启动落进执行预算里，超时又 kill，
     形成「越重试越慢」的死循环；`__piScheduleWarmup()` 也因 ready 永远不再预热。
  2. 执行超时无阶段区分：Pyodide 仍在 `boot`（WASM 编译会阻塞 iframe 消息循环）/
     `packages`（依赖下载安装）时就 `Nn()` 销毁 iframe，已加载的运行时全部丢弃。

本脚本做两处补丁（产物 + /sandbox 页面），幂等：
  A. 产物：预热状态与 iframe 身份绑定（`__piWarmWin`）+ 代际守卫（`__piWarmGen`）；
     `Nn()` 调 `__piWarmInvalidate()`；`da()` 支持 `phaseRef`，boot/packages 阶段
     超时保留沙箱（沙箱级连续第二次软超时仍 kill 兜底）；`ng()` 透传阶段并记录软超时；
     沙箱报「沙箱忙」时按阶段决策：仍在 boot/packages 且未超加载预算 → 保留并如实告知，
     已在 execute / 阶段未知 / 超出预算 → 才销毁陈旧沙箱（避免「软超时保留 → 立刻被重试
     销毁」把加载进度白丢）。
  B. /sandbox：`runPython` 在 boot / packages / execute 三个边界 post `pi-phase`，
     JS 路径显式 post `execute`，让宿主能区分「运行时加载 / 依赖安装 / 用户代码」。

用法：
  python3 scripts/patch_py_warm_v48.py [--src tests/fixtures/legacy-index/index-<cur>.js] [--dry-run]
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# ── A. 产物：预热状态机 ──────────────────────────────────────────────────
OLD_WARM_HEAD = '''const __PI_INIT_TIMEOUT = 3e4;
let __piWarmState = "idle",
  __piWarmPromise = null;
function __piWarmup(n) {
  if (__piWarmState === "ready") return Promise.resolve(!0);
  if (__piWarmState === "loading") return __piWarmPromise || Promise.resolve(!1);
  __piWarmState = "loading";
  const token = Fs();
  __piWarmPromise = new Promise((resolve) => {
    let done = !1,
      timer = null;
    const fin = (ok) => {
      if (done) return;
      (done = !0), clearTimeout(timer), window.removeEventListener("message", onMsg);
      __piWarmState = ok ? "ready" : "failed";
      resolve(ok);
    };
    const onMsg = (ev) => {
      const u = ev.data;
      if (!u || typeof u !== "object" || u.type !== "pi-warm" || u.token !== token) return;
      fin(!!u.ok);
    };
    window.addEventListener("message", onMsg);
    timer = setTimeout(() => fin(!1), 9e4);
    try {
      n.postMessage({ type: "pi-warmup", token }, "*");
    } catch (e) {
      fin(!1);
    }
  });
  return __piWarmPromise;
}'''

NEW_WARM_HEAD = '''const __PI_INIT_TIMEOUT = 3e4;
// v48: 预热状态必须与「具体哪个 iframe」绑定。Nn() 销毁 iframe 后如果 warmState
// 仍停在 ready，重试时 __piWarmup 会直接返回 true、不再发 pi-warmup，Pyodide 冷启动
// 就落进执行预算里（超时→kill→再冷启动），这就是 issue #14 的「越重试越慢」。
let __piWarmState = "idle",
  __piWarmPromise = null,
  __piWarmWin = null,
  __piWarmGen = 0,
  __piSandboxPhase = "",
  __piSandboxPhaseAt = 0,
  __piSoftCount = 0;
// 沙箱加载预算：pi-warmup 自身等 90s，这里给「仍在 boot/packages」多留 30s 余量。
// 超过这个预算还报「沙箱忙」，说明上一次执行确实卡死，才允许销毁沙箱。
const __PI_SANDBOX_LOAD_BUDGET = 12e4;
function __piWarmInvalidate() {
  __piWarmGen++;
  __piWarmState = "idle";
  __piWarmPromise = null;
  __piWarmWin = null;
  __piSandboxPhase = "";
  __piSandboxPhaseAt = 0;
  __piSoftCount = 0;
}
// 阶段跟踪必须是常驻监听：软超时后本次调用的 da() 监听已移除，但沙箱仍在推进
// （boot → packages → execute）。只靠单次调用的监听会错过这些阶段，导致「沙箱忙」
// 时把已进入 execute 的卡死误判为「仍在加载」。
function __piPhaseOnMsg(ev) {
  const u = ev && ev.data;
  if (!u || typeof u !== "object" || u.type !== "pi-phase") return;
  const ph = String(u.phase || "");
  __piSandboxPhase = ph;
  __piSandboxPhaseAt = Date.now();
  try {
    window.__piSandboxPhase = ph;
    window.__piSandboxPhaseAt = __piSandboxPhaseAt;
  } catch (e) {}
}
typeof window < "u" && window.addEventListener("message", __piPhaseOnMsg);
function __piWarmup(n) {
  if (__piWarmWin && __piWarmWin !== n) __piWarmInvalidate();
  if (__piWarmState === "ready" && __piWarmWin === n) return Promise.resolve(!0);
  if (__piWarmState === "loading" && __piWarmWin === n)
    return __piWarmPromise || Promise.resolve(!1);
  __piWarmState = "loading";
  __piWarmWin = n;
  const gen = __piWarmGen;
  const token = Fs();
  __piWarmPromise = new Promise((resolve) => {
    let done = !1,
      timer = null;
    const fin = (ok) => {
      if (done) return;
      (done = !0), clearTimeout(timer), window.removeEventListener("message", onMsg);
      // 旧 iframe 的预热结果不能覆盖新 iframe 的状态（代际守卫）
      if (gen === __piWarmGen) __piWarmState = ok ? "ready" : "failed";
      resolve(ok);
    };
    const onMsg = (ev) => {
      const u = ev.data;
      if (!u || typeof u !== "object" || u.token !== token) return;
      if (u.type === "pi-progress") {
        // 预热阶段的下载/编译进度透出，便于状态栏展示（不改变 warm 状态）
        try {
          window.__piSandboxPhase = "warmup";
          window.__piSandboxMessage = String(u.message || "");
        } catch (e) {}
        return;
      }
      if (u.type !== "pi-warm") return;
      fin(!!u.ok);
    };
    window.addEventListener("message", onMsg);
    timer = setTimeout(() => fin(!1), 9e4);
    try {
      n.postMessage({ type: "pi-warmup", token }, "*");
    } catch (e) {
      fin(!1);
    }
  });
  return __piWarmPromise;
}'''

OLD_NN = '''function Nn() {
  Mn && (Mn.remove(), (Mn = null)), (Jt = null);
}'''

NEW_NN = '''function Nn() {
  Mn && (Mn.remove(), (Mn = null)), (Jt = null);
  // v48: 销毁沙箱即失效预热状态，否则新 iframe 会继承旧 iframe 的 ready
  __piWarmInvalidate();
  try {
    window.__piSandboxPhase = "";
    window.__piSandboxMessage = "";
  } catch (e) {}
}'''

OLD_DA = '''function da(t, e, n, s, killOnTimeout = true) {
  return new Promise((i, r) => {
    let o = !1;
    const l = (d) => {
        const u = d.data;
        if (!(!u || typeof u != "object" || u.token !== e)) {
          if (u.type === "pi-progress") {
            s && s(String(u.message || ""));
            return;
          }
          t(u) && ((o = !0), c(), i(u));
        }
      },
      a = setTimeout(() => {
        o ||
          ((o = !0),
          c(),
          killOnTimeout && Nn(),
          r(
            new Error(
              killOnTimeout
                ? `执行超时（${Math.round(n / 1e3)} 秒），沙箱已终止；请检查代码或加大 timeout 参数`
                : `沙箱启动超时（${Math.round(n / 1e3)} 秒）；已保留沙箱，Python 运行时可能仍在加载，请稍候重试`,
            ),
          ));
      }, n);
    function c() {
      clearTimeout(a), window.removeEventListener("message", l);
    }
    window.addEventListener("message", l);
  });
}'''

NEW_DA = '''function da(t, e, n, s, killOnTimeout = true, phaseRef) {
  return new Promise((i, r) => {
    let o = !1;
    const l = (d) => {
        const u = d.data;
        if (!(!u || typeof u != "object" || u.token !== e)) {
          if (u.type === "pi-progress") {
            s && s(String(u.message || ""));
            return;
          }
          if (u.type === "pi-phase") {
            // v48: 沙箱显式上报阶段（boot / packages / execute），宿主据此区分超时语义。
            // 模块级阶段由常驻监听 __piPhaseOnMsg 维护，这里只记录本次调用的阶段。
            phaseRef && (phaseRef.phase = String(u.phase || ""));
            return;
          }
          t(u) && ((o = !0), u.type === "pi-result" && (__piSoftCount = 0), c(), i(u));
        }
      },
      a = setTimeout(() => {
        if (o) return;
        (o = !0), c();
        // 本次调用没收到任何阶段消息时，用模块级「最后一次阶段」兜底：
        // 消息循环被卡死（收到 boot 后什么都不再发）才是真正需要预算兜底的场景。
        const ph = (phaseRef && phaseRef.phase) || __piSandboxPhase;
        // v48: boot / packages 阶段的超时只结束本次调用，不销毁沙箱：
        // Pyodide 的 WASM 编译会阻塞 iframe 消息循环，运行时/依赖其实还在加载，
        // kill 只会把已下载的内容和编译结果一起丢掉。连续第二次软超时才 kill 兜底
        // （计数在沙箱级而不是单次调用级，否则「每次重试都算第一次」会被无限续期）。
        const soft = killOnTimeout && (ph === "boot" || ph === "packages");
        if (soft) __piSoftCount++;
        phaseRef && (phaseRef.soft = __piSoftCount);
        const keep = soft && __piSoftCount < 2;
        keep || (killOnTimeout && Nn());
        const err = new Error(
          keep
            ? `沙箱仍在准备 Python 运行时/依赖（${Math.round(n / 1e3)} 秒，阶段：${ph === "boot" ? "运行时加载" : "依赖安装"}）；已保留沙箱，请稍候重试——重试会复用已加载的运行时，不会重新下载`
            : killOnTimeout
              ? `执行超时（${Math.round(n / 1e3)} 秒），沙箱已终止；请检查代码或加大 timeout 参数`
              : `沙箱启动超时（${Math.round(n / 1e3)} 秒）；已保留沙箱，Python 运行时可能仍在加载，请稍候重试`,
        );
        err.softTimeout = keep;
        err.phase = ph || "execute";
        r(err);
      }, n);
    function c() {
      clearTimeout(a), window.removeEventListener("message", l);
    }
    window.addEventListener("message", l);
  });
}'''

OLD_NG_EXEC = '''  const r = [],
    o = Fs(),
    l = da(
      (u) => u.type === "pi-result",
      o,
      t.timeoutMs,
      (u) => {
        r.push(u), t.onProgress?.(u);
      },
    );'''

NEW_NG_EXEC = '''  const r = [],
    o = Fs(),
    phaseRef = { phase: "", soft: 0 },
    l = da(
      (u) => u.type === "pi-result",
      o,
      t.timeoutMs,
      (u) => {
        r.push(u), t.onProgress?.(u);
      },
      !0,
      phaseRef,
    );'''

OLD_NG_TAIL = '''  return { logs: c, error: a.error || null, files: d };
}'''

NEW_NG_TAIL = '''  // v48: 软超时保留了沙箱，但上一次执行仍占着 busy。是否销毁要看「卡在哪一阶段」：
  //   · 仍在 boot/packages → 运行时/依赖还在加载，busy 是正常的，销毁等于把已下载的
  //     wasm 和编译结果全丢掉（issue #14 的「越重试越慢」就是这条链）；保留并如实告知。
  //   · 已在 execute、阶段未知或已超出加载预算 → 认为上一次执行卡死，销毁后从干净 iframe 重试。
  if (a && typeof a.error === "string" && a.error.indexOf("沙箱忙") === 0) {
    const ph = __piSandboxPhase,
      age = Date.now() - (__piSandboxPhaseAt || 0),
      loading = (ph === "boot" || ph === "packages") && age < __PI_SANDBOX_LOAD_BUDGET;
    if (loading) {
      a.error =
        "沙箱仍在" +
        (ph === "boot" ? "加载 Python 运行时" : "安装依赖包") +
        "（已等待 " +
        Math.round(age / 1e3) +
        " 秒），上一次执行尚未结束；已保留沙箱，请稍候重试（不会重新下载）";
      a.phase = ph;
      a.softTimeout = !0;
    } else {
      __piWarmInvalidate();
      Nn();
    }
  }
  return a && a.softTimeout
    ? { logs: c, error: a.error || null, files: d, softTimeout: !0, phase: a.phase || __piSandboxPhase }
    : { logs: c, error: a.error || null, files: d };
}'''

BUNDLE_PATCHES = [
    ("warm-head", OLD_WARM_HEAD, NEW_WARM_HEAD),
    ("Nn", OLD_NN, NEW_NN),
    ("da", OLD_DA, NEW_DA),
    ("ng-exec", OLD_NG_EXEC, NEW_NG_EXEC),
    ("ng-tail", OLD_NG_TAIL, NEW_NG_TAIL),
]

# ── B. /sandbox 页面：阶段上报 ────────────────────────────────────────────
OLD_RUNPY_HEAD = '''  function runPython(d) {
    return ensurePyodide(d.token).then(function (py) {'''
NEW_RUNPY_HEAD = '''  function runPython(d) {
    // v48: 分阶段上报，宿主据此区分「运行时加载 / 依赖安装 / 用户代码」超时
    if (!pyodide) post({ type: 'pi-phase', token: d.token, phase: 'boot' });
    return ensurePyodide(d.token).then(function (py) {'''

OLD_RUNPY_STEPS = '''      return Promise.resolve()
        .then(function () {
          return py.loadPackagesFromImports(d.code, {
            messageCallback: function (msg) { progress(d.token, String(msg)); },
            errorCallback: function () {}
          });
        })
        .then(function () { return py.runPythonAsync(d.code); })'''
NEW_RUNPY_STEPS = '''      return Promise.resolve()
        .then(function () {
          post({ type: 'pi-phase', token: d.token, phase: 'packages' });
          return py.loadPackagesFromImports(d.code, {
            messageCallback: function (msg) { progress(d.token, String(msg)); },
            errorCallback: function () {}
          });
        })
        .then(function () {
          post({ type: 'pi-phase', token: d.token, phase: 'execute' });
          return py.runPythonAsync(d.code);
        })'''

OLD_JS_EXEC = '''      var task = (d.language === 'python') ? runPython(d) : runJs(d);'''
NEW_JS_EXEC = '''      if (d.language !== 'python') post({ type: 'pi-phase', token: d.token, phase: 'execute' });
      var task = (d.language === 'python') ? runPython(d) : runJs(d);'''

SRC_PATCHES = [
    ("runPython-head", OLD_RUNPY_HEAD, NEW_RUNPY_HEAD),
    ("runPython-steps", OLD_RUNPY_STEPS, NEW_RUNPY_STEPS),
    ("js-exec", OLD_JS_EXEC, NEW_JS_EXEC),
]


def apply(text, patches, label, log):
    out = text
    for name, old, new in patches:
        n = out.count(old)
        if n == 0 and out.count(new) == 1:
            # 幂等：补丁已应用（例如 /sandbox 页面已在上一轮改过）
            log.append(f"  skip {label}/{name}（已应用）")
            continue
        if n != 1:
            raise SystemExit(f"[FAIL] {label}/{name}: anchor count={n}（期望 1），补丁不可用")
        out = out.replace(old, new, 1)
        log.append(f"  ok {label}/{name}")
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=str(ROOT / "tests/fixtures/legacy-index/index-3228728831.js"))
    ap.add_argument("--sandbox-src", default=str(ROOT / "src/index.js"))
    ap.add_argument("--index-html", default=str(ROOT / "public/index.html"))
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    bundle_path = Path(args.src)
    text = bundle_path.read_text(encoding="utf-8")
    log = []
    new_text = apply(text, BUNDLE_PATCHES, "bundle", log)
    if new_text == text:
        raise SystemExit("[FAIL] 产物未发生变化（补丁已应用？请从基线产物生成）")
    digest = hashlib.sha1(new_text.encode("utf-8")).hexdigest()[:10]
    out_name = f"index-{digest}.js"
    out_path = bundle_path.parent / out_name

    src_path = Path(args.sandbox_src)
    src_text = src_path.read_text(encoding="utf-8")
    src_new = apply(src_text, SRC_PATCHES, "sandbox", log)

    html_path = Path(args.index_html)
    html = html_path.read_text(encoding="utf-8")
    m = re.search(r"assets/(index-[0-9a-f]+\.js)", html)
    if not m:
        raise SystemExit("[FAIL] public/index.html 未找到主产物引用")
    cur = "assets/" + m.group(1)

    print("[patch] " + bundle_path.name + " -> " + out_name)
    for line in log:
        print(line)

    if args.dry_run:
        print("[dry-run] 未写文件；新产物体积 %d B（原 %d B）" % (len(new_text.encode()), len(text.encode())))
        return 0

    out_path.write_text(new_text, encoding="utf-8")
    src_path.write_text(src_new, encoding="utf-8")
    html_path.write_text(html.replace(cur, "assets/" + out_name), encoding="utf-8")
    print("[write] %s (%d B)" % (out_path, out_path.stat().st_size))
    print("[write] %s（/sandbox 阶段上报）" % src_path)
    print("[write] %s -> assets/%s" % (html_path, out_name))
    return 0


if __name__ == "__main__":
    sys.exit(main())
