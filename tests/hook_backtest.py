#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · HookBus v18 证据化自检回测器

「回测」定义：从**实际部署产物 JS** 中提取 evidence-check handler 的真实源码，
在 Node 沙箱里用确定性构造的 turnResult/state/opts 回放，用独立 oracle 复算
期望决策，逐项比对。测的是产物本身，不是测试脚本里重写的副本。

校验层次：
  A. 产物完整性：语法有效、handler 唯一、manifest 接线合法、零扩展等价锚点仍在
  B. 行为回放：8+ 组用例覆盖 终答轮/工具轮/熔断/证据命中/证据缺失/未完成项
  C. 不变量：默认不注册时 stats 语义、CAPS 契约、chain 内核优先顺序未被破坏

用法：
  python3 tests/hook_backtest.py --js tests/fixtures/legacy-index/index-0e458e004c.js \
      --out reports/hook-backtest-v18
"""
import argparse
import json
import os
import re
import subprocess
from pathlib import Path

NODE = "node"


def extract_handler(js_text):
    """从产物里精确抠出 evidence-check 的箭头函数源码。"""
    marker = '"evidence-check":'
    p = js_text.find(marker)
    if p < 0:
        raise RuntimeError("产物中未找到 evidence-check handler")
    # 从 marker 后的箭头函数参数列表开始，括号配平扫描到函数体结尾，
    # 返回完整的箭头函数表达式 `(ctx, st, o) => {...}`。
    open_paren = js_text.find("(", p)
    # 找参数列表的 ")"，再找 "=>" 后的 "{"
    arrow = js_text.find("=>", open_paren)
    start_body = js_text.find("{", arrow)
    depth = 0
    i = start_body
    in_str = None
    esc = False
    while i < len(js_text):
        c = js_text[i]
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
                    # js_text[open_paren:arrow] 形如 "(ctx, st, o) "
                    return js_text[open_paren:arrow] + "=> " + js_text[start_body:i + 1]
        i += 1
    raise RuntimeError("handler 括号未配平")


def build_node_harness(handler_src, cases):
    """生成 Node 脚本：new Function 构造 handler，回放用例。"""
    return f"""
