#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v37 edit 离线端到端（真产物 + 真工具 + 真 agent 循环 + 脚本化模型）

为什么要有这一层：真实端点（deepseek-flash）基线跑出来的模型行为已经记录在
`reports/edit-v37.md`，但端点 Key 会过期，回测不能依赖它。这里把**基线实测到的
模型调用序列**钉成脚本（SSE 脚本化模型），让同一条调用链能反复重放，且完全不联网。

  O1 行号污染：模型把 read 输出的 `   2 | const MAX_RETRY = 3;` 原样当 old_text
  O2 重复行：模型先给短片段（2 处命中）→ 拿到错误后补上下文重试
  O3 批量：模型一次传 edits:[3 段]

判别方式与真实 E2E 一致：只看最终文件内容 + edit 调用次数，不看措辞。
旧产物在这 3 个场景下都会多花一轮（或直接改不动），新产物各 1 次调用完成。

用法：
  python3 tests/offline_edit_e2e.py --js tests/fixtures/legacy-index/index-d174332543.js \
      --baseline-js tests/fixtures/legacy-index/index-62d421990d.js --out reports/edit-v37
"""
import argparse
import json
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from live_edit_e2e import HARNESS  # noqa: E402  复用同一套 VM 沙箱

AGENT_JS = """// order service
const MAX_RETRY = 3;
const TIMEOUT_MS = 8000;

async function fetchOrder(id) {
  for (let i = 0; i < MAX_RETRY; i++) {
    try {
      const res = await request('/api/order/' + id);
      if (!res.ok) throw new Error('bad status ' + res.status);
      return await res.json();
    } catch (err) {
      console.warn('retry', i, err.message);
    }
  }
  return null;
}

async function cancelOrder(id) {
  await flushQueued();
  console.log('cancelled', id);
  return true;
}

