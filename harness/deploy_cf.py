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
import urllib.parse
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
            BASE + path,
            data=data,
            method=method,
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
        )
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
    out = api("GET", f"/zones?name={urllib.parse.quote(name)}")
    if not out.get("success"):
        print(f"  查询 zone {name} 失败：{out.get('errors')}")
        return None
    hits = out.get("result") or []
    return hits[0] if hits else None


def find_tunnel(api: Api, account: str, name: str) -> dict | None:
    out = api("GET", f"/accounts/{account}/cfd_tunnel?is_deleted=false&name={name}")
    if not out.get("success"):
        # 读失败不能当成“tunnel 不存在”，否则 apply 会去重复创建/覆盖。
        raise SystemExit(f"查询 tunnel 失败：{out.get('errors')}")
    for t in out.get("result") or []:
        if t.get("name") == name:
            return t
    return None


def _zone_of(api: Api, hostname: str) -> dict | None:
    """用最长后缀匹配 zone，兼容 .co.uk/.com.cn 这类多段公共后缀。"""
    labels = hostname.lower().strip(".").split(".")
    for i in range(len(labels) - 1):
        candidate = ".".join(labels[i:])
        z = zone(api, candidate)
        if z and z.get("name") == candidate:
            return z
    return None


def parse_routes(items: list[str] | None) -> dict[str, str]:
    """把 --route host=origin 解析成映射；host 统一小写。"""
    routes: dict[str, str] = {}
    for item in items or []:
        if "=" not in item:
            raise SystemExit(f"--route 需要 HOST=ORIGIN，收到 {item!r}")
        host, origin = item.split("=", 1)
        host = host.strip().lower()
        origin = origin.strip()
        if not host or not origin.startswith(("http://", "https://")):
            raise SystemExit(f"--route 格式错误（origin 必须是 http(s) URL）：{item!r}")
        routes[host] = origin
    return routes


def existing_ingress(api: Api, account: str, tunnel_id: str) -> list[dict]:
    """读取现有 ingress；读取失败必须中止，不能当成“空配置”。

    云端的 PUT configurations 是整体替换。若这里把一次失败读请求吞成 []，
    apply 就会只写本次的 host，静默删掉主 relay / 后台域名的路由。
    """
    out = api("GET", f"/accounts/{account}/cfd_tunnel/{tunnel_id}/configurations")
    if not out.get("success"):
        raise SystemExit(
            "读取 tunnel ingress 失败，拒绝继续（否则可能用空配置覆盖线上路由）："
            f"{out.get('errors')}"
        )
    cfg = (out.get("result") or {}).get("config") or {}
    return list(cfg.get("ingress") or [])


def _is_terminal_catchall(entry: dict) -> bool:
    return (
        not entry.get("hostname")
        and not entry.get("path")
        and entry.get("service") == "http_status:404"
    )


def build_ingress(
    existing: list[dict],
    routes: dict[str, str],
    bridge_origin: str | None,
    *,
    replace: bool,
    bridge_host: str = "colab.uglycat.cc",
) -> list[dict]:
    """合并 ingress：默认保留未提及的 host，只覆盖本次指定的 host。

    Cloudflare 的 PUT configurations 会整体替换 ingress，所以“只加一条路由”
    必须先读旧配置再合并；否则会把主 relay / 后台域名一起删掉。
    """
    # 只丢掉“最后那条无 hostname 的 404 兜底”；带 path/hostname 的 404 是
    # 有意的拒绝规则，必须保留。
    base = [] if replace else [e for e in existing if not _is_terminal_catchall(e)]
    target_hosts = {h.lower() for h in routes}
    kept_paths: list[dict] = []
    kept_hosts: list[dict] = []
    kept_fallback: list[dict] = []
    for entry in base:
        host = (entry.get("hostname") or "").lower()
        path = entry.get("path")
        if not host:
            # 无 hostname 的 path 规则放最前（对所有 host 生效）；无 hostname
            # 的默认服务必须放最后，否则会遮住后面新加的 host 规则。
            (kept_paths if path else kept_fallback).append(dict(entry))
            continue
        if bridge_origin and host == bridge_host.lower() and path == "/v1/tunnel/register":
            continue
        # 本次显式指定的 host：丢掉旧的同名 host 级规则，下面重新加。
        if host in target_hosts and not path:
            continue
        (kept_paths if path else kept_hosts).append(dict(entry))
    merged: list[dict] = list(kept_paths)
    # 更具体的 path 规则必须排在 hostname 规则前面。
    if bridge_origin:
        merged.append(
            {"hostname": bridge_host, "path": "/v1/tunnel/register", "service": bridge_origin}
        )
    merged += kept_hosts
    merged += [{"hostname": h, "service": origin} for h, origin in routes.items()]
    merged += kept_fallback
    if not kept_fallback:
        merged.append({"service": "http_status:404"})
    return merged


