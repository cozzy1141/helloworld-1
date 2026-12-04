#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v24 部署预览 UI 补丁

目标：deploy 执行后直接弹出一个干净的预览窗口，里面显示 WebContainer 部署内容；
      成功后窗口切换为部署页面（iframe）。同时把 /container 页从日志壳改造成
      「部署中 → 部署成功 + 实时预览 iframe」的界面。

用法：
  python3 scripts/patch_deploy_v24.py \
      --js tests/fixtures/legacy-index/index-0948cf6b12.js \
      --worker src/index.js \
      --html public/index.html \
      --out public/assets
"""
import argparse
import hashlib
import sys
from pathlib import Path

PANEL = r'''// v24: 部署预览窗口（宿主 realm）
window.__piDeployPanel = function (action, payload) {
  var id = 'pi-deploy-panel';
  var el = document.getElementById(id);
  if (action === 'close') { if (el) el.parentNode.removeChild(el); return; }
  if (!el) {
    var css = document.createElement('style');
    css.id = 'pi-deploy-panel-css';
    css.textContent = ''
      + '#pi-deploy-panel{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;font:13px/1.5 system-ui,-apple-system,"PingFang SC",sans-serif}'
      + '#pi-deploy-panel .pi-dp-mask{position:absolute;inset:0;background:rgba(5,7,10,.66);backdrop-filter:blur(2px)}'
      + '#pi-deploy-panel .pi-dp-win{position:relative;width:min(1120px,94vw);height:min(820px,92vh);display:flex;flex-direction:column;background:#0f1115;color:#e6e8ec;border:1px solid #2b303b;border-radius:12px;overflow:hidden;box-shadow:0 24px 80px rgba(0,0,0,.55)}'
      + '#pi-deploy-panel .pi-dp-hd{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid #232833;background:#12151b}'
      + '#pi-deploy-panel .pi-dp-title{font-weight:600;font-size:14px}'
      + '#pi-deploy-panel .pi-dp-status{padding:2px 9px;border-radius:999px;border:1px solid #343841;color:#9aa3b2;font-size:12px}'
      + '#pi-deploy-panel .pi-dp-status.ok{color:#7ee2a8;border-color:#2c6a49;background:#10271d}'
      + '#pi-deploy-panel .pi-dp-status.err{color:#f0a5a5;border-color:#7a3b3b;background:#2a1515}'
      + '#pi-deploy-panel .pi-dp-spacer{flex:1}'
      + '#pi-deploy-panel button{background:#1c2029;color:#e6e8ec;border:1px solid #343841;border-radius:6px;padding:5px 11px;cursor:pointer;font:inherit}'
      + '#pi-deploy-panel button:hover{background:#262b36}'
      + '#pi-deploy-panel .pi-dp-body{flex:1;min-height:0;position:relative;background:#fff}'
      + '#pi-deploy-panel .pi-dp-body iframe{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff}'
      + '#pi-deploy-panel .pi-dp-msg{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:#0f1115;color:#8b95a6;text-align:center;padding:24px}'
      + '#pi-deploy-panel .pi-dp-spin{width:26px;height:26px;border:3px solid #2b2b2b;border-top-color:#5ae6a0;border-radius:50%;animation:pi-dp-spin .9s linear infinite}'
      + '@keyframes pi-dp-spin{to{transform:rotate(360deg)}}'
      + '#pi-deploy-panel .pi-dp-url{padding:7px 14px;border-top:1px solid #232833;background:#12151b;color:#6f7c90;font:12px/1.4 ui-monospace,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}';
    document.head.appendChild(css);
    el = document.createElement('div');
    el.id = id;
    el.innerHTML = ''
      + '<div class="pi-dp-mask" data-act="close"></div>'
      + '<section class="pi-dp-win" role="dialog" aria-label="WebContainer 部署预览">'
      + '<header class="pi-dp-hd"><span class="pi-dp-title">WebContainer 部署</span>'
      + '<span class="pi-dp-status" data-role="status">准备中…</span><span class="pi-dp-spacer"></span>'
      + '<button type="button" data-act="open">新窗口打开</button>'
      + '<button type="button" data-act="close">关闭</button></header>'
      + '<div class="pi-dp-body" data-role="body"></div>'
      + '<footer class="pi-dp-url" data-role="url">等待部署…</footer></section>';
    document.body.appendChild(el);
    el.addEventListener('click', function (e) {
      var a = e.target && e.target.getAttribute && e.target.getAttribute('data-act');
      if (a === 'close') window.__piDeployPanel('close');
      if (a === 'open') { var u = el.getAttribute('data-url') || ''; if (u) window.open(u, '_blank'); }
    });
  }
  var body = el.querySelector('[data-role="body"]');
  var status = el.querySelector('[data-role="status"]');
  var foot = el.querySelector('[data-role="url"]');
  if (action === 'open') {
    status.className = 'pi-dp-status'; status.textContent = '部署中…';
    body.innerHTML = '<div class="pi-dp-msg"><div class="pi-dp-spin"></div><div>正在挂载项目、安装依赖并启动开发服务器…</div></div>';
    foot.textContent = '等待 dev server 就绪…';
    el.setAttribute('data-url', '');
  } else if (action === 'ready') {
    var url = String((payload && payload.url) || '');
    var port = payload && payload.port;
    status.className = 'pi-dp-status ok';
    status.textContent = '部署成功' + (port ? ' · :' + port : '');
    body.innerHTML = '<iframe title="部署预览" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" src="' + url + '"></iframe>';
    foot.textContent = url;
    el.setAttribute('data-url', url);
  } else if (action === 'error') {
    status.className = 'pi-dp-status err'; status.textContent = '部署失败';
    body.innerHTML = '<div class="pi-dp-msg"><div style="font-size:15px;color:#f0a5a5">部署失败</div><div style="max-width:70%;word-break:break-word">' + String(payload || '') + '</div></div>';
    foot.textContent = '请检查项目结构与依赖后重试';
  }
};
'''

OLD_EXECUTE = r'''      async execute(y, f) {
        var sid = t().sessionId;
        var rows = await te(sid);
        var files = {};
        for (var r of rows) {
          if (r.blob || !r.path.startsWith("/workspace/")) continue;
          if (r.path === "/workspace/artifacts.md") continue;
          files[r.path] = r.content;
        }
        if (!files["/workspace/package.json"]) return X("未找到 /workspace/package.json，无法部署");
        if (f.install !== false) {
          var ir = await window.__piContainerRun({
            files: files, command: "npm", args: ["install"], timeoutMs: 180000
          });
          if (ir.error) return X("依赖安装失败：" + ir.error + "\n" + (ir.logs || []).join(""));
        }
        var res = await window.__piContainerDeploy({
          files: files, command: f.command || "npm", args: f.args || ["run", "dev"]
        });
        if (res.error || !res.url) return X("部署失败：" + (res.error || "未拿到预览地址"));
        try {
          Se("WebContainer 预览", res.url,
            '<iframe class="artifact-view-frame" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" src="' + I(res.url) + '"></iframe>',
            "artifact-view", true);
        } catch (e) {}
        return de("已启动 WebContainer 预览：" + res.url + "（端口 " + res.port + "）", {
          previewUrl: res.url, port: res.port, logs: res.logs
        });
      }'''

NEW_EXECUTE = r'''      async execute(y, f) {
        var panel = window.__piDeployPanel;
        function fail(msg) {
          try { if (panel) panel('error', msg); } catch (e) {}
          return X(msg);
        }
        try { if (panel) panel('open'); } catch (e) {}
        var sid = t().sessionId;
        var rows = await te(sid);
        var files = {};
        for (var r of rows) {
          if (r.blob || !r.path.startsWith("/workspace/")) continue;
          if (r.path === "/workspace/artifacts.md") continue;
          files[r.path] = r.content;
        }
        if (!files["/workspace/package.json"]) return fail("未找到 /workspace/package.json，无法部署");
        if (f.install !== false) {
          var ir = await window.__piContainerRun({
            files: files, command: "npm", args: ["install"], timeoutMs: 180000
          });
          if (ir.error) return fail("依赖安装失败：" + ir.error + "\n" + (ir.logs || []).join(""));
        }
        var res = await window.__piContainerDeploy({
          files: files, command: f.command || "npm", args: f.args || ["run", "dev"]
        });
        if (res.error || !res.url) return fail("部署失败：" + (res.error || "未拿到预览地址"));
        try { if (panel) panel('ready', { url: res.url, port: res.port }); } catch (e) {}
        return de("已启动 WebContainer 预览：" + res.url + "（端口 " + res.port + "）", {
          previewUrl: res.url, port: res.port, logs: res.logs
        });
      }'''

CONTAINER_CSS = r'''  #hint{color:#8b95a6;margin:8px 0 0;font-size:12px}
  .hidden{display:none !important}
  #stage{display:none;flex:1;min-height:0;flex-direction:column;gap:8px}
  #stage.on{display:flex}
  #stagebar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  #stagebar .grow{flex:1}
  #pvurl{color:#8b95a6;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:52vw}
  #pvwrap{flex:1;min-height:0;position:relative;border:1px solid #232833;border-radius:8px;overflow:hidden;background:#0f1115}
  #loading{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;color:#8b95a6;text-align:center;padding:20px}
  #loading .ring{width:26px;height:26px;border:3px solid #2b2b2b;border-top-color:#5ae6a0;border-radius:50%;animation:wcspin .9s linear infinite}
  @keyframes wcspin{to{transform:rotate(360deg)}}
  #pv{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff;display:none}
</style>'''

CONTAINER_HTML = r'''  </div>
  <div id="stage">
    <div id="stagebar">
      <span class="badge" id="b-deploy">\u90E8\u7F72\u4E2D</span>
      <span id="pvurl">\u6B63\u5728\u6302\u8F7D\u9879\u76EE\u3001\u5B89\u88C5\u4F9D\u8D56\u5E76\u542F\u52A8\u5F00\u53D1\u670D\u52A1\u5668\u2026</span>
      <span class="grow"></span>
      <button id="btn-new">\u65B0\u7A97\u53E3\u6253\u5F00</button>
      <button id="btn-logs">\u67E5\u770B\u65E5\u5FD7</button>
    </div>
    <div id="pvwrap">
      <div id="loading"><div class="ring"></div><div>\u6B63\u5728\u90E8\u7F72\u2026</div></div>
      <iframe id="pv" title="\u90E8\u7F72\u9884\u89C8" sandbox="allow-scripts allow-same-origin allow-forms allow-popups"></iframe>
    </div>
  </div>
  <pre id="log"></pre>'''

CONTAINER_HELPERS = r'''  function byId(id) { return document.getElementById(id); }
  function showStage(mode, url, port) {
    ['bar', 'log', 'hint'].forEach(function (id) { var e = byId(id); if (e) e.classList.add('hidden'); });
    var s = byId('stage'); if (s) s.classList.add('on');
    var b = byId('b-deploy'), l = byId('loading'), f = byId('pv'), u = byId('pvurl');
    if (mode === 'ready') {
      b.className = 'badge ok'; b.textContent = '\u90E8\u7F72\u6210\u529F';
      u.textContent = url + (port ? ' \u00B7 port ' + port : '');
      if (l) l.style.display = 'none';
      if (f) { f.style.display = 'block'; f.src = url; }
    } else if (mode === 'error') {
      b.className = 'badge bad'; b.textContent = '\u90E8\u7F72\u5931\u8D25';
      u.textContent = String(url || '');
      if (f) { f.style.display = 'none'; f.removeAttribute('src'); }
      if (l) { l.style.display = 'flex'; l.innerHTML = '<div style="color:#f0a5a5">\u90E8\u7F72\u5931\u8D25</div><div>' + String(url || '') + '</div>'; }
    } else {
      b.className = 'badge'; b.textContent = '\u90E8\u7F72\u4E2D';
      u.textContent = '\u6B63\u5728\u6302\u8F7D\u9879\u76EE\u3001\u5B89\u88C5\u4F9D\u8D56\u5E76\u542F\u52A8\u5F00\u53D1\u670D\u52A1\u5668\u2026';
      if (l) { l.style.display = 'flex'; l.innerHTML = '<div class="ring"></div><div>\u6B63\u5728\u90E8\u7F72\u2026</div>'; }
      if (f) { f.style.display = 'none'; f.removeAttribute('src'); }
    }
  }
  function showLogs() {
    var s = byId('stage'); if (s) s.classList.remove('on');
    ['bar', 'log', 'hint'].forEach(function (id) { var e = byId(id); if (e) e.classList.remove('hidden'); });
  }
  var logEl = document.getElementById('log');
  function log(s) {'''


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

    if "window.__piDeployPanel = function" in js:
        print("[SKIP] 已打 v24 补丁")
        return 0

    # bundle: 面板 + 工具改为驱动面板
    js = once(js, "};\n// [优化 3/4·skills]", "};\n" + PANEL + "// [优化 3/4·skills]", "panel")
    js = once(js, OLD_EXECUTE, NEW_EXECUTE, "execute")

    # worker: CSS / HTML / helper / 消息 / serve 回传
    wk = once(wk, "  #hint{color:#8b95a6;margin:8px 0 0;font-size:12px}\n</style>", CONTAINER_CSS, "css")
    wk = once(wk, "  </div>\n  <pre id=\"log\"></pre>", CONTAINER_HTML, "html")
    wk = once(wk, "  var logEl = document.getElementById('log');\n  function log(s) {", CONTAINER_HELPERS, "helpers")
    wk = once(wk, "    if (d.__piContainer === 'serve') { serve(d); return; }",
              "    if (d.__piContainer === 'serve') { showStage('loading'); serve(d); return; }", "serve-msg")
    wk = once(wk, "            out(res); log('[serve] server-ready ' + url);",
              "            showStage('ready', url, port);\n            out(res); log('[serve] server-ready ' + url);", "ready")
    wk = once(wk, "        out(res); return res;\n      });\n  }\n\n  window.addEventListener('message'",
              "        showStage('error', msg);\n        out(res); return res;\n      });\n  }\n\n  window.addEventListener('message'", "error")
    wk = once(wk, "      delete servers[d.token]; status(); return;",
              "      delete servers[d.token]; showLogs(); status(); return;", "stop")
    # 超时也展示错误
    old_timeout = "            var res = { type: 'pi-container-server', token: token,\n                        error: 'server-ready timeout', logs: logs, durationMs: Date.now() - started };\n            out(res); resolve(res);"
    new_timeout = "            var res = { type: 'pi-container-server', token: token,\n                        error: 'server-ready timeout', logs: logs, durationMs: Date.now() - started };\n            showStage('error', 'server-ready timeout');\n            out(res); resolve(res);"
    wk = once(wk, old_timeout, new_timeout, "timeout")

    new_name = "index-" + sha10(js.encode("utf-8")) + ".js"
    (out / new_name).write_text(js, encoding="utf-8")
    wk_path = Path(args.worker)
    wk_path.write_text(wk, encoding="utf-8")
    html = html_path.read_text(encoding="utf-8")
    if Path(args.js).name not in html:
        raise RuntimeError("[FAIL] index.html 未引用基线 bundle")
    html_path.write_text(html.replace(Path(args.js).name, new_name), encoding="utf-8")

    print("[OK] v24 补丁完成")
    print(f"  新 bundle: {new_name}")
    print(f"  sha256: {hashlib.sha256(js.encode()).hexdigest()}")
    print("  预览面板: window.__piDeployPanel(open|ready|error|close)")
    print("  /container: 部署中 → 部署成功 + iframe 实时预览")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as e:
        print(str(e), file=sys.stderr)
        raise SystemExit(2)