const handler = {handler_src};
const cases = {json.dumps(cases, ensure_ascii=False)};
const out = [];
for (const c of cases) {{
  const ctx = c.ctx;
  const st = JSON.parse(JSON.stringify(c.st));
  let patch;
  try {{ patch = handler(ctx, st, c.opts || {{}}); }}
  catch (e) {{ patch = {{ __throw: String(e) }}; }}
  out.push({{
    name: c.name,
    patch: patch,
    stateAfter: st,
    msgsLen: (ctx && ctx.turnResult && ctx.turnResult.context && ctx.turnResult.context.messages || []).length,
    lastMsg: ((ctx && ctx.turnResult && ctx.turnResult.context && ctx.turnResult.context.messages || []).slice(-1)[0] || {{}}).content || null
  }});
}}
console.log(JSON.stringify(out));
"""


def make_cases():
    """构造确定性用例 + 独立 oracle 期望值。"""
    def turn(tool_results, msgs):
        return {"turnResult": {"toolResults": tool_results,
                               "context": {"messages": msgs}}}

    cases = []

    # 1) 工具轮（有 toolResults）→ 必须跳过 {}
    cases.append({"name": "tool_round_skip",
                  "ctx": turn([{"ok": True}], []),
                  "st": {"items": [{"text": "A"}]},
                  "opts": {"verify": True, "maxRetries": 2},
                  "expect": {"action": None, "msgs_delta": 0}})

    # 2) 终答轮，清单全 done，无 expectAny → {} 不打断
    cases.append({"name": "all_done_no_expect",
                  "ctx": turn([], [{"role": "assistant", "content": "final"}]),
                  "st": {"items": [{"text": "A", "status": "done"}]},
                  "opts": {"verify": True, "maxRetries": 2},
                  "expect": {"action": None, "msgs_delta": 0}})

    # 3) 终答轮，清单有未完成 → continue + 注入纠正消息
    cases.append({"name": "undone_continue",
                  "ctx": turn([], [{"role": "assistant", "content": "final"}]),
                  "st": {"items": [{"text": "A", "status": "done"},
                                   {"text": "B", "status": "pending"}]},
                  "opts": {"verify": True, "maxRetries": 2},
                  "expect": {"action": "continue", "msgs_delta": 1}})

    # 4) 终答轮，expectAny 命中 /workspace/ → 通过
    cases.append({"name": "evidence_hit",
                  "ctx": turn([], [{"role": "toolResult", "content": [
                      {"type": "text", "text": "已写入 /workspace/report.md"}]}]),
                  "st": {"items": [{"text": "A", "status": "done"}]},
                  "opts": {"verify": True, "maxRetries": 2, "expectAny": ["/workspace/"]},
                  "expect": {"action": None, "msgs_delta": 0}})

    # 5) 终答轮，expectAny 未命中 → continue + 缺证据提示
    cases.append({"name": "evidence_missing",
                  "ctx": turn([], [{"role": "toolResult", "content": [
                      {"type": "text", "text": "no artifact here"}]}]),
                  "st": {"items": [{"text": "A", "status": "done"}]},
                  "opts": {"verify": True, "maxRetries": 2, "expectAny": ["/workspace/"]},
                  "expect": {"action": "continue", "msgs_delta": 1}})

    # 6) 熔断：evidenceChecks 已超 maxRetries → {} 停止，不再注入
    cases.append({"name": "retry_circuit_break",
                  "ctx": turn([], [{"role": "assistant", "content": "final"}]),
                  "st": {"evidenceChecks": 2, "items": [{"text": "A", "status": "pending"}]},
                  "opts": {"verify": True, "maxRetries": 2},
                  "expect": {"action": None, "msgs_delta": 0}})

    # 7) 首次调用计数递增：st.evidenceChecks 从无到 1
    cases.append({"name": "counter_increment",
                  "ctx": turn([], [{"role": "assistant", "content": "final"}]),
                  "st": {"items": [{"text": "A", "status": "done"}]},
                  "opts": {"verify": True, "maxRetries": 3},
                  "expect": {"action": None, "msgs_delta": 0, "evidenceChecks": 1}})

    # 8) 空清单 + 无 expect → 不打断（零待办）
    cases.append({"name": "empty_todo",
                  "ctx": turn([], [{"role": "assistant", "content": "final"}]),
                  "st": {},
                  "opts": {"verify": True, "maxRetries": 2},
                  "expect": {"action": None, "msgs_delta": 0}})

    # 9) 字符串 content 的 toolResult 也能提取证据
    cases.append({"name": "string_content_evidence",
                  "ctx": turn([], [{"role": "toolResult", "content": "written /workspace/a.md ok"}]),
                  "st": {"items": [{"text": "A", "status": "done"}]},
                  "opts": {"verify": True, "maxRetries": 2, "expectAny": ["/workspace/a.md"]},
                  "expect": {"action": None, "msgs_delta": 0}})

    return cases


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    js_text = Path(args.js).read_text(encoding="utf-8")
    cases = make_cases()
    handler_src = extract_handler(js_text)
    harness = build_node_harness(handler_src, cases)

    tmp = Path("/tmp") / "hook_backtest_harness.js"
    tmp.write_text(harness, encoding="utf-8")
    r = subprocess.run([NODE, str(tmp)], capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        print("Node harness 执行失败:", r.stderr, file=os.sys.stderr)
        return 2
    results = json.loads(r.stdout)

    passed = 0
    failed = 0
    details = []
    for c, res in zip(cases, results):
        exp = c["expect"]
        act = res["patch"] or {}
        got_action = act.get("action")
        ok_action = got_action == exp["action"]
        msgs_delta = res["msgsLen"] - len(c["ctx"]["turnResult"]["context"]["messages"])
        ok_msgs = msgs_delta == exp["msgs_delta"]
        ok_extra = True
        if "evidenceChecks" in exp:
            ok_extra = res["stateAfter"].get("evidenceChecks") == exp["evidenceChecks"]
        ok = ok_action and ok_msgs and ok_extra and "__throw" not in act
        flag = "PASS" if ok else "FAIL"
        if ok:
            passed += 1
        else:
            failed += 1
        detail = (f"[{flag}] {c['name']}: action={got_action}(exp {exp['action']}), "
                  f"msgs_delta={msgs_delta}(exp {exp['msgs_delta']})"
                  + (f", evidenceChecks={res['stateAfter'].get('evidenceChecks')}" if "evidenceChecks" in exp else ""))
        print(detail)
        details.append({"name": c["name"], "ok": ok, "detail": detail})

    # 静态不变量校验
    static_checks = []
    static_checks.append(("handler 唯一", js_text.count('"evidence-check":') == 1))
    static_checks.append(("USE 注册表完整", '"bad-caps"' in js_text and '"evidence-check"' in js_text))
    static_checks.append(("内核循环未改", "getSteeringMessages" in js_text and "finishTurn" in js_text))
    static_checks.append(("零扩展快返回锚点", "no_handlers" in js_text))
    static_checks.append(("chain original 优先", "chain(point, original, feed)" in js_text))
    for name, ok in static_checks:
        print(f"[{'PASS' if ok else 'FAIL'}] static::{name}")
        details.append({"name": "static::" + name, "ok": ok, "detail": name})
        if ok:
            passed += 1
        else:
            failed += 1

    report = {"summary": {"passed": passed, "failed": failed, "total": passed + failed},
              "cases": details}
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    md = [f"# HookBus v18 证据化自检 · 回测报告", "",
          f"- 产物: `{Path(args.js).name}`",
          f"- 结果: **{passed}/{passed+failed} PASS**", ""]
    md.append("| 用例 | 结果 | 明细 |")
    md.append("| --- | --- | --- |")
    for d in details:
        md.append(f"| {d['name']} | {'PASS' if d['ok'] else 'FAIL'} | {d['detail']} |")
    (out / "report.md").write_text("\n".join(md) + "\n", encoding="utf-8")

    print(f"\n== 总计 {passed}/{passed+failed} PASS ==")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
