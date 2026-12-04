#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v20 交付自检(delivery-check)回测器

从**实际产物 JS** 提取 delivery-check handler 与更新后的 long-task manifest 真实源码，
在 Node 沙箱回放确定性用例，用独立 oracle 复算期望决策，逐项比对。测的是产物本身。

校验层次：
  A. 产物完整性：语法、handler 唯一、manifest 含两条 finishTurn hook、内核锚点
  B. 行为回放：工具轮跳过 / 写入证据命中 / 路径证据 / 预览要求 / 缺失纠正 / 熔断
  C. 独立 oracle 交叉验证 + 与 evidence-check 共存(Decide OR 语义)

用法：
  python3 tests/delivery_check_backtest.py \
      --js tests/fixtures/legacy-index/index-ba300ec461.js \
      --out reports/delivery-check-backtest-v20
"""
import argparse, hashlib, json, re, subprocess
from pathlib import Path

NODE = "node"


def extract_balanced(js_text, start):
    depth = 0; i = start; in_str = None; esc = False
    while i < len(js_text):
        c = js_text[i]
        if in_str:
            if esc: esc = False
            elif c == "\\": esc = True
            elif c == in_str: in_str = None
        else:
            if c in ("'", '"', "`"):
                in_str = c
            elif c == "{": depth += 1
            elif c == "}":
                depth -= 1
                if depth == 0: return i + 1
        i += 1
    raise RuntimeError("括号未配平")


def extract_handler(js_text, marker='"delivery-check":'):
    p = js_text.find(marker)
    if p < 0: raise RuntimeError("未找到 " + marker)
    op = js_text.find("(", p); arrow = js_text.find("=>", op); body = js_text.find("{", arrow)
    end = extract_balanced(js_text, body)
    return js_text[op:arrow] + "=> " + js_text[body:end]


def extract_manifest(js_text):
    p = js_text.find("const __piLongTaskManifest =")
    brace = js_text.find("{", p)
    end = extract_balanced(js_text, brace)
    return js_text[p:end+1]


def build_harness(handler_src, manifest_src, cases):
    return f"""
