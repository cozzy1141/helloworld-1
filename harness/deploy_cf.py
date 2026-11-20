#!/usr/bin/env python3
"""Cloudflare 侧部署：把一个远端管理型 tunnel + DNS 建好，让 lab 后台能挂在自有域名下。

设计取舍：
  * 只读 / 幂等 —— `plan` 不写任何东西；`apply` 重复跑只会得到同一份结果。
  * 令牌只从凭证库取（`cloudflare/api-token`），不接受命令行参数，免得进 shell 历史和 ps。
  * tunnel 用 ``config_src=cloudflare``（远端管理），ingress 通过 API 下发 ——
    不落地本地配置文件，也就不需要 root，不会碰机器上已有的 cloudflared 服务。

用法：
    python3 harness/deploy_cf.py plan                     # 看能不能做
    python3 harness/deploy_cf.py apply --hostname colab.example.com
    python3 harness/deploy_cf.py status
    python3 harness/deploy_cf.py run-cmd                 # 打印 cloudflared 启动命令（token 从仓库取）
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import cred  # noqa: E402

BASE = "https://api.cloudflare.com/client/v4"
ENTRY = "cloudflare/api-token"
TUNNEL_NAME = "colab-lab"
ORIGIN = "http://127.0.0.1:8790"


def _creds() -> tuple[str, str]:
    vault = cred.Vault()
    rec = vault.get(ENTRY)
    meta = vault.meta(ENTRY)
    account = meta.get("account_id") or ""
    if not rec.get("token") or not account:
        raise SystemExit(f"凭证库 {ENTRY} 缺 token 或 account_id")
    return rec["token"], account


class Api:
    def __init__(self, token: str) -> None:
        self.token = token

    def __call__(self, method: str, path: str, payload=None) -> dict:
        data = json.dumps(payload).encode() if payload is not None else None
        req = urllib.request.Request(
            BASE + path, data=data, method=method,
            headers={"Authorization": f"Bearer {self.token}",
                     "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as exc:
            body = exc.read().decode() or "{}"
            try:
                return json.loads(body)
            except json.JSONDecodeError:
                return {"success": False, "errors": [{"message": f"HTTP {exc.code}: {body[:200]}"}]}

    def need(self, method: str, path: str, payload=None) -> dict:
        out = self(method, path, payload)
        if not out.get("success"):
            raise SystemExit(f"Cloudflare API 失败 {method} {path}: {out.get('errors')}")
        return out


def zone(api: Api, name: str) -> dict | None:
    out = api("GET", f"/zones?name={name}")
    if not out.get("success"):
        print(f"  查询 zone {name} 失败：{out.get('errors')}")
        return None
    hits = out.get("result") or []
    return hits[0] if hits else None


def find_tunnel(api: Api, account: str, name: str) -> dict | None:
    out = api("GET", f"/accounts/{account}/cfd_tunnel?is_deleted=false&name={name}")
    for t in out.get("result") or []:
        if t.get("name") == name:
            return t
    return None


def _zone_of(api: Api, hostname: str) -> dict | None:
    return zone(api, ".".join(hostname.split(".")[-2:]))


def cmd_plan(api: Api, account: str, hostnames: list[str]) -> int:
    print(f"账号    {account}")
    zones = api("GET", "/zones?per_page=50")
    names = [z["name"] for z in zones.get("result") or []]
    print(f"可见域  {names or '（无）'}")

    t = find_tunnel(api, account, TUNNEL_NAME)
    if t:
        print(f"tunnel  {t['id']} {t['name']} 状态={t.get('status')} 连接={len(t.get('connections') or [])}")
    else:
        print(f"tunnel  还没建（apply 会创建 {TUNNEL_NAME}）")

    blocked = 0
    for hostname in hostnames:
        root = ".".join(hostname.split(".")[-2:])
        z = _zone_of(api, hostname)
        print(f"\n{hostname}")
        if not z:
            blocked += 1
            print(f"  ✗ {root} 不在令牌可见的 zone 里 → 服务端可以先挂好，但 DNS 记录得你来建：")
            print(f"     类型 CNAME  名称 {hostname.split('.')[0]}  目标 {TUNNEL_NAME} 的 <tunnel-id>.cfargotunnel.com  代理=开")
            continue
        print(f"  zone {z['name']} ({z['id']}) {z['status']}")
        recs = api("GET", f"/zones/{z['id']}/dns_records?name={hostname}")
        if recs.get("result"):
            for r in recs["result"]:
                print(f"  DNS 已存在 {r['type']} {r['name']} -> {r['content']} proxied={r.get('proxied')}")
        else:
            print("  DNS 还没有记录（apply 会建 CNAME）")
    if blocked:
        print("\n提示：令牌的 Zone Resources 加上该域（或改成 All zones）后，apply 就能一次做完。")
        return 3
    return 0


def cmd_apply(api: Api, account: str, hostnames: list[str], origin: str) -> int:
    t = find_tunnel(api, account, TUNNEL_NAME)
    if t:
        print(f"复用 tunnel {t['id']}")
    else:
        out = api("POST", f"/accounts/{account}/cfd_tunnel",
                  {"name": TUNNEL_NAME, "config_src": "cloudflare"})
        if not out.get("success"):
            raise SystemExit(f"创建 tunnel 失败：{out.get('errors')}")
        t = out["result"]
        print(f"已创建 tunnel {t['id']}")

    cfg = {"ingress": [{"hostname": h, "service": origin} for h in hostnames]
                      + [{"service": "http_status:404"}]}
    api.need("PUT", f"/accounts/{account}/cfd_tunnel/{t['id']}/configurations", {"config": cfg})
    print("ingress 已下发：")
    for h in hostnames:
        print(f"  {h} -> {origin}")

    target = f"{t['id']}.cfargotunnel.com"
    pending = []
    for hostname in hostnames:
        z = _zone_of(api, hostname)
        if not z:
            pending.append(hostname)
            continue
        existing = api("GET", f"/zones/{z['id']}/dns_records?name={hostname}").get("result") or []
        payload = {"type": "CNAME", "name": hostname, "content": target, "proxied": True, "ttl": 1}
        if existing:
            out = api("PUT", f"/zones/{z['id']}/dns_records/{existing[0]['id']}", payload)
        else:
            out = api("POST", f"/zones/{z['id']}/dns_records", payload)
        if not out.get("success"):
            print(f"  ✗ DNS 写入失败 {hostname}: {out.get('errors')}")
            pending.append(hostname)
        else:
            print(f"  DNS 就绪 CNAME {hostname} -> {target} (proxied)")

    if pending:
        print("\n以下域名服务端已配好，但 DNS 我建不了（令牌的 Zone Resources 没包含它）：")
        for h in pending:
            print(f"  {h}  →  在 Cloudflare 面板手建：CNAME  {h.split('.')[0]}  →  {target}  （代理开启）")
        print("  或者把该 zone 加进令牌的 Zone Resources，再跑一次 apply。")
    print("\n下一步：")
    print("  1) python3 harness/admin_app.py --port 8790 --trust-proxy --secure-cookie")
    print("  2) python3 harness/deploy_cf.py run")
    return 0


def cmd_run(api: Api, account: str) -> int:
    """把 tunnel token 交给 cloudflared 前台跑（token 只存在内存与子进程环境）。"""
    import os
    import subprocess

    t = find_tunnel(api, account, TUNNEL_NAME)
    if not t:
        raise SystemExit("tunnel 还不存在，先 apply")
    tok = api.need("GET", f"/accounts/{account}/cfd_tunnel/{t['id']}/token")["result"]
    env = dict(os.environ, TUNNEL_TOKEN=tok)
    print(f"启动 cloudflared（tunnel {t['id']}）…", flush=True)
    return subprocess.call(["cloudflared", "tunnel", "--no-autoupdate", "run"],
                           env=env, stdin=subprocess.DEVNULL)


def cmd_status(api: Api, account: str, hostnames: list[str]) -> int:
    t = find_tunnel(api, account, TUNNEL_NAME)
    if not t:
        print("tunnel 不存在")
        return 1
    conns = t.get("connections") or []
    print(f"tunnel {t['id']} 状态={t.get('status')} 连接数={len(conns)}")
    for c in conns:
        print(f"  {c.get('colo_name')} opened={c.get('opened_at')} origin={c.get('origin_ip')}")
    rc = 0
    for hostname in hostnames:
        print(f"\n{hostname}")
        z = _zone_of(api, hostname)
        if z:
            for r in api("GET", f"/zones/{z['id']}/dns_records?name={hostname}").get("result") or []:
                print(f"  DNS {r['type']} {r['name']} -> {r['content']} proxied={r.get('proxied')}")
        else:
            print("  DNS 记录看不到（zone 不在令牌范围），只做端到端探测")
        req = urllib.request.Request(f"https://{hostname}/api/session",
                                     headers={"User-Agent": "colab-lab-deploy/1"})
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                body = resp.read()[:120]
                hdrs = {k.lower() for k in resp.headers}
                print(f"  HTTPS {resp.status} HSTS={'strict-transport-security' in hdrs} "
                      f"body={body!r}")
        except Exception as exc:  # noqa: BLE001
            print(f"  HTTPS 探测失败：{type(exc).__name__}: {exc}")
            rc = 1
    return rc


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Cloudflare tunnel + DNS 部署")
    ap.add_argument("action", choices=["plan", "apply", "run", "status", "run-cmd"])
    ap.add_argument("--hostname", action="append", default=None,
                    help="可重复；默认 colab.uglycat.cc")
    ap.add_argument("--origin", default=ORIGIN)
    args = ap.parse_args(argv)

    token, account = _creds()
    api = Api(token)
    hostnames = args.hostname or ["colab.uglycat.cc"]
    if args.action == "plan":
        return cmd_plan(api, account, hostnames)
    if args.action == "apply":
        return cmd_apply(api, account, hostnames, args.origin)
    if args.action in ("run", "run-cmd"):
        if args.action == "run-cmd":
            t = find_tunnel(api, account, TUNNEL_NAME)
            if not t:
                raise SystemExit("tunnel 还不存在，先 apply")
            print(f"cloudflared tunnel --no-autoupdate run   # 配合 TUNNEL_TOKEN=$(python3 harness/deploy_cf.py token)")
            return 0
        return cmd_run(api, account)
    return cmd_status(api, account, hostnames)


if __name__ == "__main__":
    raise SystemExit(main())