def cmd_plan(
    api: Api,
    account: str,
    routes: dict[str, str],
    bridge_origin: str | None = None,
    bridge_host: str = "colab.uglycat.cc",
) -> int:
    print(f"账号    {account}")
    zones = api("GET", "/zones?per_page=50")
    names = [z["name"] for z in zones.get("result") or []]
    print(f"可见域  {names or '（无）'}")

    t = find_tunnel(api, account, TUNNEL_NAME)
    if t:
        print(
            f"tunnel  {t['id']} {t['name']} 状态={t.get('status')} 连接={len(t.get('connections') or [])}"
        )
        current = existing_ingress(api, account, t["id"])
        if current:
            print("现有 ingress：")
            for e in current:
                host = e.get("hostname") or "*"
                path = e.get("path") or ""
                print(f"  {host}{path} -> {e.get('service')}")
    else:
        print(f"tunnel  还没建（apply 会创建 {TUNNEL_NAME}）")
    if bridge_origin:
        print(f"bridge   {bridge_host}/v1/tunnel/register -> {bridge_origin}")

    blocked = 0
    for hostname, origin in routes.items():
        root = ".".join(hostname.split(".")[-2:])
        z = _zone_of(api, hostname)
        print(f"\n{hostname} -> {origin}")
        if not z:
            blocked += 1
            print(f"  ✗ {root} 不在令牌可见的 zone 里 → 服务端可以先挂好，但 DNS 记录得你来建：")
            print(
                f"     类型 CNAME  名称 {hostname.split('.')[0]}  目标 {TUNNEL_NAME} 的 <tunnel-id>.cfargotunnel.com  代理=开"
            )
            continue
        print(f"  zone {z['name']} ({z['id']}) {z['status']}")
        recs = api("GET", f"/zones/{z['id']}/dns_records?name={hostname}")
        if recs.get("result"):
            for r in recs["result"]:
                print(
                    f"  DNS 已存在 {r['type']} {r['name']} -> {r['content']} proxied={r.get('proxied')}"
                )
        else:
            print("  DNS 还没有记录（apply 会建 CNAME）")
    if blocked:
        print("\n提示：令牌的 Zone Resources 加上该域（或改成 All zones）后，apply 就能一次做完。")
        return 3
    return 0


