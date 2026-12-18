#!/usr/bin/env python3
"""冒烟：真实 LeaseManager 监控线程 + 真实 StateStore，离线 WS404 transport。

验证修改模块的关键路径：heartbeat 一次 WS404 后落盘证据 → 共享复核线程
注销租约（lost/successor_needed），全程不再发第二次请求。
"""
from __future__ import annotations

import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import gitcred_capability as gc  # noqa: E402
import scheduler as sch  # noqa: E402

WS404 = "execute failed: websocket 404 not found"
calls: list[str] = []


def execute(proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint):
    calls.append(kernel_id)
    raise RuntimeError(WS404)


def phase_gitcred() -> bool:
    """真实 ensure_lease_staging 公共接口：一次 WS404 后同实例永不再打。"""
    import os

    saved = {k: os.environ.get(k) for k in (gc.CAPABILITY_ENV, *gc.CAPABILITY_KEYS)}
    os.environ[gc.CAPABILITY_ENV] = "1"
    os.environ.update(
        {
            "BRIDGE_CRED_URL": "https://cred.invalid/broker",
            "BRIDGE_CRED_TOKEN": "cbt_placeholder-not-a-real-token-0001",
            "BRIDGE_CRED_EXPIRES": "2030-01-01T00:00:00Z",
            "BRIDGE_CRED_MAX_EXPIRES": "2030-01-02T00:00:00Z",
            "BRIDGE_CRED_ID": "cap-placeholder-1",
            "BRIDGE_CRED_LANE": "lane-placeholder",
            "BRIDGE_CRED_LEASE": "lease-placeholder",
        }
    )
    calls2: list[str] = []
    fail = [True]

    def execute2(proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint):
        kind = "capability" if "__GITCRED_CAPABILITY__" in code else "scrub"
        calls2.append(kind)
        if fail[0]:
            raise RuntimeError(WS404)
        if kind == "capability":
            return ('__GITCRED_CAPABILITY__ {"mode": "capability", "helper": "!cred-git-helper"}', "", 0)
        return ('__GITCRED_SCRUB__ {"removed": [], "absent": [], "helper_unset": []}', "", 0)

    try:
        with tempfile.TemporaryDirectory() as td:
            store = sch.StateStore(Path(td) / "state.json")
            mgr = el.LeaseManager(
                store,
                token_for=lambda slug: "account-token-placeholder",
                relay_token="relay-token-placeholder",
                config=el.LeaseConfig(
                    bridge_url="https://colab.invalid/dl/bridge/deadbeef",
                    bridge_sha256="deadbeef",
                    ttl_s=3600,
                    monitor_interval_s=0.02,
                    execute_heartbeat=False,
                    okx_sweep=False,
                    workspace_provision=False,
                    sync_workspace=False,
                    kernel_dead_retire_after=2,
                ),
                allocate=lambda *a, **k: {
                    "endpoint": "m-s-smoke",
                    "proxy_url": "https://proxy.invalid",
                    "proxy_token": "proxy-token-placeholder",
                },
                start_keepalive=lambda *a, **k: None,
                create_session=lambda *a, **k: "kernel-cred",
                execute_code=execute2,
                unassign=lambda *a, **k: None,
                allocate_existing=lambda *a, **k: {},
            )
            now = time.time()
            store.add_lease(
                {
                    "id": "CRED1",
                    "account": "primary",
                    "status": el.LEASE_ACTIVE,
                    "accelerator": "CPU",
                    "name": "colab",
                    "role": "active",
                    "created": now - 100,
                    "started": now - 90,
                    "updated": now - 90,
                    "expires_at": now + 3600,
                    "endpoint": "m-s-smoke",
                }
            )
            mgr._live["CRED1"] = {
                "token": "account-token-placeholder",
                "endpoint": "m-s-smoke",
                "proxy_url": "https://proxy.invalid",
                "proxy_token": "proxy-token-placeholder",
                "kernel_id": "kernel-cred",
                "keepalive": None,
            }
            codes = []
            for _ in range(2):
                try:
                    mgr.ensure_lease_staging("CRED1")
                    codes.append("ok")
                except el.GitCredCapabilityMissing as exc:
                    codes.append(str(exc.error_code))
            after_404 = mgr.get("CRED1")
            fail[0] = False
            mgr._note_kernel_alive("CRED1", source="smoke_alive")
            try:
                mgr.ensure_lease_staging("CRED1")
                codes.append("ok_after_alive")
            except el.GitCredCapabilityMissing as exc:
                codes.append(str(exc.error_code))
            after_alive = mgr.get("CRED1")
            mgr.shutdown()
            print(f"gitcred_codes={codes} remote_calls={len(calls2)} {calls2}")
            print(
                "gitcred_after_404 streak=%s source=%s; after_alive streak=%s"
                % (
                    after_404.get("kernel_dead_streak"),
                    after_404.get("kernel_dead_source"),
                    after_alive.get("kernel_dead_streak"),
                )
            )
            return (
                len(calls2) == 2
                and codes
                == [
                    "git_credentials_capability_unavailable",
                    "git_credentials_capability_skipped",
                    "ok_after_alive",
                ]
            )
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def main() -> int:
    with tempfile.TemporaryDirectory() as td:
        store = sch.StateStore(Path(td) / "state.json")
        mgr = el.LeaseManager(
            store,
            token_for=lambda slug: "account-token-placeholder",
            relay_token="relay-token-placeholder",
            config=el.LeaseConfig(
                bridge_url="https://colab.invalid/dl/bridge/deadbeef",
                bridge_sha256="deadbeef",
                ttl_s=3600,
                monitor_interval_s=0.02,
                probe_interval_s=10**9,
                execute_heartbeat=True,
                execute_heartbeat_interval_s=0.001,
                okx_sweep=False,
                workspace_provision=False,
                sync_workspace=False,
                kernel_dead_retire_after=2,
                kernel_dead_recheck_s=0.01,
                state_file=str(Path(td) / "public.json"),
            ),
            allocate=lambda *a, **k: {
                "endpoint": "m-s-smoke",
                "proxy_url": "https://proxy.invalid",
                "proxy_token": "proxy-token-placeholder",
            },
            start_keepalive=lambda *a, **k: None,
            create_session=lambda *a, **k: "kernel-smoke",
            execute_code=execute,
            unassign=lambda *a, **k: None,
            allocate_existing=lambda *a, **k: {},
        )
        mgr.start()
        now = time.time()
        store.add_lease(
            {
                "id": "SMOKE1",
                "account": "primary",
                "status": el.LEASE_ACTIVE,
                "accelerator": "CPU",
                "name": "colab",
                "role": "active",
                "created": now - 100,
                "started": now - 90,
                "updated": now - 90,
                "expires_at": now + 3600,
                "last_probe_at": now + 10**9,
                "bridge_sha256": "deadbeef",
                "endpoint": "m-s-smoke",
            }
        )
        mgr._live["SMOKE1"] = {
            "token": "account-token-placeholder",
            "endpoint": "m-s-smoke",
            "proxy_url": "https://proxy.invalid",
            "proxy_token": "proxy-token-placeholder",
            "kernel_id": "kernel-smoke",
            "keepalive": None,
        }
        deadline = time.time() + 5.0
        rec = {}
        while time.time() < deadline:
            rec = mgr.get("SMOKE1")
            if rec.get("status") != el.LEASE_ACTIVE:
                break
            time.sleep(0.02)
        time.sleep(0.1)
        mgr.shutdown()
        print(f"remote_calls={len(calls)} kernels={calls}")
        print(
            "final_status=%s lost_reason=%s successor_needed=%s "
            "kernel_dead_streak=%s kernel_dead_source=%s"
            % (
                rec.get("status"),
                rec.get("lost_reason"),
                rec.get("successor_needed"),
                rec.get("kernel_dead_streak"),
                rec.get("kernel_dead_source"),
            )
        )
        print(
            "inflight_after=heartbeat:%s sweep:%s"
            % (sorted(mgr._heartbeating), sorted(mgr._sweeping))
        )
        ok = (
            len(calls) == 1
            and rec.get("status") == el.LEASE_LOST
            and rec.get("successor_needed") is True
            and not mgr._heartbeating
            and not mgr._sweeping
        )
        print("SMOKE_OK" if ok else "SMOKE_FAIL")
        ok2 = phase_gitcred()
        print("GITCRED_SMOKE_OK" if ok2 else "GITCRED_SMOKE_FAIL")
        return 0 if ok and ok2 else 1


if __name__ == "__main__":
    raise SystemExit(main())
