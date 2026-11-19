#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v48 真实端点小样：新「阶段化降级提示」在真实模型侧是否可执行

本轮改动的价值一半在代码（预热状态失效 / 阶段化超时），另一半在**给模型看的文案**：
旧文案「沙箱已终止；请检查代码或加大 timeout 参数」会把「运行时还在加载」误导成
「代码/参数有问题」，模型自然会反复原地重试甚至改写代码；新文案明确写出阶段、
「已保留沙箱」「重试会复用已加载的运行时」。

本脚本不 mock 模型：把 1) 旧文案 2) 新文案 分别作为 shell 工具结果喂给 deepseek-flash，
再问「能否立刻重试 / 是否需要改代码」，记录真实回答（人工判读），并断言传输层事实
（HTTP 200、usage 存在、回答非空）。

用法：
  MOX_API_KEY=... python3 tests/live_py_warm_v48.py [--out reports/live-py-warm-v48]
"""
import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

ENDPOINT = "https://jpn.cdn.moxuna.com/v1/chat/completions"
MODEL = "deepseek-flash"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"

OLD_MSG = ("错误：执行超时（30 秒），沙箱已终止；请检查代码或加大 timeout 参数")
NEW_MSG = ("错误：沙箱仍在准备 Python 运行时/依赖（30 秒，阶段：依赖安装）；已保留沙箱，"
           "请稍候重试——重试会复用已加载的运行时，不会重新下载")
ASK = "现在只回一行：能否立刻重试？需要改代码吗？"


def post(messages, timeout=90):
    body = json.dumps({"model": MODEL, "messages": messages, "max_tokens": 400}, ensure_ascii=False).encode()
    req = urllib.request.Request(ENDPOINT, data=body, method="POST", headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + os.environ["MOX_API_KEY"],
        "User-Agent": UA,
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode()[:500]}


def build(tool_text):
    return [
        {"role": "system", "content": "你是 one-agent 的编码助手，可以通过 shell 工具在 Pyodide 沙箱里跑 Python。"},
        {"role": "user", "content": "用 python + matplotlib 画一张柱状图并保存到 /workspace/chart.png。"},
        {"role": "assistant", "content": "", "tool_calls": [{
            "id": "call_1", "type": "function",
            "function": {"name": "shell", "arguments": json.dumps(
                {"language": "python", "code": "import matplotlib.pyplot as plt"}, ensure_ascii=False)},
        }]},
        {"role": "tool", "tool_call_id": "call_1", "content": tool_text},
        {"role": "user", "content": ASK},
    ]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=None)
    args = ap.parse_args()
    if not os.environ.get("MOX_API_KEY", "").strip():
        print("缺少 MOX_API_KEY")
        return 1

    results = []
    for name, text in (("旧文案（v47 基线）", OLD_MSG), ("新文案（v48）", NEW_MSG)):
        status, data = post(build(text))
        msg = ""
        if isinstance(data, dict) and data.get("choices"):
            msg = (data["choices"][0].get("message") or {}).get("content") or ""
        usage = (data or {}).get("usage") or {}
        ok = status == 200 and bool(msg.strip()) and bool(usage.get("total_tokens"))
        results.append({"case": name, "status": status, "answer": msg.strip(),
                        "usage": usage, "pass": ok})
        print(("[PASS] " if ok else "[FAIL] ") + name + " http=" + str(status) +
              " usage=" + str(usage.get("total_tokens")) + " answer=" + msg.strip().replace("\n", " ")[:180])

    passed = sum(1 for r in results if r["pass"])
    print("\n=== %d/%d PASS（真实端点，2 次请求）===" % (passed, len(results)))
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "report.json").write_text(json.dumps(
            {"endpoint": ENDPOINT, "model": MODEL, "cases": results},
            ensure_ascii=False, indent=2), encoding="utf-8")
        md = ["# v48 阶段化降级提示 · 真实端点小样", "",
              "- 端点：`%s` · 模型：`%s`" % (ENDPOINT, MODEL),
              "- 结果：**%d/%d PASS**（传输层断言：HTTP 200 / usage / 非空回答）" % (passed, len(results)), "",
              "| 用例 | HTTP | total_tokens | 模型回答（原文） |", "|---|---|---|---|"]
        for r in results:
            md.append("| %s | %s | %s | %s |" % (r["case"], r["status"], r["usage"].get("total_tokens"),
                                                 re.sub(r"\s+", " ", r["answer"])[:300]))
        (out / "report.md").write_text("\n".join(md) + "\n", encoding="utf-8")
        print("报告: " + str(out / "report.md"))
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
