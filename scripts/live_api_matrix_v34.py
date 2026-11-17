#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v34 真实 API 场景矩阵（OpenAI 兼容端点）

只读环境变量里的 Key，不落盘、不打印。串行执行，避免放大流量。
用法：
  MOX_API_KEY=... python3 scripts/live_api_matrix_v34.py [--out reports/tool-timeout-v34]
"""
import argparse
import json
import os
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

BASE = "https://jpn.cdn.moxuna.com/v1"
MODEL = "deepseek-flash"
KEY = os.environ.get("MOX_API_KEY", "")
# 该端点前面有 Cloudflare：默认 Python-urllib UA 会被 1010 拦截，显式声明 UA。
UA = "one-agent-probe/1.0 (+https://agent.stickland.top)"


def call(payload, path="/chat/completions", timeout=90):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + KEY,
                 "User-Agent": UA},
        method="POST",
    )
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return {"status": r.status, "elapsed": round(time.time() - t0, 3), "body": raw}
    except urllib.error.HTTPError as e:
        return {"status": e.code, "elapsed": round(time.time() - t0, 3), "body": e.read()}
    except Exception as e:  # noqa: BLE001
        return {"status": 0, "elapsed": round(time.time() - t0, 3), "body": str(e).encode()}


def parse(res):
    try:
        return json.loads(res["body"])
    except Exception:  # noqa: BLE001
        return None


def sse_stats(raw: bytes):
    text = raw.decode("utf-8", "replace")
    chunks = [ln[6:] for ln in text.splitlines() if ln.startswith("data: ")]
    done = any(c.strip() == "[DONE]" for c in chunks)
    deltas = 0
    usage = None
    finish = None
    for c in chunks:
        if c.strip() == "[DONE]":
            continue
        try:
            o = json.loads(c)
        except Exception:  # noqa: BLE001
            continue
        if o.get("usage"):
            usage = o["usage"]
        for ch in o.get("choices") or []:
            if ch.get("delta", {}).get("content"):
                deltas += 1
            if ch.get("finish_reason"):
                finish = ch["finish_reason"]
    return {"chunks": len(chunks), "deltas": deltas, "done": done, "usage": usage, "finish": finish}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="")
    args = ap.parse_args()
    if not KEY:
        print("MOX_API_KEY 未设置")
        return 2
    rows = []

    def rec(name, expect, res, extra=None):
        obj = parse(res)
        row = {
            "case": name, "expect": expect, "status": res["status"],
            "elapsed": res["elapsed"],
            "usage": (obj or {}).get("usage"),
            "extra": extra or {},
        }
        rows.append(row)
        print(f"{name:28s} http={res['status']} t={res['elapsed']}s "
              f"usage={row['usage']} {row['extra']}")
        return obj

    # R1 基础非流式
    r = call({"model": MODEL, "messages": [{"role": "user", "content": "用一句话说你好。"}],
              "max_tokens": 64, "reasoning_effort": "none"})
    rec("R1 基础对话", "200", r, {"has_text": bool((parse(r) or {}).get("choices"))})

    # R2 多轮历史（带上一轮 assistant）
    hist = [
        {"role": "user", "content": "记住数字 41。"},
        {"role": "assistant", "content": "好的，41。"},
        {"role": "user", "content": "把它加 1，只回数字。"},
    ]
    r = call({"model": MODEL, "messages": hist, "max_tokens": 32, "reasoning_effort": "none"})
    obj = rec("R2 多轮记忆", "200", r)
    txt = ((obj or {}).get("choices") or [{}])[0].get("message", {}).get("content", "")
    rec("R2b 记忆正确", "42", {"status": 200, "elapsed": 0, "body": b"{}"}, {"text": txt[:40]})

    # R3 流式
    r = call({"model": MODEL, "messages": [{"role": "user", "content": "数到五，用空格分隔。"}],
              "stream": True, "max_tokens": 64, "reasoning_effort": "none"})
    st = sse_stats(r["body"])
    rec("R3 流式输出", "200 + [DONE]", r, st)

    # R4 并行工具调用
    tools = [
        {"type": "function", "function": {"name": "read", "description": "读取文件",
         "parameters": {"type": "object", "properties": {"path": {"type": "string"}},
                        "required": ["path"]}}},
        {"type": "function", "function": {"name": "search", "description": "搜索工作区",
         "parameters": {"type": "object", "properties": {"pattern": {"type": "string"}},
                        "required": ["pattern"]}}},
    ]
    msgs = [{"role": "user", "content": "请并行调用：read('/workspace/a.txt') 和 search('TODO')。只调工具，不要解释。"}]
    r = call({"model": MODEL, "messages": msgs, "tools": tools, "tool_choice": "auto",
              "max_tokens": 256, "reasoning_effort": "none"})
    obj = parse(r) or {}
    calls = ((obj.get("choices") or [{}])[0].get("message", {}) or {}).get("tool_calls") or []
    rec("R4 并行工具声明", ">=1 tool_call", r,
        {"tool_calls": len(calls), "names": [c.get("function", {}).get("name") for c in calls]})

    # R5 工具结果回填 → 二次请求
    if calls:
        msg = (obj.get("choices") or [{}])[0]["message"]
        follow = msgs + [{"role": "assistant", "content": msg.get("content") or "", "tool_calls": calls}]
        for c in calls:
            follow.append({"role": "tool", "tool_call_id": c["id"], "content": "read -> hello-world"})
        follow.append({"role": "user", "content": "只根据工具结果回答：文件内容是什么？"})
        r = call({"model": MODEL, "messages": follow, "max_tokens": 96, "reasoning_effort": "none"})
        obj = rec("R5 工具结果回填", "200", r)
        t = ((obj or {}).get("choices") or [{}])[0].get("message", {}).get("content", "")
        rec("R5b 使用工具结果", "hello-world", {"status": 200, "elapsed": 0, "body": b"{}"},
            {"text": t[:60]})
    else:
        rows.append({"case": "R5 工具结果回填", "status": "skipped", "expect": "200"})

    # R6 工具调用 id 不匹配（协议错误）
    bad = msgs + [{"role": "tool", "tool_call_id": "nonexistent", "content": "x"}]
    r = call({"model": MODEL, "messages": bad, "max_tokens": 32})
    rec("R6 伪造 tool_call_id", "4xx", r)

    # R7 长上下文
    filler = ("这是一段用于填充上下文的说明文字，编号 %d。") 
    big = "\n".join(filler % i for i in range(1400))
    r = call({"model": MODEL, "messages": [
        {"role": "system", "content": big},
        {"role": "user", "content": "只回答 OK。"}], "max_tokens": 16, "reasoning_effort": "none"})
    rec("R7 长上下文", "200", r, {"prompt_chars": len(big)})

    # R8 鉴权失败
    saved = KEY
    req = urllib.request.Request(BASE + "/chat/completions",
        data=json.dumps({"model": MODEL, "messages": [{"role": "user", "content": "hi"}]}).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer sk-invalid",
                 "User-Agent": UA},
        method="POST")
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=30) as rr:
            rows.append({"case": "R8 401", "status": rr.status, "elapsed": round(time.time()-t0,3),
                         "expect": "401", "raw": rr.read()[:120].decode("utf-8", "replace")})
    except urllib.error.HTTPError as e:
        rows.append({"case": "R8 401", "status": e.code, "elapsed": round(time.time()-t0,3),
                     "expect": "401", "raw": e.read()[:120].decode("utf-8", "replace")})
    print("R8 401", rows[-1]["status"], rows[-1].get("raw", "")[:60])

    # R9 空 messages
    r = call({"model": MODEL, "messages": []})
    rec("R9 空 messages", "4xx/5xx", r)

    # R10 非法 JSON
    req = urllib.request.Request(BASE + "/chat/completions", data=b"{not-json",
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + saved,
                 "User-Agent": UA}, method="POST")
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=30) as rr:
            rows.append({"case": "R10 非法JSON", "status": rr.status, "expect": "400"})
    except urllib.error.HTTPError as e:
        rows.append({"case": "R10 非法JSON", "status": e.code, "expect": "400"})
    print("R10 非法JSON", rows[-1]["status"])

    # R11 不存在的模型
    r = call({"model": "no-such-model-v34", "messages": [{"role": "user", "content": "hi"}]})
    rec("R11 未知模型", "4xx", r)

    # R12 emoji / 非 ASCII
    r = call({"model": MODEL, "messages": [{"role": "user", "content": "只回这四个字符：🙂→✅"}],
              "max_tokens": 32, "reasoning_effort": "none"})
    obj = rec("R12 emoji", "200", r)
    t = ((obj or {}).get("choices") or [{}])[0].get("message", {}).get("content", "")
    rows.append({"case": "R12b emoji 回显", "status": 200, "text": t[:40], "expect": "含 emoji"})
    print("R12b emoji 回显", t[:40])

    # R13 3 并发
    def one(i):
        return call({"model": MODEL, "messages": [{"role": "user", "content": f"只回 {i} 这个数字。"}],
                     "max_tokens": 16, "reasoning_effort": "none"})
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=3) as ex:
        res = list(ex.map(one, [7, 8, 9]))
    rows.append({"case": "R13 3 并发", "status": [x["status"] for x in res],
                 "elapsed": round(time.time() - t0, 3), "expect": "[200,200,200]"})
    print("R13 3 并发", [x["status"] for x in res], round(time.time() - t0, 3), "s")

    total = len(rows)
    print(f"\n共 {total} 条记录（真实请求约 18 次）")
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "live-matrix.json").write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
        print("写入", out / "live-matrix.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
