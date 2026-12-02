#!/usr/bin/env python3
"""ROOTFIX-PORTFIX 回归：自动映射端口必须避开宿主已占用端口。

背景（2026-12-02 实证）：自动映射给 cozzy1163 分了 ``colab-h`` / 19010，而
19010 早被宿主 nginx stream 的 Xray 入站占着（SNI www.bing.com →
127.0.0.1:19010）。relay 绑不上 → 每 30s 重试失败 → executor REGISTER 被拒
（not in backend list）→ 该后端永远挂不上、前端恒显 503。本文件锁住四件事：

1. **分配避让**：候选端口先在宿主上真实试绑，被占就跳到下一个；预留端口同样跳过；
2. **启动/重读对账**：已持久化的自动映射端口被外部进程占用（试绑失败且
   relay-status 里该 backend 没在监听）→ 改派到下一个可用端口并**持久化**；
3. **手动映射只告警**：rotation.json 显式配置 / ``source=manual`` 的端口不改派；
4. **reserved_ports**：rotation.json 顶层预留集在分配与对账里都生效。

探测用真实 socket 占端口验证（不 mock 内核语义）；控制器用例注入固定探针，
避免依赖执行机的 1900x 端口状态。
"""

from __future__ import annotations

import json
import os
import socket
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import logging_setup  # noqa: E402
import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402
from test_rotation_dual_lease import FakeLeaseManager, account_dicts  # noqa: E402

NOW = 3_000_000.0
BUDGET = {"max_hours_24h": 8, "max_hours_7d": 40, "max_starts_24h": 10}
SLUGS = ("primary", "cozzy1141", "cozzy1178")


def occupy_port(start: int = 19020, end: int = 19080) -> tuple[socket.socket, int]:
    """真实占用一个端口（bind + listen），返回 (socket, port)。

    用 ``listen()`` 让占用方和 nginx/Xray 的形态一致；探测端故意不设
    SO_REUSEADDR，因此一定能看到 EADDRINUSE。
    """
    for port in range(start, end):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.bind((rc.PROXY_HOST, port))
            sock.listen(1)
        except OSError:
            sock.close()
            continue
        return sock, port
    raise unittest.SkipTest(f"{start}-{end} 全被占，跳过需要真实端口的用例")


def account(backend: str, port: int) -> rc.AccountConfig:
    return rc.AccountConfig(backend=backend, port=port, budget=rot.Budget(24.0, 168.0, 8))


def mapping_doc(slug: str, backend: str, port: int, source: str = "auto") -> dict:
    return {
        "version": rc.MAPPING_VERSION,
        "updated": 0.0,
        "accounts": {
            slug: {
                "backend": backend,
                "port": port,
                "source": source,
                "assigned_at": 0.0,
            }
        },
        "migrations": {},
    }


def relay_state(name: str, port: int, *, listen: bool, error: str = "") -> dict:
    return {
        name: {
            "name": name,
            "addr": f"127.0.0.1:{port}",
            "listen": listen,
            "error": error,
            "failed_at": int(NOW),
        }
    }


# ── 1. 试绑探测本身 ────────────────────────────────────────────────────────


class ProbeTest(unittest.TestCase):
    def test_probe_detects_real_listener(self):
        sock, port = occupy_port()
        try:
            self.assertFalse(rc.probe_port_bindable(port), "被占端口必须探测为不可用")
        finally:
            sock.close()
        self.assertTrue(rc.probe_port_bindable(port), "释放后必须能重新绑定")

    def test_probe_rejects_invalid_ports(self):
        for bad in (0, -1, 65536, True):
            self.assertFalse(rc.probe_port_bindable(bad))

    def test_read_relay_backend_states(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "relay-status.json"
            path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "updated": NOW - 5,
                        "groups": [
                            {
                                "id": "18881",
                                "backend_states": [
                                    {"name": "colab-h", "addr": "127.0.0.1:19010",
                                     "listen": False, "error": "address already in use"},
                                    {"name": "colab-b", "addr": "127.0.0.1:19003", "listen": True},
                                ],
                            }
                        ],
                    }
                )
            )
            states = rc.read_relay_backend_states(path, now=NOW)
            self.assertIsNotNone(states)
            self.assertFalse(states["colab-h"]["listen"])
            self.assertTrue(states["colab-b"]["listen"])
            self.assertEqual(rc._addr_port(states["colab-h"]["addr"]), 19010)
            # 过期 → 不可确认（None），调用方据此不自动改派。
            self.assertIsNone(rc.read_relay_backend_states(path, now=NOW + 10_000))
            # 缺失 → 不可确认。
            self.assertIsNone(rc.read_relay_backend_states(Path(tmp) / "nope.json", now=NOW))