const handler = {handler_src};
{manifest_src}
const cases = {json.dumps(cases, ensure_ascii=False)};
const out = [];
for (const c of cases) {{
  const ctx = c.ctx;
  const st = JSON.parse(JSON.stringify(c.st || {{}}));
  let patch;
  try {{ patch = handler(ctx, st, c.opts || {{}}); }} catch (e) {{ patch = {{ __throw: String(e) }}; }}
  out.push({{
    name: c.name,
    action: patch.action || null,
    msgs_delta: ((ctx && ctx.turnResult && ctx.turnResult.context && Array.isArray(ctx.turnResult.context.messages))
      ? ctx.turnResult.context.messages.length : 0) - c.base_msg_count,
    deliveryChecks: st.deliveryChecks || 0,
    injected: (patch.action === 'continue') ? (ctx.turnResult.context.messages.slice(-1)[0].content.slice(0, 30)) : null,
  }});
}}
const ft = __piLongTaskManifest.hooks.filter((h) => h.point === 'finishTurn');
console.log(JSON.stringify({{
  cases: out,
  finishTurnUses: ft.map((h) => h.use),
  finishTurnPriorities: ft.map((h) => h.priority),
  deliveryOpts: (ft.find((h) => h.use === 'delivery-check') || {{}}).opts,
}}, null, 2));
"""


def msg(role, content):
    return {"role": role, "content": [{"type": "text", "text": content}]}


def ctx(messages, tool_results=None):
    return {"turnResult": {"toolResults": tool_results or [],
                           "context": {"messages": messages}}}


def oracle(name, messages, tool_results, opts, st):
    """独立复算：终答轮 + 未熔断 + 证据缺口 -> continue, 注入1条；否则无动作。"""
    if tool_results and len(tool_results) > 0:
        return (None, 0)
    n = (st.get("deliveryChecks", 0) or 0) + 1
    maxr = int(opts.get("maxRetries", 1) or 1)
    if n > maxr:
        return (None, 0)
    tool_text = "\n".join(
        " ".join((b.get("text") or b.get("content") or "") for b in m.get("content", [])
                 if isinstance(b, dict)) if isinstance(m.get("content"), list)
        else (m.get("content") or "")
        for m in messages if m.get("role") == "toolResult")
    paths = opts.get("requirePaths") or ["/workspace/"]
    has_write = any(k in tool_text for k in ["已写入", "写入成功", "written", "saved", "created"])
    has_path = any(p in tool_text for p in paths)
    need_preview = bool(opts.get("requirePreview"))
    has_preview = any(k in tool_text for k in ["preview", "预览", "资源卡片"])
    bits = []
    if not has_write and not has_path: bits.append("path")
    if need_preview and not has_preview: bits.append("preview")
    if not bits:
        return (None, 0)
    return ("continue", 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    js = Path(args.js).read_text(encoding="utf-8")
    outdir = Path(args.out); outdir.mkdir(parents=True, exist_ok=True)

    integrity = {
        "delivery-check 唯一": js.count('"delivery-check":') == 1,
        "manifest hook 唯一": js.count('use: "delivery-check"') == 1,
        "evidence-check 保留": js.count('"evidence-check":') == 1,
        "v19 resolver 保留": "function __piResolveExts(" in js,
        "内核 Gl 保留": "async function Gl(" in js,
        "chain finishTurn 保留": 'chain("finishTurn"' in js,
        "Decide 合并 OR": 'patch.action === "end"' in js and 'out.decision = "continue"' in js,
    }
    for k, v in integrity.items():
        print(f"[{'PASS' if v else 'FAIL'}] 完整性::{k}")
    if not all(integrity.values()):
        return 2

    handler_src = extract_handler(js)
    manifest_src = extract_manifest(js)

    cases = [
        {"name": "tool_round_skip",
         "ctx": ctx([msg("toolResult", "some output")], tool_results=[{"ok": True}]),
         "st": {}, "opts": {}, "base_msg_count": 1},
        {"name": "final_no_evidence_continue",
         "ctx": ctx([msg("assistant", "任务完成")]),
         "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"]}, "base_msg_count": 1},
        {"name": "write_path_hit",
         "ctx": ctx([msg("toolResult", "已写入 /workspace/report.md")]),
         "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"]}, "base_msg_count": 1},
        {"name": "written_keyword_hit",
         "ctx": ctx([msg("toolResult", "File written successfully at result.md")]),
         "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"]}, "base_msg_count": 1},
        {"name": "custom_path_hit",
         "ctx": ctx([msg("toolResult", "saved to /data/out.json")]),
         "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/data/"]}, "base_msg_count": 1},
        {"name": "preview_required_missing",
         "ctx": ctx([msg("toolResult", "已写入 /workspace/a.md")]),
         "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"], "requirePreview": True}, "base_msg_count": 1},
        {"name": "preview_required_hit",
         "ctx": ctx([msg("toolResult", "已写入 /workspace/a.md 并 preview 预览")]),
         "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"], "requirePreview": True}, "base_msg_count": 1},
        {"name": "circuit_break",
         "ctx": ctx([msg("assistant", "final")]),
         "st": {"deliveryChecks": 1}, "opts": {"maxRetries": 1}, "base_msg_count": 1},
        {"name": "string_content_evidence",
         "ctx": ctx([{"role": "toolResult", "content": "written /workspace/x.md ok"}]),
         "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"]}, "base_msg_count": 1},
    ]

    harness = build_harness(handler_src, manifest_src, cases)
    hp = outdir / "harness.mjs"; hp.write_text(harness, encoding="utf-8")
    r = subprocess.run([NODE, str(hp)], capture_output=True, text=True)
    if r.returncode != 0:
        print("[FAIL] Node 回放失败:", r.stderr[:600]); return 2
    result = json.loads(r.stdout)

    passed = 0; detail = []
    for c, got in zip(cases, result["cases"]):
        exp = oracle(c["name"], c["ctx"]["turnResult"]["context"]["messages"],
                     c["ctx"]["turnResult"]["toolResults"], c["opts"], c["st"])
        ok = (got["action"] == exp[0] and got["msgs_delta"] == exp[1])
        detail.append({"name": c["name"], "pass": ok, "got_action": got["action"],
                       "exp_action": exp[0], "got_delta": got["msgs_delta"], "exp_delta": exp[1]})
        print(f"[{'PASS' if ok else 'FAIL'}] 行为::{c['name']} action={got['action']}(exp {exp[0]}) delta={got['msgs_delta']}(exp {exp[1]})")
        passed += ok

    # manifest 共存校验
    ft_uses = result["finishTurnUses"]
    mf_ok = (ft_uses == ["evidence-check", "delivery-check"]
             and result["finishTurnPriorities"] == [12, 14])
    print(f"[{'PASS' if mf_ok else 'FAIL'}] manifest 共存: finishTurn uses={ft_uses} pri={result['finishTurnPriorities']}")
    passed += mf_ok
    total = len(cases) + 1

    report = {
        "summary": {"passed": passed, "total": total, "js": Path(args.js).name,
                    "sha256": hashlib.sha256(js.encode()).hexdigest()},
        "integrity": integrity, "cases": detail,
        "manifest": {"finishTurnUses": ft_uses, "priorities": result["finishTurnPriorities"],
                     "deliveryOpts": result["deliveryOpts"]},
    }
    (outdir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    md = ["# v20 交付自检回测报告", "",
          f"- 产物: `{Path(args.js).name}`",
          f"- SHA256: `{report['summary']['sha256']}`",
          f"- 结果: **{passed}/{total} PASS**", "", "## 完整性", ""]
    md += [f"- [{'x' if v else ' '}] {k}" for k, v in integrity.items()]
    md += ["", "## 行为用例", "", "| 用例 | 结果 | action | 注入条数 |", "|---|---|---|---|"]
    for d in detail:
        md.append(f"| {d['name']} | {'PASS' if d['pass'] else 'FAIL'} | {d['got_action']} | {d['got_delta']} |")
    md += ["", "## manifest 共存", "",
           f"- finishTurn hooks: {ft_uses}",
           f"- priorities: {result['finishTurnPriorities']}",
           f"- Decide 合并为 OR（end 优先，continue 保留）"]
    (outdir / "report.md").write_text("\n".join(md), encoding="utf-8")

    print(f"\n结果: {passed}/{total} PASS")
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