def cmd_apply(
    api: Api,
    account: str,
    routes: dict[str, str],
    origin: str,
    bridge_origin: str | None = None,
    *,
    replace: bool = False,
    bridge_host: str = "colab.uglycat.cc",
    force_dns: bool = False,
) -> int:
    t = find_tunnel(api, account, TUNNEL_NAME)
    if t:
        print(f"复用 tunnel {t['id']}")
    else:
        out = api(
            "POST",
            f"/accounts/{account}/cfd_tunnel",
            {"name": TUNNEL_NAME, "config_src": "cloudflare"},
        )
        if not out.get("success"):
            raise SystemExit(f"创建 tunnel 失败：{out.get('errors')}")
        t = out["result"]
        print(f"已创建 tunnel {t['id']}")

    current = existing_ingress(api, account, t["id"])
    ingress = build_ingress(
        current, routes, bridge_origin, replace=replace, bridge_host=bridge_host
    )
    api.need(
        "PUT",
        f"/accounts/{account}/cfd_tunnel/{t['id']}/configurations",
        {"config": {"ingress": ingress}},
    )
    print("ingress 已下发：")
    if bridge_origin:
        print(f"  {bridge_host}/v1/tunnel/register -> {bridge_origin}")
    for h, o in routes.items():
        print(f"  {h} -> {o}")

    target = f"{t['id']}.cfargotunnel.com"
    pending = []
    for hostname in routes:
        z = _zone_of(api, hostname)
        if not z:
            pending.append(hostname)
            continue
        lookup = api("GET", f"/zones/{z['id']}/dns_records?name={hostname}")
        if not lookup.get("success"):
            print(f"  ✗ DNS 读取失败 {hostname}: {lookup.get('errors')}")
            pending.append(hostname)
            continue
        existing = lookup.get("result") or []
        payload = {"type": "CNAME", "name": hostname, "content": target, "proxied": True, "ttl": 1}
        mine = next(
            (r for r in existing if r.get("type") == "CNAME" and r.get("content") == target), None
        )
        if mine:
            out = api("PUT", f"/zones/{z['id']}/dns_records/{mine['id']}", payload)
        elif existing and not force_dns:
            # 不覆盖别人的 A/AAAA/MX/CNAME：先让人看清楚，再决定是否 --force-dns。
            print(
                f"  ✗ DNS 冲突 {hostname}: 已有 {[(r.get('type'), r.get('content')) for r in existing]}"
            )
            print(f"    如果确认要改成 CNAME {target}，加 --force-dns 重跑。")
            pending.append(hostname)
            continue
        elif existing:
            out = api("PUT", f"/zones/{z['id']}/dns_records/{existing[0]['id']}", payload)
        else:
            out = api("POST", f"/zones/{z['id']}/dns_records", payload)
        if not out.get("success"):
            print(f"  ✗ DNS 写入失败 {hostname}: {out.get('errors')}")
            pending.append(hostname)
        else:
            print(f"  DNS 就绪 CNAME {hostname} -> {target} (proxied)")

    if pending:
        print("\n以下域名的 DNS 未完成（zone 不可见 / 记录冲突 / 写入失败）：")
        for h in pending:
            print(f"  {h}  →  手工确认：CNAME  {h.split('.')[0]}  →  {target}  （代理开启）")
        print("  zone 不可见时把该域加进令牌的 Zone Resources；记录冲突时先确认再 --force-dns。")
    print("\n下一步：")
    print("  1) python3 harness/admin_app.py --port 8790 --trust-proxy --secure-cookie")
    print("  2) python3 harness/deploy_cf.py run")
    return 3 if pending else 0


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
    return subprocess.call(
        ["cloudflared", "tunnel", "--no-autoupdate", "run"], env=env, stdin=subprocess.DEVNULL
    )


