#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v23 WebContainer 部署工具补丁（确定性 / 可回滚）

目标：让 Agent 通过宿主 realm 的 deploy 工具间接调用 WebContainer，
      启动 dev server 并把预览 URL 回灌到前端 iframe 卡片。

改动面：
  1. 前端 bundle：新增 deploy 工具 + window.__piContainerDeploy 宿主桥
     + 4 处工具白名单 + 提示词/技能文案同步 + 预览卡片渲染
  2. Worker 源码 src/index.js：ASSET_CSP 放行 webcontainer 域名；
     /container 页新增 serve()（server-ready 回传 URL，不杀常驻进程）

产物：新哈希 bundle + index.html 引用更新（与既有 patch_* 脚本同风格）。

用法：
  python3 scripts/patch_deploy_v23.py \
      --js tests/fixtures/legacy-index/index-ca374d806f.js \
      --worker src/index.js \
      --html public/index.html \
      --out public/assets
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

# ---------- 前端 bundle 注入片段 ----------

BRIDGE = r'''// v23: 宿主侧 WebContainer 部署桥（模型只能经 deploy 工具间接使用）
window.__piContainerDeploy = function (spec) {
  spec = spec || {};
  var token = 'dep-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  var w = null;
  try { w = window.open('/container?standalone=1', 'pi-container'); } catch (e) {}
  if (!w) return Promise.resolve({ error: '弹窗被拦截：请允许本站弹窗后重试' });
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
      w.postMessage(Object.assign({}, spec, { __piContainer: 'serve', token: token }), '*');
    }
    window.addEventListener('message', on);
    setTimeout(send, 1500);
  });
};
'''

TOOL = r'''    {
      name: "deploy",
      label: "部署预览",
      description: "把 /workspace 中的项目挂载到浏览器内 WebContainer，安装依赖并启动开发服务器，返回可访问预览地址并在前端打开预览卡片。仅当用户明确要求运行/部署/预览项目时调用。",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "启动命令，默认 npm" },
          args: { type: "array", items: { type: "string" }, description: '例如 ["run","dev"]' },
          install: { type: "boolean", description: "启动前是否执行 npm install，默认 true" }
        }
      },
      async execute(y, f) {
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
      }
    },
'''

# 4 处工具白名单锚点（均已确认在基线中唯一）
ALLOW_ANCHORS = [
    ('"crawl",\n    "extension",\n  ],', '"crawl",\n    "deploy",\n    "extension",\n  ],'),
    ('"crawl", "extension"];', '"crawl", "deploy", "extension"];'),
    ('"crawl",\n                      "extension",\n                    ]', '"crawl",\n                      "deploy",\n                      "extension",\n                    ]'),
    ('"crawl",\n              "extension",\n            ]', '"crawl",\n              "deploy",\n              "extension",\n            ]'),
]

PROMPT_PATCHES = [
    ('没有 fetch / browse / http / webcontainer / __piContainerRun 等工具',
     '没有 fetch / browse / http 等工具；运行/部署/预览 Node 项目请调用 deploy 工具（宿主侧 WebContainer 桥），不要在 shell 里试探 window'),
    ('你的工具集里没有 webcontainer / `__piContainerRun`',
     '你的工具集通过 deploy 工具间接使用 WebContainer / `__piContainerRun`'),
    ('模型侧没有可调用的容器工具', '模型侧通过 deploy 工具调用容器'),
    ('npm / Node / 多文件工程请见上一条', 'npm / Node / 多文件工程请调用 deploy 工具'),
    ('preview/skill/shell/grep/find/extract',
     'preview/skill/shell/grep/find/extract/deploy'),
    ('先加载 skill「webcontainer-runtime」改用 WebContainer 运行时',
     '直接调用 deploy 工具启动 WebContainer 运行时'),
    ('模型本身没有对应工具，不要为了运行 Node 而加载它去试探',
     '模型通过 deploy 工具间接使用，不要为了运行 Node 而手工试探'),
]

# ---------- Worker 源码注入片段 ----------

