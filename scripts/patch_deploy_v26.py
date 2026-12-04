#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v26 预览面板内联到对话流

反馈：v25 的预览小窗用 position:fixed 浮在底部，遮住了输入框；应当长在对话里、
跟随对话气泡滚动，只有用户主动点击放大时才覆盖。

改动：整体替换 window.__piDeployPanel 函数（接口 open/ready/error/close 不变）：
  - 默认内联：挂载到 #__stream-slot .pi-cards（当前流式助手消息里的卡片容器），
    找不到则退到 #conversation .message-list 末尾。面板 width:100%，不再 fixed 全屏。
  - 放大态：用户点击标题栏/⤢ 才加 .expanded 临时 fixed 覆盖，⤡/遮罩还原。
  - 抗重渲染：MutationObserver 检测到面板节点被落库重渲染移出 DOM 时，
    用保存的最后状态重建并挂到对话列表末尾，预览结果不丢。

用法：
  python3 scripts/patch_deploy_v26.py \
      --js tests/fixtures/legacy-index/index-33e10bcd40.js \
      --worker src/index.js \
      --html public/index.html \
      --out public/assets
"""
import argparse
import hashlib
import sys
from pathlib import Path

PANEL = r'''window.__piDeployPanel = function (action, payload) {
  var id = 'pi-deploy-panel';
  var el = document.getElementById(id);
  // 保存最后一次状态，供落库重渲染后重建
  if (action !== 'close' && action !== '__probe__') {
    window.__piDeployState = { action: action, payload: payload || null };
  }
  if (action === 'close') {
    if (el) { el.hidden = true; el.classList.remove('expanded'); }
    return;
  }
  function mountTarget() {
    var slot = document.getElementById('__stream-slot');
    if (slot) {
      var cards = slot.querySelector('.pi-cards');
      if (!cards) {
        cards = document.createElement('div');
        cards.className = 'pi-cards';
        var consoleEl = slot.querySelector('.pi-console');
        if (consoleEl) slot.insertBefore(cards, consoleEl); else slot.appendChild(cards);
      }
      return cards;
    }
    var list = document.querySelector('#conversation .message-list');
    if (list) return list;
    var conv = document.getElementById('conversation');
    return conv || document.body;
  }
  function ensureCss() {
    if (document.getElementById('pi-deploy-panel-css')) return;
    var css = document.createElement('style');
    css.id = 'pi-deploy-panel-css';
    css.textContent = `\
#pi-deploy-panel{font:inherit;width:100%;position:relative;max-width:100%}
#pi-deploy-panel[hidden]{display:none!important}
#pi-deploy-panel .pi-dp-scrim{display:none;position:fixed;inset:0;background:var(--scrim,rgba(0,0,0,.5));z-index:9997}
#pi-deploy-panel.expanded .pi-dp-scrim{display:block}
#pi-deploy-panel .pi-dp-card{position:relative;width:100%;height:300px;display:flex;flex-direction:column;background:var(--card,#141414);color:var(--ink,#f4f4f4);border:1px solid var(--hairline,#2b2b2b);border-radius:var(--pi-radius,12px);overflow:hidden}
#pi-deploy-panel.expanded{position:fixed;inset:0;z-index:9998;pointer-events:none;width:auto}
#pi-deploy-panel.expanded .pi-dp-card{position:absolute;right:50%;bottom:50%;transform:translate(50%,50%);width:min(1120px,94vw);height:min(780px,90vh);pointer-events:auto;box-shadow:0 24px 80px rgba(0,0,0,.55)}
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
  }
  function watch() {
    if (window.__piDeployWatch) return;
    window.__piDeployWatch = true;
    try {
      new MutationObserver(function () {
        var e = document.getElementById(id);
        if (e) return; // 仍在 DOM 中
        var st = window.__piDeployState;
        if (!st) return;
        // 面板被落库重渲染冲掉：用最后状态重建，挂到对话列表末尾
        try { window.__piDeployPanel(st.action, st.payload); } catch (err) {}
      }).observe(document.body, { childList: true, subtree: true });
    } catch (err) {}
  }
  if (!el) {
    ensureCss();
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
    mountTarget().appendChild(el);
    watch();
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
  // 若节点存在却不在文档里（刚被重建前的旧引用），重新挂载
  if (el && !document.contains(el)) mountTarget().appendChild(el);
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


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--worker", required=True)
    ap.add_argument("--html", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    js = Path(args.js).read_text(encoding="utf-8")
    out, html_path = Path(args.out), Path(args.html)
    if "window.__piDeployState" in js:
        print("[SKIP] 已打 v26 补丁")
        return 0

    s = js.find("window.__piDeployPanel = function (action, payload) {")
    e = js.find("// [优化 3/4·skills]", s)
    if s < 0 or e < 0 or e <= s:
        raise RuntimeError(f"[FAIL] 面板锚点异常 s={s} e={e}")
    js = js[:s] + PANEL + js[e:]

    new_name = "index-" + sha10(js.encode("utf-8")) + ".js"
    (out / new_name).write_text(js, encoding="utf-8")
    html = html_path.read_text(encoding="utf-8")
    if Path(args.js).name not in html:
        raise RuntimeError("[FAIL] index.html 未引用基线 bundle")
    html_path.write_text(html.replace(Path(args.js).name, new_name), encoding="utf-8")

    print("[OK] v26 补丁完成")
    print(f"  新 bundle: {new_name}")
    print("  预览面板内联到 #__stream-slot .pi-cards，跟随对话滚动，不遮输入框")
    print("  放大才临时覆盖；MutationObserver 抗落库重渲染")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as e:
        print(str(e), file=sys.stderr)
        raise SystemExit(2)