async function auditOrder(id) {
  await flushQueued();
  console.log('audited', id);
  return true;
}
"""


def tool_call(name, args):
    return {
        "kind": "call",
        "name": name,
        "args": args,
    }


# 每个 case：turns[i] 是「第 i 次上游请求」应返回的脚本响应
CASES = [
    {
        "id": "O1",
        "name": "行号污染：old_text 原样带 `   2 | ` 前缀",
        "turns": [
            tool_call("read", {"path": "/workspace/app.js"}),
            # 基线实测：模型直接抄 read 的第二行（带行号前缀）
            tool_call("edit", {"path": "/workspace/app.js", "old_text": "   2 | const MAX_RETRY = 3;", "new_text": "   2 | const MAX_RETRY = 5;"}),
            {"kind": "text", "text": "done"},
        ],
        "expect": {"path": "/workspace/app.js", "contains": ["const MAX_RETRY = 5;"], "not_contains": ["const MAX_RETRY = 3;", " | "]},
        "max_edit_calls": 1,
    },
    {
        "id": "O2",
        "name": "重复行：先短片段（2 处命中），再补上下文重试",
        "turns": [
            tool_call("read", {"path": "/workspace/app.js"}),
            tool_call("edit", {"path": "/workspace/app.js", "old_text": "  await flushQueued();", "new_text": "  await forceFlushQueued();"}),
            tool_call("edit", {"path": "/workspace/app.js", "old_text": "async function auditOrder(id) {\n  await flushQueued();", "new_text": "async function auditOrder(id) {\n  await forceFlushQueued();"}),
            {"kind": "text", "text": "done"},
        ],
        "expect": {"path": "/workspace/app.js", "contains": ["async function auditOrder(id) {\n  await forceFlushQueued();"], "not_contains": [], "counts": [["await flushQueued();", 1]]},
        "max_edit_calls": 2,
    },
    {
        "id": "O3",
        "name": "批量：一次 edits:[3 段] 改三处",
        "turns": [
            tool_call("read", {"path": "/workspace/app.js"}),
            tool_call(
                "edit",
                {
                    "path": "/workspace/app.js",
                    "edits": [
                        {"old_text": "const MAX_RETRY = 3;", "new_text": "const MAX_RETRY = 5;"},
                        {"old_text": "const TIMEOUT_MS = 8000;", "new_text": "const TIMEOUT_MS = 12000;"},
                        {"old_text": "'bad status '", "new_text": "'http error '"},
                    ],
                },
            ),
            {"kind": "text", "text": "done"},
        ],
        "expect": {"path": "/workspace/app.js", "contains": ["const MAX_RETRY = 5;", "const TIMEOUT_MS = 12000;", "'http error '"], "not_contains": ["const MAX_RETRY = 3;"]},
        "max_edit_calls": 1,
    },
]


class ScriptedModel:
    """按「已发生的 assistant 轮数」返回预置响应，SSE 流式吐出。"""

    def __init__(self):
        self.case = None
        self.turn = 0
        self.lock = threading.Lock()

    def reset(self, case):
        with self.lock:
            self.case = case
            self.turn = 0

    def next_turn(self):
        with self.lock:
            case = self.case
            idx = self.turn
            self.turn += 1
        if case is None:
            return {"kind": "text", "text": "done"}
        if idx < len(case["turns"]):
            return case["turns"][idx]
        # 脚本用尽：只回文本，避免死循环
        return {"kind": "text", "text": "done"}


MODEL = ScriptedModel()


def sse(obj):
    return ("data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        turn = MODEL.next_turn()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

        def w(payload):
            self.wfile.write(payload)
            self.wfile.flush()

        w(sse({"id": "chatcmpl-offline", "object": "chat.completion.chunk", "model": body.get("model", "scripted"), "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}}]}))
        if turn.get("kind") == "call":
            w(
                sse(
                    {
                        "id": "chatcmpl-offline",
                        "object": "chat.completion.chunk",
                        "model": body.get("model", "scripted"),
                        "choices": [
                            {
                                "index": 0,
                                "delta": {
                                    "tool_calls": [
                                        {
                                            "index": 0,
                                            "id": "call_offline_%d" % MODEL.turn,
                                            "type": "function",
                                            "function": {"name": turn["name"], "arguments": json.dumps(turn["args"], ensure_ascii=False)},
                                        }
                                    ]
                                },
                            }
                        ],
                    }
                )
            )
            w(sse({"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]}))
        else:
            w(sse({"choices": [{"index": 0, "delta": {"content": turn.get("text", "done")}}]}))
            w(sse({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}))
        w(sse({"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}}))
        w(b"data: [DONE]\n\n")


def start_server():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    return srv, srv.server_address[1]


def run_case(js, case, base_url):
    MODEL.reset(case)
    seed = json.dumps(
        [{"path": case["expect"]["path"], "content": AGENT_JS}],
        ensure_ascii=False,
    )
    # 复用 live harness：CASE 只需要 seed/prompt/expect*
    payload = {
        "id": case["id"],
        "prompt": "按脚本执行",
        "seed": [
            {
                "path": case["expect"]["path"],
                "content": AGENT_JS,
                "expectContains": {str(i): s for i, s in enumerate(case["expect"]["contains"])},
                "expectNotContains": {str(i): s for i, s in enumerate(case["expect"]["not_contains"])},
                "expectCount": {str(i): c for i, c in enumerate(case["expect"].get("counts", []))},
            }
        ],
        "expectCalls": [{"name": "edit", "min": 1}],
    }
    cfg = {"baseUrl": base_url, "apiKey": "offline", "model": "scripted", "maxTokens": 1024}
    p = subprocess.run(
        ["node", "-e", HARNESS, str(js), json.dumps(cfg), json.dumps(payload, ensure_ascii=False)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    if not p.stdout.strip():
        return {"id": case["id"], "ok": False, "detail": (p.stderr or "no output")[:800]}
    try:
        out = json.loads(p.stdout.strip().splitlines()[-1])
    except Exception:
        return {"id": case["id"], "ok": False, "detail": p.stdout[-800:]}
    out["id"] = case["id"]
    out["name"] = case["name"]
    out["ok"] = bool(out.get("ok")) and out.get("editCalls", 99) <= case["max_edit_calls"]
    out["maxEditCalls"] = case["max_edit_calls"]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", default="")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    srv, port = start_server()
    base_url = "http://127.0.0.1:%d/v1" % port
    new_js = Path(args.js).resolve()
    old_js = Path(args.baseline_js).resolve() if args.baseline_js else None

    rows = []
    for case in CASES:
        r = run_case(new_js, case, base_url)
        r["artifact"] = "v37"
        rows.append(r)
        if old_js:
            r2 = run_case(old_js, case, base_url)
            r2["artifact"] = "baseline"
            rows.append(r2)
    srv.shutdown()

    new_rows = [r for r in rows if r.get("artifact") == "v37"]
    old_rows = [r for r in rows if r.get("artifact") == "baseline"]
    passed = sum(1 for r in new_rows if r["ok"])
    print("offline edit e2e: %d/%d PASS（新产物）" % (passed, len(new_rows)))
    if old_rows:
        print("对照（旧产物）：%d/%d PASS — 旧产物预期失败，用于证明缺口真实存在" % (sum(1 for r in old_rows if r["ok"]), len(old_rows)))
    for r in rows:
        flag = "PASS" if r["ok"] else "FAIL"
        if "id" not in r:
            print("[FAIL] %s harness: %s" % (r.get("artifact"), str(r.get("detail"))[:600]))
            continue
        print(
            "[%s] %s %s %s turns=%s editCalls=%s editErrors=%s"
            % (flag, r["artifact"], r["id"], r.get("name", ""), r.get("turns"), r.get("editCalls"), r.get("editErrors"))
        )
        if not r["ok"]:
            print("   assert:", json.dumps(r.get("assert"), ensure_ascii=False))
            print("   detail:", str(r.get("detail") or r.get("error") or r.get("answer"))[:400])

    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "offline-e2e.json").write_text(
            json.dumps({"passed": passed, "total": len(new_rows), "rows": rows}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    return 0 if passed == len(new_rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