# ── 2. 分配避让 ───────────────────────────────────────────────────────────


class AllocationTest(unittest.TestCase):
    def test_reserved_ports_default_empty(self):
        self.assertEqual(rot.RotationConfig().reserved_ports, ())
        self.assertEqual(rc.DEFAULT_RESERVED_PORTS, ())

    def test_next_free_port_skips_used_and_reserved(self):
        got = rc._next_free_port({19002, 19003, 19004}, reserved_ports=(19005,), start=19002)
        self.assertEqual(got, 19006)

    def test_next_free_port_skips_really_bound_port(self):
        sock, port = occupy_port()
        try:
            used = set(range(rc.AUTO_PORT_START, port))
            got = rc._next_free_port(used, port_probe=rc.probe_port_bindable)
            self.assertNotEqual(got, port)
            self.assertGreater(got, port)
            self.assertTrue(rc.probe_port_bindable(got))
        finally:
            sock.close()

    def test_allocate_slot_skips_occupied_and_reserved(self):
        sock, port = occupy_port(19040, 19100)
        try:
            backend, got = rc.allocate_slot(
                {"colab-a"},
                set(range(rc.AUTO_PORT_START, port)),
                reserved_ports=(port + 1,),
                port_probe=rc.probe_port_bindable,
            )
        finally:
            sock.close()
        self.assertEqual(backend, "colab-b")
        self.assertGreaterEqual(got, port + 2)
        self.assertTrue(rc.probe_port_bindable(got))

    def test_resolve_skips_reserved_and_occupied(self):
        accounts = {
            "primary": account("colab-a", 19002),
            "cozzy1141": account("colab-b", 19003),
            "cozzy1147": account("colab-c", 19004),
            "cozzy1149": account("colab-d", 19005),
            "cozzy1148": account("colab-e", 19006),
        }
        mapping = {"version": 1, "updated": 0.0, "accounts": {}, "migrations": {}}
        resolved, mapping, changed = rc.resolve_account_configs(
            ("primary", "cozzy1148", "new"),
            accounts,
            mapping,
            0.0,
            reserved_ports=(19007,),
            port_probe=lambda p: p != 19008,
        )
        self.assertTrue(changed)
        # 19007 预留、19008 被占 → 新账号跳过两者，落到更后面的可用端口。
        port = resolved["new"].port
        self.assertGreaterEqual(port, 19009)
        self.assertNotIn(port, (19007, 19008))
        self.assertEqual(mapping["accounts"]["new"]["port"], port)
        self.assertEqual(mapping["accounts"]["new"]["source"], "auto")


# ── 3. 对账（纯函数）────────────────────────────────────────────────────


