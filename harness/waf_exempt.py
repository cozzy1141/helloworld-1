#!/usr/bin/env python3
"""为某个主机名在 Cloudflare WAF 里加/撤一条 host-scoped skip 规则。

为什么需要：uglycat.cc 上有一条「非 CN/HK/TW 全部 managed_challenge」的规则，
它按 hostname 逐个放行（load./api./page.… 都写成 `not http.request.full_uri contains "https://x/"`）。
后台是老式 HTML 页面、路径不含 /api，于是被挑战成 403「Just a moment...」。

做法：按同一个既有风格，往那条规则里**加一个 host 子句**，而不是新增/删除规则、
也不改 zone 级 security_level / browser_check —— 其它域名行为零变化。
`skip` 动作在 Free 档不被授权（20120），所以走改表达式这条路。

可逆：apply 前把整条规则集备份到 ~/.config/colab-lab/waf-backup/，revert 用子句匹配删除。

用法:
  python3 harness/waf_exempt.py list
  python3 harness/waf_exempt.py apply  --host colab.uglycat.cc   # 加 skip + 备份
  python3 harness/waf_exempt.py revert --host colab.uglycat.cc   # 撤 skip
  python3 harness/waf_exempt.py status --host colab.uglycat.cc   # 端到端探 / 与 /api/session
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import deploy_cf as d  # noqa: E402

PHASE = "http_request_firewall_custom"
BACKUP_DIR = Path.home() / ".config" / "colab-lab" / "waf-backup"

# 插入锚点：这条子句之后是同组内的其它放行条件
ANCHOR = ' and not http.request.uri.path in {"/v1" "/v1/chat/completions" "/v1/models"}'


def zone_id(api: d.Api, hostname: str) -> str:
    z = d._zone_of(api, hostname)
    if not z:
        raise SystemExit(f"{hostname} 的 zone 不在令牌可见范围")
    return z["id"]


def entrypoint(api: d.Api, zid: str) -> dict:
    return api.need("GET", f"/zones/{zid}/rulesets/phases/{PHASE}/entrypoint")["result"]


def clause(host: str) -> str:
    return f' and not http.request.full_uri contains "https://{host}"'


def target_rule(rules: list[dict], host: str) -> dict | None:
    """找到带锚点、且当前没有本 host 子句的那条 challenge 规则。"""
    for r in rules:
        expr = r.get("expression") or ""
        if ANCHOR in expr and clause(host) not in expr:
            return r
    return None


def backup(zid: str, body: dict) -> Path:
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    BACKUP_DIR.chmod(0o700)
    safe = body.get("host", "zone").replace("/", "_")
    path = BACKUP_DIR / f"{zid}-{safe}-{int(time.time())}.json"
    path.write_text(json.dumps(body, indent=2, ensure_ascii=False))
    path.chmod(0o600)
    return path


def put(api: d.Api, zid: str, rules: list[dict]) -> None:
    api.need("PUT", f"/zones/{zid}/rulesets/phases/{PHASE}/entrypoint", {"rules": rules})


def cmd_list(api: d.Api, host: str) -> int:
    zid = zone_id(api, host)
    rs = entrypoint(api, zid)
    print(f"ruleset {rs['id']} phase={rs['phase']} 共 {len(rs.get('rules') or [])} 条")
    for i, r in enumerate(rs.get("rules") or []):
        expr = r.get("expression") or ""
        mark = ""
        if clause(host) in expr:
            mark = " ← 已放行该 host"
        print(f"  [{i}] {r.get('action'):18} {r.get('description')!r} 表达式 {len(expr)} 字符{mark}")
    return 0


def cmd_apply(api: d.Api, host: str) -> int:
    zid = zone_id(api, host)
    rs = entrypoint(api, zid)
    rules = rs.get("rules") or []
    if any(clause(host) in (r.get("expression") or "") for r in rules):
        print("该 host 已在放行列表里，幂等跳过。")
        return 0
    rule = target_rule(rules, host)
    if not rule:
        print(f"没找到带锚点的 challenge 规则，拒绝猜测修改。先跑 list/-h 看规则集。")
        return 2

    path = backup(zid, {"host": host, "id": rs["id"], "rules": rules})
    print(f"已备份原规则集 → {path}（{len(rules)} 条）")

    rule["expression"] = rule["expression"].replace(ANCHOR, ANCHOR + clause(host), 1)
    put(api, zid, rules)
    print(f"已放行 {host}（追加子句 {clause(host)}）")
    return 0


def cmd_revert(api: d.Api, host: str) -> int:
    zid = zone_id(api, host)
    rs = entrypoint(api, zid)
    rules = rs.get("rules") or []
    hit = [r for r in rules if clause(host) in (r.get("expression") or "")]
    if not hit:
        print("规则里没有该 host 的子句，无需撤销。")
        return 0
    backup(zid, {"host": host, "id": rs["id"], "rules": rules})
    for r in hit:
        r["expression"] = r["expression"].replace(clause(host), "", 1)
    put(api, zid, rules)
    print(f"已撤销 {len(hit)} 条规则里的 host 子句")
    return 0


def cmd_status(api: d.Api, host: str) -> int:
    rc = 0
    for path, note in [("/", "页面"), ("/api/session", "接口")]:
        req = urllib.request.Request(f"https://{host}{path}",
                                     headers={"User-Agent": "colab-lab-deploy/1"})
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                print(f"  {path:14} {note} {resp.status}")
        except urllib.error.HTTPError as exc:
            body = exc.read(200)
            challenged = "Just a moment" in body.decode("utf-8", "replace")
            print(f"  {path:14} {note} {exc.code}"
                  f"{'（Cloudflare 挑战）' if challenged else ''}")
            rc = 1
        except Exception as exc:  # noqa: BLE001
            print(f"  {path:14} {note} 失败 {type(exc).__name__}: {exc}")
            rc = 1
    return rc


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["list", "apply", "revert", "status"])
    ap.add_argument("--host", default="colab.uglycat.cc")
    args = ap.parse_args()
    token, _account = d._creds()
    api = d.Api(token)
    return {"list": cmd_list, "apply": cmd_apply, "revert": cmd_revert,
            "status": cmd_status}[args.action](api, args.host)


if __name__ == "__main__":
    raise SystemExit(main())
