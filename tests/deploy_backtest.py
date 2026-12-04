#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v23 WebContainer 部署工具回测器

从**实际产物**提取 deploy 工具对象与 /container 的 serve() 源码，
在 Node 沙箱回放确定性用例，用独立于被测代码的 oracle 复算期望值，逐项比对。

校验层次：
  A. 产物完整性：白名单 4 处 / 工具唯一 / 宿主桥 / 预览卡片 / CSP / serve 接线
  B. 工具行为：缺 package.json / 安装失败 / 成功默认值 / skip install / 自定义命令 / 无 URL
  C. 容器行为：server-ready 回传 / boot 失败 / spawn 失败 / 超时
  D. 独立 oracle 交叉验证

用法：
  python3 tests/deploy_backtest.py \
      --js tests/fixtures/legacy-index/index-0948cf6b12.js \
      --worker src/index.js \
      --out reports/deploy-backtest-v23
"""
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

NODE = "node"


def extract_balanced(text, start):
    depth = 0
    i = start
    in_str = None
    esc = False
    while i < len(text):
        c = text[i]
        if in_str:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == in_str:
                in_str = None
        else:
            if c in ("'", '"', "`"):
                in_str = c
            elif c == "{":
                depth += 1
            elif c == "}":
                depth -= 1
                if depth == 0:
                    return i + 1
        i += 1
    raise RuntimeError("括号未配平")


def extract_tool(js):
    marker = '    {\n      name: "deploy"'
    start = js.find(marker)
    if start < 0:
        raise RuntimeError("未找到 deploy 工具对象")
    brace = js.find("{", start)
    return js[start:extract_balanced(js, brace)]


def extract_serve(wk):
    marker = "  function serve(d) {"
    start = wk.find(marker)
    if start < 0:
        raise RuntimeError("未找到 serve()")
    brace = wk.find("{", start)
    return wk[start:extract_balanced(wk, brace)]


def extract_js_function(js, marker):
    start = js.find(marker)
    if start < 0:
        raise RuntimeError("未找到 JS 函数: " + marker)
    brace = js.find("{", start)
    return js[start:extract_balanced(js, brace)]


TOOL_HARNESS = r"""
const tool = __TOOL_SRC__;
let calls, state, seArgs;
global.te = async (sid) => state.rows;
global.t = () => ({ sessionId: 's1' });
global.X = (msg) => ({ content: [{ type: 'text', text: '错误：' + msg }], details: { error: msg }, isError: true });
global.de = (text, details) => ({ content: [{ type: 'text', text: text }], details: details });
global.Se = (...a) => { calls.se++; seArgs = a; };
global.I = (s) => String(s);
global.window = {
  __piContainerRun: async (spec) => { calls.install++; calls.installSpec = spec; return state.installResult || {}; },
  __piContainerDeploy: async (spec) => { calls.deploy++; calls.deploySpec = spec; return state.deployResult || {}; },
  __piDeployPanel: (a, p) => { calls.panel.push({ action: a, payload: p || null }); }
};
const cases = __CASES__;
(async () => {
  const out = [];
  for (const c of cases) {
    calls = { install: 0, deploy: 0, se: 0, panel: [] };
    seArgs = null;
    state = { rows: c.rows, installResult: c.installResult || {}, deployResult: c.deployResult || {} };
    let res;
    try { res = await tool.execute({}, c.args); } catch (e) { res = { __throw: String(e) }; }
    const sp = calls.installSpec;
    const dp = calls.deploySpec;
    out.push({
      name: c.name,
      isError: !!res.isError,
      text: (res.content && res.content[0] && res.content[0].text) || '',
      previewUrl: (res.details && res.details.previewUrl) || null,
      installCalls: calls.install,
      deployCalls: calls.deploy,
      seCalls: calls.se,
      installCmd: sp ? [sp.command].concat(sp.args || []) : null,
      deployCmd: dp ? [dp.command].concat(dp.args || []) : null,
      mountedPaths: dp ? Object.keys(dp.files || {}).sort() : [],
      seIframe: !!seArgs && String(seArgs[2] || '').indexOf('<iframe') >= 0
        && String(seArgs[2] || '').indexOf('allow-scripts allow-same-origin') >= 0,
      panelActions: calls.panel.map((x) => x.action),
      panelReadyUrl: (calls.panel.find((x) => x.action === 'ready') || {}).payload
        ? (calls.panel.find((x) => x.action === 'ready').payload.url || null) : null,
      threw: res.__throw || null,
    });
  }
  console.log(JSON.stringify(out, null, 2));
})();
"""


BRIDGE_HARNESS = r"""
let state, listeners, posted, timers, frameEl;
function mkFrame() {
  if (!frameEl) {
    frameEl = {
      id: '', src: '', attrs: {}, tabIndex: 0, style: { cssText: '' },
      contentWindow: {
        postMessage: (msg, target) => { posted.push({ msg: msg, target: target }); },
        __mark: 'FRAME_WIN'
      },
      setAttribute: function (k, v) { this.attrs[k] = v; },
      getAttribute: function (k) { return this.attrs[k]; },
      addEventListener: function () {}
    };
  }
  return frameEl;
}
global.document = {
  getElementById: (id) => id === '__pi-container-frame' ? frameEl : null,
  createElement: (tag) => { var f = mkFrame(); f.id = '__pi-container-frame'; return f; },
  body: { appendChild: (e) => {} },
  documentElement: {},
  head: { appendChild: () => {} }
};
global.window = {
  addEventListener: (ev, fn) => { if (ev === 'message') listeners.push(fn); },
  removeEventListener: (ev, fn) => { listeners = listeners.filter((f) => f !== fn); },
  __piContainerFrame: null
};
global.setTimeout = (fn, ms) => { timers.push({ fn: fn, ms: ms }); return timers.length; };
global.clearTimeout = (id) => { if (id) timers[id - 1] = null; };
global.Date = Date;
global.Object = Object;
global.Promise = Promise;
// 注入提取自真实产物的宿主桥源码（含真实 __piContainerFrame）
__FRAME_SRC__
__RUN_SRC__
__DEPLOY_SRC__
function fire(msg, source, onList) {
  const e = { data: msg, source: source };
  (onList || listeners).slice().forEach((fn) => fn(e));
}
function flushTimers() { timers.slice().forEach((t) => { if (t) t.fn(); }); }
const cases = __CASES__;
(async () => {
  const out = [];
  for (const c of cases) {
    state = c; listeners = []; posted = []; timers = []; frameEl = null;
    const token = c.kind === 'run' ? 'rk' : 'dk';
    const p = c.kind === 'run'
      ? window.__piContainerRun({ files: { '/workspace/a': 'x' }, token: 'rk' })
      : window.__piContainerDeploy({ files: {}, token: 'dk' });
    // 触发 ready（让桥把 spec 发出去），随后按"真实发出的 token"回执
    const fw = frameEl && frameEl.contentWindow;
    fire({ __piContainerReady: true }, fw);
    const sentMsg = posted.length ? posted[0].msg : null;
    const sentToken = sentMsg ? sentMsg.token : null;
    const type = c.kind === 'run' ? 'pi-container-result' : 'pi-container-server';
    if (!c.noReply) fire({ type: type, token: c.badToken ? 'wrong' : sentToken, url: 'https://abc.webcontainer.io', port: 5173, logs: [] }, fw);
    // 推进定时器（send 兜底 + 超时）。超时回调会触发 error 分支
    flushTimers();
    const finalRes = await p;
    out.push({
      name: c.name,
      frameCreated: !!frameEl,
      frameSrc: frameEl ? frameEl.src : '',
      coiAllow: frameEl ? frameEl.attrs['allow'] : '',
      postCount: posted.length,
      postKind: sentMsg ? sentMsg.__piContainer : null,
      postTokenMatch: !!sentToken && (c.kind === 'run' ? sentToken === 'rk' : sentToken.indexOf('dep-') === 0),
      resolvedUrl: finalRes.url || null,
      resolvedError: finalRes.error || null,
      listenersCleared: listeners.length === 0
    });
  }
  console.log(JSON.stringify(out, null, 2));
})();
"""


SERVE_HARNESS = r"""
__SERVE_SRC__
var servers = Object.create(null);
let calls, state, emitted, timers;
global.out = (m) => { emitted.push(m); };
global.log = (s) => {};
global.showStage = (...a) => { calls.showStage = a; };
global.showLogs = () => { calls.showLogs = true; };
global.toTree = (flat) => ({ __tree: Object.keys(flat).length });
global.ensureBoot = () => state.bootFail
  ? Promise.reject(new Error('boot fail'))
  : Promise.resolve();