class ReconcileFunctionTest(unittest.TestCase):
    def test_auto_mapping_reassigned_when_occupied(self):
        accounts = {"acct": account("colab-x", 19010)}
        mapping = mapping_doc("acct", "colab-x", 19010)
        changes, warnings = rc.reconcile_mapping_ports(
            accounts,
            mapping,
            port_probe=lambda p: p != 19010,
            relay_states=relay_state("colab-x", 19010, listen=False),
            now=NOW,
        )
        self.assertEqual(warnings, [])
        self.assertEqual(len(changes), 1)
        change = changes[0]
        self.assertEqual(change["account"], "acct")
        self.assertEqual(change["backend"], "colab-x")
        self.assertEqual(change["from_port"], 19010)
        self.assertNotEqual(change["to_port"], 19010)
        self.assertEqual(change["reason"], "occupied")
        entry = mapping["accounts"]["acct"]
        self.assertEqual(entry["port"], change["to_port"])
        self.assertEqual(entry["reassigned_from"], 19010)
        self.assertEqual(entry["reassigned_reason"], "occupied")
        self.assertEqual(entry["source"], "auto")
        self.assertEqual(accounts["acct"].port, change["to_port"])

    def test_reconcile_with_real_socket_occupied(self):
        sock, port = occupy_port()
        accounts = {"acct": account("colab-x", port)}
        mapping = mapping_doc("acct", "colab-x", port)
        try:
            changes, warnings = rc.reconcile_mapping_ports(
                accounts,
                mapping,
                port_probe=rc.probe_port_bindable,
                relay_states=relay_state("colab-x", port, listen=False),
                now=NOW,
            )
        finally:
            sock.close()
        self.assertEqual(warnings, [])
        self.assertEqual(len(changes), 1)
        self.assertEqual(changes[0]["from_port"], port)
        new_port = mapping["accounts"]["acct"]["port"]
        self.assertNotEqual(new_port, port)
        self.assertTrue(rc.probe_port_bindable(new_port))

    def test_relay_owned_port_is_not_a_conflict(self):
        # 试绑失败但 relay 自己正在该端口监听（relay-status listen=true）→ 正常。
        accounts = {"acct": account("colab-x", 19010)}
        mapping = mapping_doc("acct", "colab-x", 19010)
        changes, warnings = rc.reconcile_mapping_ports(
            accounts,
            mapping,
            port_probe=lambda p: p != 19010,
            relay_states=relay_state("colab-x", 19010, listen=True),
            now=NOW,
        )
        self.assertEqual((changes, warnings), ([], []))
        self.assertEqual(mapping["accounts"]["acct"]["port"], 19010)

    def test_relay_status_unknown_does_not_reassign(self):
        accounts = {"acct": account("colab-x", 19010)}
        mapping = mapping_doc("acct", "colab-x", 19010)
        changes, warnings = rc.reconcile_mapping_ports(
            accounts,
            mapping,
            port_probe=lambda p: p != 19010,
            relay_states=None,
            now=NOW,
        )
        self.assertEqual(changes, [])
        self.assertEqual(len(warnings), 1)
        self.assertEqual(warnings[0]["kind"], "port_conflict_unverified")
        self.assertEqual(mapping["accounts"]["acct"]["port"], 19010)

    def test_manual_mapping_warns_but_never_reassigns(self):
        accounts = {"manual": account("colab-m", 19010)}
        mapping = {"version": 1, "updated": 0.0, "accounts": {}, "migrations": {}}
        changes, warnings = rc.reconcile_mapping_ports(
            accounts,
            mapping,
            manual_slugs={"manual"},
            port_probe=lambda p: p != 19010,
            relay_states=relay_state("colab-m", 19010, listen=False),
            now=NOW,
        )
        self.assertEqual(changes, [])
        self.assertEqual(len(warnings), 1)
        self.assertEqual(warnings[0]["kind"], "port_conflict_manual")
        self.assertEqual(warnings[0]["reason"], "occupied")
        self.assertEqual(accounts["manual"].port, 19010)

    def test_source_manual_entry_warns_but_never_reassigns(self):
        accounts = {"acct": account("colab-x", 19010)}
        mapping = mapping_doc("acct", "colab-x", 19010, source="manual")
        changes, warnings = rc.reconcile_mapping_ports(
            accounts,
            mapping,
            port_probe=lambda p: p != 19010,
            relay_states=relay_state("colab-x", 19010, listen=False),
            now=NOW,
        )
        self.assertEqual(changes, [])
        self.assertEqual([w["kind"] for w in warnings], ["port_conflict_manual"])
        self.assertEqual(mapping["accounts"]["acct"]["port"], 19010)

    def test_reserved_port_moves_auto_mapping_even_if_free(self):
        accounts = {"acct": account("colab-x", 19007)}
        mapping = mapping_doc("acct", "colab-x", 19007)
        changes, warnings = rc.reconcile_mapping_ports(
            accounts,
            mapping,
            reserved_ports=(19007,),
            port_probe=lambda p: True,
            relay_states={},
            now=NOW,
        )
        self.assertEqual(warnings, [])
        self.assertEqual(len(changes), 1)
        self.assertEqual(changes[0]["from_port"], 19007)
        self.assertEqual(changes[0]["reason"], "reserved")
        self.assertNotEqual(changes[0]["to_port"], 19007)

    def test_reserved_port_warns_for_manual_mapping(self):
        accounts = {"manual": account("colab-m", 19010)}
        changes, warnings = rc.reconcile_mapping_ports(
            accounts,
            {"version": 1, "updated": 0.0, "accounts": {}, "migrations": {}},
            reserved_ports=(19010,),
            manual_slugs={"manual"},
            port_probe=lambda p: True,
            relay_states={},
            now=NOW,
        )
        self.assertEqual(changes, [])
        self.assertEqual(warnings[0]["reason"], "reserved")
        self.assertEqual(accounts["manual"].port, 19010)

    def test_new_port_skips_reserved_and_occupied(self):
        accounts = {"acct": account("colab-x", 19010)}
        mapping = mapping_doc("acct", "colab-x", 19010)
        changes, _ = rc.reconcile_mapping_ports(
            accounts,
            mapping,
            reserved_ports=(19006,),
            port_probe=lambda p: p not in (19007, 19010),
            relay_states=relay_state("colab-x", 19010, listen=False),
            now=NOW,
        )
        new_port = changes[0]["to_port"]
        self.assertNotIn(new_port, (19006, 19007, 19010))