def cmd_status(api: Api, account: str, routes: dict[str, str]) -> int:
    t = find_tunnel(api, account, TUNNEL_NAME)
    if not t:
        print("tunnel 不存在")
        return 1
    conns = t.get("connections") or []
    print(f"tunnel {t['id']} 状态={t.get('status')} 连接数={len(conns)}")
    for c in conns:
        print(f"  {c.get('colo_name')} opened={c.get('opened_at')} origin={c.get('origin_ip')}")
    rc = 0
    for hostname, origin in routes.items():
        print(f"\n{hostname} -> {origin}")
        z = _zone_of(api, hostname)
        if z:
            for r in (
                api("GET", f"/zones/{z['id']}/dns_records?name={hostname}").get("result") or []
            ):
                print(f"  DNS {r['type']} {r['name']} -> {r['content']} proxied={r.get('proxied')}")
        else:
            print("  DNS 记录看不到（zone 不在令牌范围），只做端到端探测")
        # 不要假定每个 host 都是 admin：relay 的根路径可能返回 4xx，但链路是通的。
        # 只要 TLS/HTTP 有响应就算可达；只有 5xx/连接失败才判失败。
        req = urllib.request.Request(
            f"https://{hostname}/", headers={"User-Agent": "colab-lab-deploy/1"}
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                body = resp.read()[:120]
                hdrs = {k.lower() for k in resp.headers}
                print(
                    f"  HTTPS {resp.status} HSTS={'strict-transport-security' in hdrs} "
                    f"body={body!r}"
                )
        except urllib.error.HTTPError as exc:
            hdrs = {k.lower() for k in (exc.headers or {})}
            print(f"  HTTPS {exc.code}（端点可达）HSTS={'strict-transport-security' in hdrs}")
            if exc.code >= 500:
                rc = 1
        except Exception as exc:  # noqa: BLE001
            print(f"  HTTPS 探测失败：{type(exc).__name__}: {exc}")
            rc = 1
    return rc


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Cloudflare tunnel + DNS 部署")
    ap.add_argument("action", choices=["plan", "apply", "run", "status", "run-cmd"])
    ap.add_argument(
        "--hostname",
        action="append",
        default=None,
        help="可重复；默认 colab.uglycat.cc；origin 用 --origin",
    )
    ap.add_argument("--origin", default=ORIGIN, help=f"--hostname 的默认源（默认 {ORIGIN}）")
    ap.add_argument(
        "--route",
        action="append",
        default=None,
        metavar="HOST=ORIGIN",
        help="可重复：给指定 host 单独设 origin，如 "
        "colab-relay.stickland.top=http://127.0.0.1:18881",
    )
    ap.add_argument(
        "--bridge-origin",
        default=None,
        help="可选：BRIDGE_HOST/v1/tunnel/register 的 bridge relay 源，如 http://127.0.0.1:18881",
    )
    ap.add_argument(
        "--bridge-host",
        default="colab.uglycat.cc",
        help="bridge 注册路径挂在哪个 host（默认 colab.uglycat.cc）",
    )
    ap.add_argument(
        "--force-dns",
        action="store_true",
        help="允许覆盖同一 hostname 上已有的非本 tunnel CNAME/A 记录",
    )
    ap.add_argument(
        "--replace", action="store_true", help="整体替换 ingress（默认合并：保留未提及的 host）"
    )
    args = ap.parse_args(argv)

    token, account = _creds()
    api = Api(token)
    # 只有完全没给 host/route 时才补默认主域名；--route-only 不要顺手改主站。
    hostnames = args.hostname
    if hostnames is None and not args.route:
        hostnames = ["colab.uglycat.cc"]
    routes = {h.strip().lower(): args.origin for h in (hostnames or []) if h.strip()}
    routes.update(parse_routes(args.route))
    if args.action == "plan":
        return cmd_plan(api, account, routes, args.bridge_origin, args.bridge_host)
    if args.action == "apply":
        return cmd_apply(
            api,
            account,
            routes,
            args.origin,
            args.bridge_origin,
            replace=args.replace,
            bridge_host=args.bridge_host,
            force_dns=args.force_dns,
        )
    if args.action in ("run", "run-cmd"):
        if args.action == "run-cmd":
            t = find_tunnel(api, account, TUNNEL_NAME)
            if not t:
                raise SystemExit("tunnel 还不存在，先 apply")
            print("python3 harness/deploy_cf.py run   # 从凭证库取 token 并前台启动 cloudflared")
            return 0
        return cmd_run(api, account)
    return cmd_status(api, account, routes)


if __name__ == "__main__":
    raise SystemExit(main())
