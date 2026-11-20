#!/usr/bin/env python3
"""远端执行原语：给定 token 跑一段代码，用完一定释放。

只包 `mcp-server-colab-exec` 的底层函数（allocate / session / execute / unassign），
不做重试、不做调度 —— 那些在 scheduler.py 和 admin_app.py 里，保持可测。
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any

COLAB_WEB = "https://colab.research.google.com"

WRAP_TEMPLATE = """\
import sys, traceback
SRC = {src!r}
NAME = {name!r}
ARGV = {argv!r}
rc = 0
try:
    sys.argv = [NAME] + ARGV
    exec(compile(SRC, NAME, "exec"), {{"__name__": "__main__", "__file__": NAME}})
except SystemExit as e:
    rc = int(e.code or 0)
except BaseException:
    traceback.print_exc()
    rc = 1
if "--out" in ARGV:
    try:
        p = ARGV[ARGV.index("--out") + 1]
        print("__PI_ARTIFACT__ " + p)
        print(open(p).read())
        print("__PI_ARTIFACT_END__")
    except Exception as exc:
        print("artifact read failed:", exc)
print("__PI_EXIT__", rc)
"""


def wrap_script(path: str | Path, argv: list[str]) -> str:
    p = Path(path)
    return WRAP_TEMPLATE.format(src=p.read_text(), name=p.name, argv=argv)


def run_code(token: str, code: str, accelerator: str = "T4", timeout: int = 900) -> dict[str, Any]:
    """分配 → 执行 → 释放。异常也会走 finally 释放。"""
    from mcp_server_colab_exec import colab_runtime as cr

    assignment = cr.allocate_runtime(token, accelerator)
    stop = cr.start_keepalive(token, assignment["endpoint"])
    try:
        kernel_id = cr.create_session(assignment["proxy_url"], assignment["proxy_token"])
        stdout, stderr, exit_code = cr.execute_code(
            assignment["proxy_url"], assignment["proxy_token"], kernel_id, code,
            timeout=timeout, access_token=token, endpoint=assignment["endpoint"],
        )
    finally:
        stop.set()
        cr.unassign_runtime(token, assignment["endpoint"])
    return {
        "stdout": stdout or "",
        "stderr": stderr or "",
        "exit_code": exit_code,
        "endpoint": assignment.get("endpoint"),
        "proxy_url": assignment.get("proxy_url"),
    }


def extract(result: dict[str, Any]) -> dict[str, Any]:
    """从执行结果里拆出 (远端退出码, 产物 JSON, 输出尾巴)。"""
    out = result.get("stdout") or ""
    m = re.search(r"^__PI_EXIT__ (\d+)$", out, re.M)
    rc = int(m.group(1)) if m else (result.get("exit_code") if result.get("exit_code") is not None else -1)
    art = re.search(r"^__PI_ARTIFACT__ ([^\n]+)\n(.*?)\n__PI_ARTIFACT_END__", out, re.M | re.S)
    payload = None
    if art:
        try:
            payload = json.loads(art.group(2))
        except json.JSONDecodeError:
            payload = {"_unparsed": art.group(2)[:2000]}
    return {"rc": rc, "artifact": payload, "tail": out[-2000:]}


def probe_assignments(token: str, timeout: int = 20) -> dict[str, Any]:
    """只读列出该账号当前的 runtime 分配（不占额度）。"""
    import requests

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from probe_assign import classify  # 复用同一套判定，避免两处口径不一致

    try:
        r = requests.get(
            f"{COLAB_WEB}/tun/m/assignments",
            params={"authuser": "0"},
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json",
                     "X-Colab-Client-Agent": "colab-lab-admin"},
            timeout=timeout,
        )
    except requests.RequestException as exc:
        return {"verdict": "UNREACHABLE", "reason": str(exc)[:200], "entries": 0}
    body = r.text or ""
    data: dict[str, Any] = {}
    if body.startswith(")]}'"):
        body = body[body.index("\n") + 1:]
    try:
        data = json.loads(body)
    except json.JSONDecodeError:
        data = {}
    entries = data.get("assignments") or []
    verdict, reason = classify(r.status_code, r.text or "", has_assignment=bool(entries))
    if r.status_code == 200:
        verdict, reason = "AUTH_OK", f"认证有效，当前 {len(entries)} 个 runtime"
    return {"verdict": verdict, "reason": reason, "entries": len(entries),
            "endpoints": [e.get("endpoint") for e in entries if isinstance(e, dict)]}