# ── 4. 控制器集成 ─────────────────────────────────────────────────────────


class ControllerFixture(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        self.state_path = self.dir / "state" / "rotation.json"
        self.control_path = self.dir / "state" / "colab-proxy.json"
        self.status_path = self.dir / "state" / "colab-proxy-status.json"
        self.account_map_path = self.dir / "state" / "account-backends.json"
        self.relay_status_path = self.dir / "state" / "relay-status.json"
        self.policy_dir = self.dir / "policy"
        self.policy_dir.mkdir()
        self.write_config()

    def tearDown(self):
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    def write_config(self, *, accounts=None, reserved=None, **overrides):
        doc = {
            "enabled": True,
            "lead_s": 3600,
            "window_s": 21600,
            "accounts": accounts
            if accounts is not None
            else {
                "primary": {"backend": "colab-a", "port": 19002, "budget": BUDGET},
                "cozzy1141": {"backend": "colab-b", "port": 19003, "budget": BUDGET},
            },
        }
        if reserved is not None:
            doc["reserved_ports"] = reserved
        doc.update(overrides)
        self.config_path.write_text(json.dumps(doc))

    def write_mapping(self, accounts: dict, *, mtime: float | None = None) -> None:
        self.account_map_path.parent.mkdir(parents=True, exist_ok=True)
        self.account_map_path.write_text(
            json.dumps(
                {
                    "version": rc.MAPPING_VERSION,
                    "updated": 0.0,
                    "accounts": accounts,
                    "migrations": {},
                }
            )
        )
        if mtime is not None:
            os.utime(self.account_map_path, (mtime, mtime))

    def write_relay_status(self, states: list[dict], *, updated: float = NOW) -> None:
        self.relay_status_path.parent.mkdir(parents=True, exist_ok=True)
        self.relay_status_path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "pid": 1,
                    "updated": updated,
                    "groups": [
                        {
                            "id": "18881",
                            "listen": "127.0.0.1:18881",
                            "enabled": True,
                            "agents": 0,
                            "backend_states": states,
                        }
                    ],
                }
            )
        )

    def controller(self, mgr, *, probe=None, slugs=SLUGS, **kw):
        kw.setdefault("reachability_provider", lambda host, port: True)
        kw.setdefault("relay_policy_dir", self.policy_dir)
        return rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.control_path,
            proxy_status_path=self.status_path,
            account_map_path=self.account_map_path,
            relay_status_path=self.relay_status_path,
            accounts_provider=lambda: account_dicts(*slugs),
            now=lambda: NOW,
            port_probe=probe,
            **kw,
        )

    def mapping(self) -> dict:
        return json.loads(self.account_map_path.read_text())

    def state(self) -> dict:
        return json.loads(self.state_path.read_text())

    def alert_kinds(self) -> list[str]:
        return [a.get("kind") for a in self.state().get("alerts") or []]


