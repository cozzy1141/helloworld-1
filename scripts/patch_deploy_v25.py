#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v25 部署预览 UI 改造补丁

目标（对应用户反馈）：
  1. deploy 不再跳转/弹出 /container 那个"丑页面"：宿主桥改用主页面内的隐藏 iframe，
     容器页在 iframe 里静默 boot/serve，用户完全看不到导航。
  2. 预览 iframe 不再占满整屏：默认右下角小窗，点击标题栏或放大按钮才放大。
  3. 精简按钮：只保留「放大/还原」「关闭」两个图标按钮，去掉「新窗口打开」。
  4. 风格统一：配色/圆角/字体改用站点 CSS 变量，自动跟随明暗主题。

配套 worker 改动：
  - 主页面 / 与 .html 开启 COOP: same-origin + COEP: credentialless，
    使同源隐藏 iframe 内的 WebContainer 可用 SharedArrayBuffer。
  - 保留 /container、/lab 顶层页原有的 require-corp 头（作为手动降级入口）。

用法：
  python3 scripts/patch_deploy_v25.py \
      --js tests/fixtures/legacy-index/index-dc3f0fac6c.js \
      --worker src/index.js \
      --html public/index.html \
      --out public/assets
"""
import argparse
import hashlib
import sys
from pathlib import Path

# 替换 [__piContainerOpen .. // [优化 3/4·skills]) 整段：隐藏 iframe 桥 + 小窗预览面板
BRIDGE_AND_PANEL = r'''// v25: 宿主侧隐藏 iframe 容器桥（不再弹窗跳转）
window.__piContainerFrame = function () {
  var f = document.getElementById('__pi-container-frame');
  if (!f) {
    f = document.createElement('iframe');
    f.id = '__pi-container-frame';
    f.src = '/container?standalone=1&embed=1';
    f.setAttribute('allow', 'cross-origin-isolated');
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
    (document.body || document.documentElement).appendChild(f);
  }
  return f;
};
window.__piContainerOpen = function () {
  return window.__piContainerFrame().contentWindow;
};
window.__piContainerRun = function (spec) {
  spec = spec || {};
  var token = spec.token || "piwc-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7);
  var host = window.__piContainerFrame();
  var w = host.contentWindow;
  if (!w) return Promise.resolve({ error: "容器内嵌框架未就绪，请稍后重试", token: token });
  var sent = false, done = false;
  function send() {
    if (sent || done) return;
    sent = true;
    try { w.postMessage(Object.assign({}, spec, { __piContainer: "run", token: token }), "*"); } catch (e) {}
  }
  return new Promise(function (resolve) {
    var finish = function (v) { resolve(v); };
    var to = setTimeout(function () {
      if (done) return;
      done = true;
      window.removeEventListener("message", on);
      finish({ error: "WebContainer 运行超时（180s）", token: token });
    }, 180000);
    function on(e) {
      if (e.source !== w) return;
      var d = e.data;
      if (!d || typeof d !== "object") return;
      if (d.__piContainerReady) send();
      if (d.type === "pi-container-result" && d.token === token && !done) {
        done = true;
        clearTimeout(to);
        window.removeEventListener("message", on);
        finish(d);
      }
    }
    window.addEventListener("message", on);
    setTimeout(send, 1200);
  });
};
// v23: 宿主侧 WebContainer 部署桥（模型只能经 deploy 工具间接使用）
window.__piContainerDeploy = function (spec) {
  spec = spec || {};
  var token = 'dep-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  var host = window.__piContainerFrame();
  var w = host.contentWindow;
  if (!w) return Promise.resolve({ error: '容器内嵌框架未就绪，请稍后重试', token: token });
  return new Promise(function (resolve) {
    var sent = false, done = false;
    var to = setTimeout(function () {
      finish({ error: 'WebContainer 部署超时（180s）', token: token });
    }, 180000);
    function finish(res) {
      if (done) return;
      done = true;
      clearTimeout(to);
      window.removeEventListener('message', on);
      resolve(res);
    }
    function on(e) {
      if (e.source !== w) return;
      var d = e.data;
      if (!d || typeof d !== 'object') return;
      if (d.__piContainerReady) send();
      if (d.type === 'pi-container-server' && d.token === token) finish(d);
      if (d.type === 'pi-container-result' && d.token === token) finish(d);
    }
    function send() {
      if (sent || done) return;
      sent = true;
      try { w.postMessage(Object.assign({}, spec, { __piContainer: 'serve', token: token }), '*'); } catch (e) {}
    }
    window.addEventListener('message', on);
    setTimeout(send, 1200);
  });
};
// v25: 部署预览小窗（宿主 realm）—— 默认右下角，点击放大；配色跟随站点主题
window.__piDeployPanel = function (action, payload) {
  var id = 'pi-deploy-panel';
  var el = document.getElementById(id);
  if (action === 'close') {
    if (el) { el.hidden = true; el.classList.remove('expanded'); }
    return;
  }
  if (!el) {
    var css = document.createElement('style');
    css.id = 'pi-deploy-panel-css';
    css.textContent = `\
#pi-deploy-panel{position:fixed;inset:0;z-index:9998;font:inherit;pointer-events:none}
#pi-deploy-panel[hidden]{display:none!important}
#pi-deploy-panel .pi-dp-scrim{position:absolute;inset:0;background:var(--scrim,rgba(0,0,0,.5));opacity:0;transition:opacity .18s;pointer-events:none}
#pi-deploy-panel.expanded .pi-dp-scrim{opacity:1;pointer-events:auto}
#pi-deploy-panel .pi-dp-card{position:absolute;right:18px;bottom:18px;width:min(420px,calc(100vw - 36px));height:min(300px,48vh);display:flex;flex-direction:column;background:var(--card,#141414);color:var(--ink,#f4f4f4);border:1px solid var(--hairline,#2b2b2b);border-radius:var(--pi-radius,12px);overflow:hidden;box-shadow:0 14px 44px rgba(0,0,0,.38);pointer-events:auto;transition:right .2s,bottom .2s,width .2s,height .2s,transform .2s}
#pi-deploy-panel.expanded .pi-dp-card{right:50%;bottom:50%;transform:translate(50%,50%);width:min(1120px,94vw);height:min(780px,90vh)}
#pi-deploy-panel .pi-dp-hd{display:flex;align-items:center;gap:8px;padding:9px 11px;border-bottom:1px solid var(--hairline,#2b2b2b);background:var(--raised,#1d1d1d);cursor:pointer;user-select:none}
#pi-deploy-panel .pi-dp-dot{width:8px;height:8px;border-radius:50%;background:var(--pi-brand,var(--accent,#5ae6a0));flex:none}
#pi-deploy-panel .pi-dp-title{font-weight:600;font-size:13px}
#pi-deploy-panel .pi-dp-status{font-size:11px;padding:1px 8px;border-radius:999px;background:var(--pi-run-bg,#332a12);color:var(--pi-run-fg,#e5bb55);white-space:nowrap}
#pi-deploy-panel .pi-dp-status.ok{background:var(--pi-ok-bg,#16321f);color:var(--pi-ok-fg,#5bd98a)}
#pi-deploy-panel .pi-dp-status.err{background:rgba(255,107,107,.14);color:var(--danger,#ff6b6b)}
#pi-deploy-panel .pi-dp-spacer{flex:1}
#pi-deploy-panel .pi-dp-icon{width:26px;height:26px;display:grid;place-items:center;border-radius:6px;background:transparent;color:var(--muted,#8a8a8a);font-size:14px;cursor:pointer}
#pi-deploy-panel .pi-dp-icon:hover{background:var(--hairline,#2b2b2b);color:var(--ink,#f4f4f4)}
#pi-deploy-panel .pi-dp-body{flex:1;min-height:0;position:relative;background:var(--card,#141414)}
#pi-deploy-panel .pi-dp-body iframe{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff}
#pi-deploy-panel .pi-dp-msg{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:18px;text-align:center;color:var(--muted,#8a8a8a)}
#pi-deploy-panel .pi-dp-spin{width:24px;height:24px;border:3px solid var(--hairline,#2b2b2b);border-top-color:var(--pi-brand,var(--accent,#5ae6a0));border-radius:50%;animation:pi-dp-spin .9s linear infinite}
@keyframes pi-dp-spin{to{transform:rotate(360deg)}}
#pi-deploy-panel .pi-dp-url{padding:6px 11px;border-top:1px solid var(--hairline,#2b2b2b);background:var(--raised,#1d1d1d);color:var(--muted,#8a8a8a);font:11px/1.4 ui-monospace,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`;
    document.head.appendChild(css);
    el = document.createElement('div');
    el.id = id;
    el.innerHTML = ''
      + '<div class="pi-dp-scrim" data-act="collapse"></div>'
      + '<section class="pi-dp-card" role="dialog" aria-label="部署预览">'
      + '<header class="pi-dp-hd"><span class="pi-dp-dot"></span>'
      + '<span class="pi-dp-title">部署预览</span>'
      + '<span class="pi-dp-status" data-role="status">准备中</span>'
      + '<span class="pi-dp-spacer"></span>'
      + '<button type="button" class="pi-dp-icon" data-act="toggle" title="放大 / 还原">⤢</button>'
      + '<button type="button" class="pi-dp-icon" data-act="close" title="关闭">✕</button></header>'
      + '<div class="pi-dp-body" data-role="body"></div>'
      + '<footer class="pi-dp-url" data-role="url">等待部署…</footer></section>';
    document.body.appendChild(el);
    function setExpanded(on) {
      el.classList.toggle('expanded', on);
      var btn = el.querySelector('[data-act="toggle"]');
      if (btn) btn.textContent = on ? '⤡' : '⤢';
    }
    el.addEventListener('click', function (e) {
      var t = e.target;
      var actEl = t && t.closest ? t.closest('[data-act]') : null;
      var a = actEl && actEl.getAttribute('data-act');
      if (a === 'close') { window.__piDeployPanel('close'); return; }
      if (a === 'collapse') { setExpanded(false); return; }
      if (a === 'toggle' || (t && t.closest && t.closest('.pi-dp-hd'))) {
        setExpanded(!el.classList.contains('expanded'));
      }
    });
  }
  el.hidden = false;
  var body = el.querySelector('[data-role="body"]');
  var status = el.querySelector('[data-role="status"]');
  var foot = el.querySelector('[data-role="url"]');
  if (action === 'open') {
    el.classList.remove('expanded');
    var tgl = el.querySelector('[data-act="toggle"]'); if (tgl) tgl.textContent = '⤢';
    status.className = 'pi-dp-status'; status.textContent = '部署中';
    body.innerHTML = '<div class="pi-dp-msg"><div class="pi-dp-spin"></div><div>正在挂载项目并启动开发服务器…</div></div>';
    foot.textContent = '等待 dev server 就绪…';
    el.setAttribute('data-url', '');
  } else if (action === 'ready') {
    var url = String((payload && payload.url) || '');
    var port = payload && payload.port;
    status.className = 'pi-dp-status ok';
    status.textContent = '已部署' + (port ? ' · :' + port : '');
    body.innerHTML = '<iframe title="部署预览" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" src="' + url + '"></iframe>';
    foot.textContent = url;
    el.setAttribute('data-url', url);
  } else if (action === 'error') {
    status.className = 'pi-dp-status err'; status.textContent = '部署失败';
    var msg = String(payload || '').replace(/</g, '&lt;');
    body.innerHTML = '<div class="pi-dp-msg"><div style="color:var(--danger,#ff6b6b);font-weight:600">部署失败</div><div style="max-width:90%;word-break:break-word">' + msg + '</div></div>';
    foot.textContent = '请检查项目结构与依赖后重试';
  }
};
'''

OLD_COI = 'var CONTAINER_INLINE_COI = false;'
NEW_COI = 'var CONTAINER_INLINE_COI = true;'
OLD_COEP = '''  if (CONTAINER_INLINE_COI && (pathname === "/" || pathname.endsWith(".html"))) {
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  }'''
NEW_COEP = '''  if (CONTAINER_INLINE_COI && (pathname === "/" || pathname.endsWith(".html"))) {
    // v25: credentialless 同样满足 COI，且不会阻断 GitHub 头像等无 CORP 的跨源图片
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  }'''


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def once(text, old, new, label):
    n = text.count(old)
    if n != 1:
        raise RuntimeError(f"[FAIL] {label} 锚点数 {n}（期望1）")
    return text.replace(old, new, 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--worker", required=True)
    ap.add_argument("--html", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    js = Path(args.js).read_text(encoding="utf-8")
    wk = Path(args.worker).read_text(encoding="utf-8")
    out, html_path = Path(args.out), Path(args.html)

    if "window.__piContainerFrame = function" in js:
        print("[SKIP] 已打 v25 补丁")
        return 0

    s1 = js.find("window.__piContainerOpen = function () {")
    s3 = js.find("// [优化 3/4·skills]", s1)
    if s1 < 0 or s3 < 0 or s3 <= s1:
        raise RuntimeError(f"[FAIL] bundle 锚点异常 s1={s1} s3={s3}")
    js = js[:s1] + BRIDGE_AND_PANEL + js[s3:]

    wk = once(wk, OLD_COI, NEW_COI, "COI 开关")
    wk = once(wk, OLD_COEP, NEW_COEP, "主页面 COEP")

    new_name = "index-" + sha10(js.encode("utf-8")) + ".js"
    (out / new_name).write_text(js, encoding="utf-8")
    Path(args.worker).write_text(wk, encoding="utf-8")
    html = html_path.read_text(encoding="utf-8")
    if Path(args.js).name not in html:
        raise RuntimeError("[FAIL] index.html 未引用基线 bundle")
    html_path.write_text(html.replace(Path(args.js).name, new_name), encoding="utf-8")

    print("[OK] v25 补丁完成")
    print(f"  新 bundle: {new_name}")
    print(f"  sha256: {hashlib.sha256(js.encode()).hexdigest()}")
    print("  宿主桥: 隐藏 iframe（无弹窗跳转），__piContainerFrame")
    print("  预览: 右下角小窗 + 点击放大，按钮精简为 放大/关闭，配色用站点变量")
    print("  worker: 主页面 COOP same-origin + COEP credentialless")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as e:
        print(str(e), file=sys.stderr)
        raise SystemExit(2)