global.setTimeout = (fn, ms) => { timers.push({ fn: fn, ms: ms }); return timers.length; };
global.clearTimeout = (id) => { if (id) timers[id - 1] = null; };
global.wc = {
  mount: async (tree) => { calls.mount = tree; return true; },
  spawn: async (cmd, args, opts) => {
    if (state.spawnFail) throw new Error('spawn fail');
    calls.spawn = { cmd: cmd, args: args, opts: opts };
    let reads = 0;
    return {
      output: { getReader: () => ({ read: async () => {
        reads++;
        return reads === 1 ? { done: false, value: 'server up\n' } : { done: true };
      } }) },
      exit: new Promise(() => {})
    };
  },
  on: (ev, cb) => {
    if (ev === 'server-ready' && !state.noServer) cb(5173, 'https://abc.webcontainer.io');
  }
};
const cases = __CASES__;
(async () => {
  const out = [];
  for (const c of cases) {
    calls = {}; emitted = []; timers = [];
    state = { bootFail: !!c.bootFail, spawnFail: !!c.spawnFail, noServer: !!c.noServer };
    const p = serve(c.spec);
    if (c.fireTimers) {
      await new Promise((r) => process.nextTick(r));
      await new Promise((r) => process.nextTick(r));
      timers.forEach((t) => { if (t) t.fn(); });
    }
    const res = await p;
    out.push({
      name: c.name,
      url: res.url || null,
      error: res.error || null,
      type: res.type,
      mountFiles: calls.mount ? calls.mount.__tree : null,
      spawnCmd: calls.spawn ? [calls.spawn.cmd].concat(calls.spawn.args || []) : null,
      serverMsg: emitted.some((m) => m.type === 'pi-container-server'),
      stageMode: calls.showStage ? calls.showStage[0] : null,
      stageUrl: calls.showStage ? (calls.showStage[1] || null) : null,
      logCollected: (res.logs || []).join('').indexOf('server up') >= 0,
      tokensAllMatch: emitted.every((m) => !m.token || m.token === c.spec.token),
    });
  }
  console.log(JSON.stringify(out, null, 2));
})();
"""


def run_node(harness, cases, **repls):
    src = harness
    for k, v in repls.items():
        src = src.replace("__" + k + "__", v)
    src = src.replace("__CASES__", json.dumps(cases, ensure_ascii=False))
    p = subprocess.run([NODE, "-e", src], capture_output=True, text=True, timeout=60)
    if p.returncode != 0:
        raise RuntimeError("Node 回放失败: " + p.stderr[:1000])
    return json.loads(p.stdout)


def tool_oracle(c):
    """独立复算 deploy 工具的期望结果"""
    has_pkg = any(r.get("path") == "/workspace/package.json" and not r.get("blob") for r in c["rows"])
    if not has_pkg:
        return {"isError": True, "install": 0, "deploy": 0, "se": 0, "url": None,
                "mounted": [], "cmd": None, "panel": ["open", "error"], "panelUrl": None}
    install = c["args"].get("install") is not False
    if install and c.get("installResult", {}).get("error"):
        return {"isError": True, "install": 1, "deploy": 0, "se": 0, "url": None,
                "mounted": [], "cmd": None, "panel": ["open", "error"], "panelUrl": None}
    dep = c.get("deployResult", {})
    mounted = sorted(r["path"] for r in c["rows"]
                     if not r.get("blob") and r["path"].startswith("/workspace/")
                     and r["path"] != "/workspace/artifacts.md")
    cmd = [c["args"].get("command", "npm")] + list(c["args"].get("args", ["run", "dev"]))
    if dep.get("error") or not dep.get("url"):
        return {"isError": True, "install": 1 if install else 0, "deploy": 1, "se": 0,
                "url": None, "mounted": mounted, "cmd": cmd,
                "panel": ["open", "error"], "panelUrl": None}
    return {"isError": False, "install": 1 if install else 0, "deploy": 1, "se": 0,
            "url": dep["url"], "mounted": mounted, "cmd": cmd,
            "panel": ["open", "ready"], "panelUrl": dep["url"]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--worker", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    js = Path(args.js).read_text(encoding="utf-8")
    wk = Path(args.worker).read_text(encoding="utf-8")
    outdir = Path(args.out)
    outdir.mkdir(parents=True, exist_ok=True)

    # v25 新增：隐藏 iframe 桥 + 小窗 + 无弹窗跳转 + 主页面 COI
    has_popup_nav = ('window.open("/container' in js) or ("window.open('/container" in js)
    integrity = {
        "v25::无容器弹窗跳转": not has_popup_nav,
        "v25::隐藏 iframe 桥": js.count("window.__piContainerFrame = function") == 1
                        and "embed=1" in js
                        and "cross-origin-isolated" in js,
        "v25::桥用 iframe.contentWindow": js.count("var host = window.__piContainerFrame();") == 2
                                 and js.count("var w = host.contentWindow;") == 2,
        "v26::内联对话流": "__stream-slot" in js and "mountTarget" in js
                        and ".pi-cards" in js and "#conversation .message-list" in js,
        "v26::抗重渲染": "MutationObserver" in js and "window.__piDeployState" in js,
        "v26::默认内联非全屏": "#pi-deploy-panel .pi-dp-card{position:relative" in js
                        and "#pi-deploy-panel.expanded" in js,
        "v25::预览小窗": js.count("pi-dp-card") >= 2 and "pi-dp-scrim" in js,
        "v25::按钮精简_放大": 'data-act="toggle"' in js and "setExpanded" in js,
        "v25::按钮精简_关闭": 'data-act="close"' in js and "new窗口打开" not in js and "新窗口打开" not in js,
        "v25::配色随主题": "var(--card" in js and "var(--ink" in js and "var(--pi-brand" in js,
        "worker::主页面 credentialless": "var CONTAINER_INLINE_COI = true;" in wk
                                  and 'headers.set("Cross-Origin-Embedder-Policy", "credentialless")' in wk,
        "bundle::deploy 工具唯一": js.count('name: "deploy"') == 1,
        "bundle::白名单#1": js.count('"deploy",\n    "extension"') == 1,
        "bundle::白名单#2": js.count('"crawl", "deploy", "extension"];') == 1,
        "bundle::白名单#3": js.count('"deploy",\n                      "extension"') == 1,
        "bundle::白名单#4": js.count('"deploy",\n              "extension"') == 1,
        "bundle::宿主桥唯一": js.count("window.__piContainerDeploy = function") == 1,
        "bundle::部署预览面板": js.count("window.__piDeployPanel = function") == 1,
        "bundle::面板 open": js.count("panel('open')") == 1,
        "bundle::面板 ready": js.count("panel('ready'") == 1,
        "bundle::面板 error": js.count("panel('error'") == 1,
        "bundle::提示词已更新": '运行/部署/预览 Node 项目请调用 deploy 工具' in js
                       and '没有 fetch / browse / http / webcontainer / __piContainerRun 等工具' not in js,
        "worker::CSP 放行 webcontainer": "frame-src 'self' https://*.webcontainer.io" in wk,
        "worker::serve 唯一": wk.count("function serve(d) {") == 1,
        "worker::serve 消息接线": wk.count("d.__piContainer === 'serve'") == 1,
        "worker::stop 消息接线": wk.count("d.__piContainer === 'stop'") == 1,
        "worker::serve 导出": wk.count("window.__piContainerServe = serve;") == 1,
        "worker::部署舞台": wk.count('id="stage"') == 1,
        "worker::预览 iframe": wk.count('id="pv"') == 1,
        "worker::成功切换到预览": wk.count("showStage('ready', url, port)") == 1,
        "worker::失败展示错误": wk.count("showStage('error', msg)") == 1,
    }
    for k, v in integrity.items():
        print(f"[{'PASS' if v else 'FAIL'}] 完整性::{k}")
    if not all(integrity.values()):
        return 2
    passed = sum(1 for v in integrity.values() if v)

    rows_base = [
        {"path": "/workspace/package.json", "content": "{}"},
        {"path": "/workspace/src/a.js", "content": "console.log(1)"},
        {"path": "/workspace/artifacts.md", "content": "- /workspace/src/a.js"},
    ]
    tool_cases = [
        {"name": "missing_package", "rows": [r for r in rows_base if "package.json" not in r["path"]],
         "args": {}, "installResult": {}, "deployResult": {}},
        {"name": "install_fail", "rows": rows_base, "args": {},
         "installResult": {"error": "E404 package not found"}, "deployResult": {}},
        {"name": "success_default", "rows": rows_base + [
            {"path": "/workspace/pic.png", "content": "x", "blob": True},
            {"path": "/library/other.js", "content": "y"}],
         "args": {}, "installResult": {},
         "deployResult": {"url": "https://abc.webcontainer.io", "port": 5173, "logs": ["ready"]}},
        {"name": "install_false", "rows": rows_base, "args": {"install": False},
         "installResult": {}, "deployResult": {"url": "https://abc.webcontainer.io", "port": 5173}},
        {"name": "custom_command", "rows": rows_base,
         "args": {"install": False, "command": "pnpm", "args": ["dev"]},
         "installResult": {}, "deployResult": {"url": "https://abc.webcontainer.io", "port": 3000}},
        {"name": "deploy_no_url", "rows": rows_base, "args": {},
         "installResult": {}, "deployResult": {"error": "server did not start"}},
    ]

    tool_src = extract_tool(js)
    tool_got = run_node(TOOL_HARNESS, tool_cases, TOOL_SRC=tool_src)
    tool_detail = []
    for c, g in zip(tool_cases, tool_got):
        exp = tool_oracle(c)
        ok = (g["isError"] == exp["isError"]
              and g["installCalls"] == exp["install"]
              and g["deployCalls"] == exp["deploy"]
              and g["seCalls"] == exp["se"]
              and (g["previewUrl"] or None) == exp["url"]
              and g["panelActions"] == exp["panel"]
              and g["panelReadyUrl"] == exp["panelUrl"]
              and g["mountedPaths"] == exp["mounted"]
              and (exp["cmd"] is None or g["deployCmd"] == exp["cmd"]))
        tool_detail.append({"name": c["name"], "pass": ok, "got": g, "expected": exp})
        print(f"[{'PASS' if ok else 'FAIL'}] 工具::{c['name']}")
        if not ok:
            print("    got=", json.dumps(g, ensure_ascii=False))
            print("    exp=", json.dumps(exp, ensure_ascii=False))
        passed += ok

    serve_cases = [
        {"name": "server_ready", "spec": {"token": "t1", "files": {"/workspace/a.js": "x"}},
         "bootFail": False, "spawnFail": False, "noServer": False, "fireTimers": False},
        {"name": "boot_error", "spec": {"token": "t2", "files": {}},
         "bootFail": True, "spawnFail": False, "noServer": False, "fireTimers": False},
        {"name": "spawn_error", "spec": {"token": "t3", "files": {}},
         "bootFail": False, "spawnFail": True, "noServer": False, "fireTimers": False},
        {"name": "timeout", "spec": {"token": "t4", "files": {}},
         "bootFail": False, "spawnFail": False, "noServer": True, "fireTimers": True},
    ]
    serve_src = extract_serve(wk)
    serve_got = run_node(SERVE_HARNESS, serve_cases, SERVE_SRC=serve_src)
    serve_detail = []
    for c, g in zip(serve_cases, serve_got):
        if c["name"] == "server_ready":
            ok = (g["url"] == "https://abc.webcontainer.io" and not g["error"]
                  and g["type"] == "pi-container-server" and g["serverMsg"]
                  and g["spawnCmd"] == ["npm", "run", "dev"]
                  and g["mountFiles"] == 1 and g["logCollected"] and g["tokensAllMatch"]
                  and g["stageMode"] == "ready" and g["stageUrl"] == "https://abc.webcontainer.io")
        elif c["name"] == "boot_error":
            ok = (g["error"] is not None and "boot fail" in g["error"]
                  and g["spawnCmd"] is None and g["stageMode"] == "error")
        elif c["name"] == "spawn_error":
            ok = (g["error"] is not None and "spawn fail" in g["error"]
                  and g["stageMode"] == "error")
        else:
            ok = (g["error"] == "server-ready timeout" and g["serverMsg"]
                  and g["stageMode"] == "error")
        serve_detail.append({"name": c["name"], "pass": ok, "got": g})
        print(f"[{'PASS' if ok else 'FAIL'}] 容器::{c['name']}")
        if not ok:
            print("    got=", json.dumps(g, ensure_ascii=False))
        passed += ok

    bridge_cases = [
        {"name": "run_ok", "kind": "run", "noReply": False, "badToken": False},
        {"name": "run_wrong_source", "kind": "run", "noReply": False, "badToken": True},
        {"name": "deploy_ok", "kind": "deploy", "noReply": False, "badToken": False},
        {"name": "deploy_no_reply", "kind": "deploy", "noReply": True, "badToken": False},
    ]
    frame_src = extract_js_function(js, "window.__piContainerFrame = function")
    run_src = extract_js_function(js, "window.__piContainerRun = function")
    dep_src = extract_js_function(js, "window.__piContainerDeploy = function")
    bridge_got = run_node(BRIDGE_HARNESS, bridge_cases,
                          FRAME_SRC=frame_src, RUN_SRC=run_src, DEPLOY_SRC=dep_src)
    bridge_detail = []
    for c, g in zip(bridge_cases, bridge_got):
        ok = (g["frameCreated"]
              and g["frameSrc"] == "/container?standalone=1&embed=1"
              and g["coiAllow"] == "cross-origin-isolated"
              and g["postCount"] >= 1
              and g["postTokenMatch"]
              and g["listenersCleared"])
        if c["name"].startswith("run"):
            ok = ok and g["postKind"] == "run"
        else:
            ok = ok and g["postKind"] == "serve"
        if c["badToken"] or c["noReply"]:
            ok = ok and g["resolvedError"] is not None
        else:
            ok = ok and g["resolvedUrl"] == "https://abc.webcontainer.io"
        bridge_detail.append({"name": c["name"], "pass": ok, "got": g})
        print(f"[{'PASS' if ok else 'FAIL'}] 桥接::{c['name']}")
        if not ok:
            print("    got=", json.dumps(g, ensure_ascii=False))
        passed += ok

    total = len(integrity) + len(tool_cases) + len(serve_cases) + len(bridge_cases)
    report = {
        "summary": {"passed": passed, "total": total,
                    "js": Path(args.js).name, "worker": Path(args.worker).name,
                    "js_sha256": hashlib.sha256(js.encode()).hexdigest(),
                    "worker_sha256": hashlib.sha256(wk.encode()).hexdigest()},
        "integrity": integrity,
        "tool_cases": tool_detail,
        "serve_cases": serve_detail,
        "bridge_cases": bridge_detail,
    }
    (outdir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    md = [
        "# v26 WebContainer 部署预览 · 回测报告", "",
        f"- 产物: `{Path(args.js).name}` / `{Path(args.worker).name}`",
        f"- JS SHA256: `{report['summary']['js_sha256']}`",
        f"- 结果: **{passed}/{total} PASS**", "",
        "## A. 产物完整性", "",
    ]
    md += [f"- [{'x' if v else ' '}] {k}" for k, v in integrity.items()]
    md += ["", "## B/C. 行为回放", "", "| 层 | 用例 | 结果 | 关键观测 |", "|---|---|---|---|"]
    for d in tool_detail:
        g = d["got"]
        md.append(f"| 工具 | {d['name']} | {'PASS' if d['pass'] else 'FAIL'} | "
                  f"install={g['installCalls']}, deploy={g['deployCalls']}, iframe={g['seIframe']} |")
    for d in serve_detail:
        g = d["got"]
        md.append(f"| 容器 | {d['name']} | {'PASS' if d['pass'] else 'FAIL'} | "
                  f"url={g['url']}, error={g['error']} |")
    for d in bridge_detail:
        g = d["got"]
        md.append(f"| 桥接 | {d['name']} | {'PASS' if d['pass'] else 'FAIL'} | "
                  f"kind={g['postKind']}, url={g['resolvedUrl']}, err={g['resolvedError']} |")
    md += ["", "## D. oracle 说明", "",
           "- 工具 oracle 独立复算：先判 package.json，再按 install 开关与安装结果决定是否进入 serve；"
           "文件白名单过滤 blob 与 artifacts.md。",
           "- 容器 oracle 独立复算：server-ready 必须回传 URL 且发出 pi-container-server；"
           "boot/spawn 失败走 error 分支；无 server-ready 时由定时器回传 timeout。"]
    (outdir / "report.md").write_text("\n".join(md), encoding="utf-8")

    print(f"\n结果: {passed}/{total} PASS")
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