class ControllerReconcileTest(ControllerFixture):
    def test_tick_reassigns_auto_mapping_conflict_and_persists(self):
        self.write_mapping(
            {"cozzy1178": {"backend": "colab-f", "port": 19010, "source": "auto",
                           "assigned_at": 0.0}}
        )
        self.write_relay_status(
            [{"name": "colab-f", "addr": "127.0.0.1:19010", "listen": False,
              "error": "address already in use", "failed_at": NOW}]
        )
        ctl = self.controller(FakeLeaseManager(), probe=lambda p: p != 19010)
        ctl.tick(NOW)

        entry = self.mapping()["accounts"]["cozzy1178"]
        self.assertNotEqual(entry["port"], 19010)
        self.assertEqual(entry["reassigned_from"], 19010)
        self.assertEqual(entry["reassigned_reason"], "occupied")
        self.assertEqual(entry["source"], "auto")
        # 生效配置同步改派（同一 tick 就按新端口决策）。
        self.assertEqual(ctl.account_configs["cozzy1178"].port, entry["port"])
        self.assertEqual(ctl.proxy_upstreams()["colab-f"][1], entry["port"])

        reconcile = self.state()["port_reconcile"]
        self.assertEqual(reconcile["relay_status"], "known")
        self.assertEqual([c["account"] for c in reconcile["reassigned"]], ["cozzy1178"])
        self.assertEqual(reconcile["reassigned"][0]["from_port"], 19010)
        self.assertIn("port_reassigned", self.alert_kinds())
        # relay 策略已按新端口下发（relay 热加载以持久化映射为准）。
        policy = json.loads((self.policy_dir / "colab-f.json").read_text())
        self.assertEqual(policy["listen"]["backend"], entry["port"])

    def test_tick_manual_mapping_conflict_only_warns(self):
        self.write_config(
            accounts={
                "primary": {"backend": "colab-a", "port": 19002, "budget": BUDGET},
                "cozzy1141": {"backend": "colab-b", "port": 19010, "budget": BUDGET},
            }
        )
        self.write_relay_status([])
        ctl = self.controller(
            FakeLeaseManager(), probe=lambda p: p != 19010, slugs=("primary", "cozzy1141")
        )
        ctl.tick(NOW)

        self.assertEqual(ctl.account_configs["cozzy1141"].port, 19010)
        self.assertEqual(self.state()["port_reconcile"]["reassigned"], [])
        self.assertIn("port_conflict_manual", self.alert_kinds())
        # 手动映射不落状态侧映射文件，也不写 relay 策略。
        self.assertFalse((self.policy_dir / "colab-b.json").exists())
        if self.account_map_path.exists():
            self.assertNotIn("cozzy1141", self.mapping()["accounts"])

    def test_tick_relay_status_unknown_does_not_reassign(self):
        self.write_mapping(
            {"cozzy1178": {"backend": "colab-f", "port": 19010, "source": "auto",
                           "assigned_at": 0.0}}
        )
        # 不写 relay-status → 无法确认归属 → 不改派。
        ctl = self.controller(FakeLeaseManager(), probe=lambda p: p != 19010)
        ctl.tick(NOW)

        entry = self.mapping()["accounts"]["cozzy1178"]
        self.assertEqual(entry["port"], 19010)
        self.assertEqual(self.state()["port_reconcile"]["relay_status"], "unknown")
        self.assertIn("port_conflict_unverified", self.alert_kinds())

    def test_tick_relay_owned_port_not_reassigned(self):
        self.write_mapping(
            {"cozzy1178": {"backend": "colab-f", "port": 19010, "source": "auto",
                           "assigned_at": 0.0}}
        )
        self.write_relay_status(
            [{"name": "colab-f", "addr": "127.0.0.1:19010", "listen": True}]
        )
        ctl = self.controller(FakeLeaseManager(), probe=lambda p: p != 19010)
        ctl.tick(NOW)
        self.assertEqual(self.mapping()["accounts"]["cozzy1178"]["port"], 19010)
        self.assertNotIn("port_reassigned", self.alert_kinds())

    def test_reserved_ports_skip_allocation_and_reconcile(self):
        self.write_config(reserved=[19006, 19007])
        self.write_mapping(
            {"cozzy1178": {"backend": "colab-f", "port": 19007, "source": "auto",
                           "assigned_at": 0.0}}
        )
        self.write_relay_status([])
        ctl = self.controller(
            FakeLeaseManager(), probe=lambda p: True, slugs=SLUGS + ("newbie",)
        )
        ctl.tick(NOW)

        # 自动映射落在预留端口 → 改派（原因 reserved），新端口不在预留集。
        entry = self.mapping()["accounts"]["cozzy1178"]
        self.assertEqual(entry["reassigned_reason"], "reserved")
        self.assertNotIn(entry["port"], (19006, 19007))
        # 新账号的自动分配也跳过预留端口。
        newbie_port = self.mapping()["accounts"]["newbie"]["port"]
        self.assertNotIn(newbie_port, (19006, 19007))
        self.assertEqual(self.state()["reserved_ports"], [19006, 19007])

    def test_reconcile_throttled_but_forced_on_mapping_change(self):
        ctl = self.controller(FakeLeaseManager(), probe=lambda p: True, slugs=("primary",))
        ctl.tick(NOW)
        self.assertEqual(self.state()["port_reconcile"]["at"], NOW)
        # 到间隔之前不重复对账（每次对账要把所有端口试绑一遍）。
        ctl.tick(NOW + 5)
        self.assertEqual(self.state()["port_reconcile"]["at"], NOW)
        ctl.tick(NOW + 10)
        self.assertEqual(self.state()["port_reconcile"]["at"], NOW)
        # 端口分配本身变了（别的进程/手工改了映射）→ 下一 tick 立即复核，
        # 不等固定间隔。
        self.write_mapping(
            {"cozzy1178": {"backend": "colab-f", "port": 19012, "source": "auto",
                           "assigned_at": 0.0}},
            mtime=NOW + 14,
        )
        ctl.tick(NOW + 15)
        self.assertEqual(self.state()["port_reconcile"]["at"], NOW + 15)

    def test_reserved_ports_change_forces_immediate_reconcile(self):
        # rotation.json 新加 reserved_ports，正好盖住一个自动映射端口。
        # 不能等 300s 固定间隔：绑定着被预留端口的 relay 应立刻改派。
        self.write_mapping(
            {"cozzy1178": {"backend": "colab-f", "port": 19010, "source": "auto",
                           "assigned_at": 0.0}}
        )
        self.write_relay_status([])
        ctl = self.controller(FakeLeaseManager(), probe=lambda p: True, slugs=SLUGS)
        ctl.tick(NOW)
        self.assertEqual(self.state()["port_reconcile"]["at"], NOW)
        self.assertEqual(self.mapping()["accounts"]["cozzy1178"]["port"], 19010)
        # 预留集变化 → 下一 tick 立即复核并改派，不等固定间隔。
        self.write_config(reserved=[19010])
        ctl.tick(NOW + 5)
        self.assertEqual(self.state()["port_reconcile"]["at"], NOW + 5)
        entry = self.mapping()["accounts"]["cozzy1178"]
        self.assertEqual(entry["reassigned_from"], 19010)
        self.assertEqual(entry["reassigned_reason"], "reserved")
        self.assertNotEqual(entry["port"], 19010)
        self.assertEqual(self.state()["reserved_ports"], [19010])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