SERVE = r'''
  var servers = Object.create(null);
  function serve(d) {
    var token = d.token, started = Date.now(), logs = [];
    function progress(msg) {
      out({ type: 'pi-container-progress', token: token, message: msg });
      log('[serve] ' + msg);
    }
    var flat = {};
    Object.keys(d.files || {}).forEach(function (k) { flat[k] = d.files[k]; });
    return ensureBoot()
      .then(function () {
        progress('mount ' + Object.keys(flat).length + ' files');
        return wc.mount(toTree(flat));
      })
      .then(function () {
        var cmd = d.command || 'npm';
        var args = d.args || ['run', 'dev'];
        progress('spawn ' + cmd + ' ' + args.join(' '));
        return wc.spawn(cmd, args, { cwd: d.cwd || '/workspace' });
      })
      .then(function (proc) {
        servers[token] = proc;
        var reader = proc.output.getReader();
        (function pump() {
          return reader.read().then(function (r) {
            if (r.done) return;
            if (r.value) logs.push(String(r.value));
            return pump();
          });
        })();
        return new Promise(function (resolve) {
          var timer = setTimeout(function () {
            var res = { type: 'pi-container-server', token: token,
                        error: 'server-ready timeout', logs: logs, durationMs: Date.now() - started };
            out(res); resolve(res);
          }, Math.min(Number(d.readyTimeoutMs) || 180000, 300000));
          wc.on('server-ready', function (port, url) {
            clearTimeout(timer);
            var res = { type: 'pi-container-server', token: token, url: url, port: port,
                        logs: logs, durationMs: Date.now() - started };
            out(res); log('[serve] server-ready ' + url);
            resolve(res);
          });
          proc.exit.then(function (code) {
            out({ type: 'pi-container-exit', token: token, exitCode: code, logs: logs });
          });
        });
      })
      .catch(function (e) {
        var msg = String(e && e.message || e);
        var res = { type: 'pi-container-server', token: token, error: msg, logs: logs };
        out(res); return res;
      });
  }
'''

WORKER_ANCHORS = [
    ("\"frame-src 'self'\",", "\"frame-src 'self' https://*.webcontainer.io https://*.stackblitz.io\","),
    ("    if (d.__piContainer === 'run') { run(d); return; }",
     "    if (d.__piContainer === 'run') { run(d); return; }\n"
     "    if (d.__piContainer === 'serve') { serve(d); return; }\n"
     "    if (d.__piContainer === 'stop') {\n"
     "      var sp = servers[d.token]; if (sp) { try { sp.kill(); } catch (err) {} }\n"
     "      delete servers[d.token]; status(); return;\n"
     "    }"),
    ("  window.__piContainerRun = run;", "  window.__piContainerRun = run;\n  window.__piContainerServe = serve;"),
]


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def replace_once(text, old, new, label):
    n = text.count(old)
    if n != 1:
        raise RuntimeError(f"[FAIL] {label} 锚点数为 {n}（期望 1），拒绝打补丁")
    return text.replace(old, new, 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True, help="基线前端 bundle")
    ap.add_argument("--worker", required=True, help="src/index.js")
    ap.add_argument("--html", required=True, help="public/index.html")
    ap.add_argument("--out", required=True, help="静态资源输出目录")
    args = ap.parse_args()

    js_path, wk_path = Path(args.js), Path(args.worker)
    js = js_path.read_text(encoding="utf-8")
    wk = wk_path.read_text(encoding="utf-8")
    out, html_path = Path(args.out), Path(args.html)

    if "name: \"deploy\"" in js:
        print("[SKIP] bundle 已含 deploy 工具；如需重打请从基线恢复")
        return 0

    # --- 1. bundle: 工具白名单 ---
    for i, (old, new) in enumerate(ALLOW_ANCHORS, 1):
        js = replace_once(js, old, new, f"allowlist#{i}")

    # --- 2. bundle: 宿主桥 ---
    js = replace_once(js, "};\n// [优化 3/4·skills]", "};\n" + BRIDGE + "// [优化 3/4·skills]", "bridge")

    # --- 3. bundle: 工具定义 ---
    js = replace_once(js, '    {\n      name: "extension"', TOOL + '    {\n      name: "extension"', "tool")

    # --- 4. bundle: 提示词/技能文案 ---
    changed = []
    for old, new in PROMPT_PATCHES:
        n = js.count(old)
        if n:
            js = js.replace(old, new)
            changed.append((old[:24], n))

    # --- 5. worker: CSP + serve ---
    for old, new in WORKER_ANCHORS:
        wk = replace_once(wk, old, new, "worker:" + old[:24])
    run_case = "    if (d.__piContainer === 'run') { run(d); return; }"
    pos = wk.find(run_case)
    listener = wk.rfind("  window.addEventListener('message', function (e) {", 0, pos)
    if listener < 0:
        raise RuntimeError("[FAIL] 找不到容器消息监听器")
    wk = wk[:listener] + SERVE + "\n" + wk[listener:]

    # --- 6. 写产物 ---
    new_hash = sha10(js.encode("utf-8"))
    new_name = f"index-{new_hash}.js"
    (out / new_name).write_text(js, encoding="utf-8")
    wk_path.write_text(wk, encoding="utf-8")

    html = html_path.read_text(encoding="utf-8")
    if js_path.name not in html:
        raise RuntimeError(f"[FAIL] index.html 未引用 {js_path.name}")
    html_path.write_text(html.replace(js_path.name, new_name), encoding="utf-8")

    print("[OK] v23 补丁完成")
    print(f"  基线 bundle: {js_path.name}")
    print(f"  新 bundle:   {new_name}")
    print(f"  bundle sha256: {hashlib.sha256(js.encode()).hexdigest()}")
    print(f"  worker 更新: {wk_path}")
    print(f"  index.html -> {new_name}")
    print(f"  白名单: 4 处 / 提示词替换: {changed}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as e:
        print(str(e), file=sys.stderr)
        raise SystemExit(2)
