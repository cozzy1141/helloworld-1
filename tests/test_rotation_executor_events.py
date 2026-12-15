#!/usr/bin/env python3
"""ROOTFIX-L2FIX：relay 死亡事件接线（默认路径 / 时间戳 / 历史重放 / 唤醒探活）。

L5 实测（2026-12-01 UTC）：colab-e 23:02:18 被 relay 判死，租约 23:06:30 才
``lost_reason=probe_failed_4x``——死亡确认 252s。根因是**消费端没接线**：
relay 把事件写在 host 的 ``~/.local/state/bridge/executor-events.jsonl``，
而控制器默认读 ``~/.config/bridge/executor-events.jsonl``（容器里根本不存在），
``_consume_executor_events`` 永远读不到任何一行。

这里锁住四件事（全部离线，不碰网络/Colab）：

1. 默认路径 = bridge 的**状态**目录（``<state>/bridge/executor-events.jsonl``），
   ``executor_events_path`` / ``COLAB_EXECUTOR_EVENTS_PATH`` 仍可覆盖；
2. relay 实际写的行（``dead_at`` 是 ISO-8601 字符串）能被解析，且 1006 的
   reason ``abnormal: 1006 abnormal closure`` 不会被 planned 关键字
   ``normal`` 误过滤；收到事件后**一次**探活就 lost（不是 4 次）；
3. 启动时从文件尾续读、只对“事件之后创建的当前租约”生效——历史 dead 行
   重放不会误杀新租约；文件缺失/轮转/半行都不崩溃、不重复消费；
4. 事件消费完立刻唤醒监控线程探活（不改探活阈值/间隔语义）。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import logging_setup  # noqa: E402
import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402
import scheduler as sch  # noqa: E402

NOW = 3_000_000.0
HOUR = 3600.0

#: L5 现场事件行（relay 实际写出的形状）：dead_at 是 ISO-8601 字符串，
#: 另有 dead_at_unix；reason 是 1006 abnormal closure。
#: 2026-12-01T23:11:54Z == 1796166714（控制面文件里的 colab-c 那条）。
RELAY_DEAD_LINE = {
    "name": "colab-a",
    "dead_at": "2026-12-01T23:11:54Z",
    "dead_at_unix": 1796166714,
    "reason": "abnormal: 1006 abnormal closure (unexpected EOF)",
    "uptime_s": 275,
}


def relay_line(name: str, at: float, **extra) -> dict:
    """构造 relay 实际形状的事件行（ISO dead_at + dead_at_unix）。"""
    line = {
        "name": name,
        "dead_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(at)),
        "dead_at_unix": at,
        "reason": "abnormal: 1006 abnormal closure (unexpected EOF)",
        "uptime_s": 275,
    }
    line.update(extra)
    return line


def account_dicts(*slugs: str) -> list[dict]:
    return [
        {
            "slug": slug,
            "enabled": True,
            "cooldown_until": 0.0,
            "consecutive_failures": 0,
            "last_used": None,
        }
        for slug in slugs
    ]


def generous_budget() -> dict:
    return {"max_hours_24h": 8, "max_hours_7d": 40, "max_starts_24h": 10}


def lease_row(
    lid: str,
    account: str,
    name: str,
    *,
    status: str = rot.ACTIVE,
    role: str = rot.ROLE_ACTIVE,
    created: float = NOW - 10000,
    **kw,
) -> dict:
    row = {
        "id": lid,
        "account": account,
        "name": name,
        "status": status,
        "role": role,
        "created": created,
        "started": created,
        "expires_at": NOW + 20000,
        "draining": False,
        "draining_since": None,
        "finished": None,
        "unassigned": False,
        "probe_failures": 0,
        "degraded": False,
    }
    row.update(kw)
    return row


class FakeLeaseManager:
    """rotation 侧的租约替身：只记调用，不碰远端。"""

    def __init__(self, rows: list[dict] | None = None) -> None:
        self.rows = [dict(r) for r in (rows or [])]
        self.death_events: list[dict] = []
        self.probe_requests = 0
        self.rotation_managed = False

    def list(self) -> list[dict]:
        return [dict(r) for r in self.rows]

    def _find(self, lease_id: str) -> dict:
        for row in self.rows:
            if row["id"] == lease_id:
                return row
        raise KeyError(lease_id)

    def find_by_name(self, name: str):
        for row in self.rows:
            if row.get("name") == name and row.get("status") in rot.HOLDING_STATUSES:
                return dict(row)
        return None

    def note_abnormal_disconnect(self, backend: str, **kw):
        self.death_events.append({"backend": backend, **kw})
        return {"id": "x", "probe_failures": 3}

    def request_probe(self) -> None:
        self.probe_requests += 1


class EventsFixture(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "config" / "rotation.json"
        self.config_path.parent.mkdir(parents=True, exist_ok=True)
        self.state_path = self.dir / "state" / "rotation.json"
        self.control_path = self.dir / "state" / "colab-proxy.json"
        self.status_path = self.dir / "state" / "colab-proxy-status.json"
        self.account_map_path = self.dir / "state" / "account-backends.json"
        # 生产里 COLAB_LAB_STATE=~/.local/state/colab-lab，relay 的事件文件在
        # 同一父目录的 bridge/ 下：<state>/bridge/executor-events.jsonl。
        self.state_env = self.dir / "state" / "colab-lab"
        self.events_path = self.state_env.parent / "bridge" / "executor-events.jsonl"
        patcher = mock.patch.dict(
            os.environ,
            {
                "COLAB_LAB_STATE": str(self.state_env),
                "COLAB_EXECUTOR_EVENTS_PATH": "",
            },
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        self.write_config()

    def tearDown(self):
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    def write_config(self, **overrides) -> None:
        doc = {
            "enabled": True,
            "lead_s": 3600,
            "window_s": 21600,
            "accounts": {
                "primary": {"backend": "colab-a", "port": 19002, "budget": generous_budget()},
                "cozzy1141": {"backend": "colab-b", "port": 19003, "budget": generous_budget()},
            },
        }
        doc.update(overrides)
        self.config_path.write_text(json.dumps(doc))

    def controller(self, mgr, **kw):
        return rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.control_path,
            proxy_status_path=self.status_path,
            account_map_path=self.account_map_path,
            accounts_provider=lambda: account_dicts("primary", "cozzy1141"),
            now=lambda: NOW,
            **kw,
        )

    def write_events(self, *events: dict, path: Path | None = None) -> Path:
        target = path or self.events_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("\n".join(json.dumps(e) for e in events) + "\n")
        return target

    def append_event(self, event: dict, path: Path | None = None) -> Path:
        target = path or self.events_path
        with target.open("a") as fh:
            fh.write(json.dumps(event) + "\n")
        return target

    def state(self) -> dict:
        return json.loads(self.state_path.read_text())


# ── 1. 默认路径：接上 relay 真正写的文件 ────────────────────────────────────


class DefaultPathTest(EventsFixture):
    def test_default_is_bridge_state_dir(self):
        # relay 写在 ~/.local/state/bridge/，不是 ~/.config/bridge/。
        self.assertEqual(rc.default_executor_events_path(), self.events_path)

    def test_controller_uses_state_dir_default(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self.assertEqual(ctl.executor_events_path(), self.events_path)
        self.write_events({"name": "colab-a", "dead_at": NOW - 5, "reason": "abnormal: 1006"})
        ctl.tick(NOW)
        self.assertEqual(len(mgr.death_events), 1)

    def test_env_override_still_wins(self):
        custom = self.dir / "custom" / "events.jsonl"
        with mock.patch.dict(os.environ, {"COLAB_EXECUTOR_EVENTS_PATH": str(custom)}):
            self.assertEqual(rc.default_executor_events_path(), custom)
            mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
            ctl = self.controller(mgr)
            self.assertEqual(ctl.executor_events_path(), custom)

    def test_config_override_still_wins(self):
        custom = self.dir / "elsewhere" / "death.jsonl"
        self.write_config(executor_events_path=str(custom))
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self.assertEqual(ctl.executor_events_path(), custom)
        self.write_events({"name": "colab-a", "dead_at": NOW - 5, "reason": "abnormal: 1006"}, path=custom)
        ctl.tick(NOW)
        self.assertEqual(len(mgr.death_events), 1)

    def test_state_snapshot_reports_real_path(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self.write_events({"name": "colab-a", "dead_at": NOW - 5, "reason": "abnormal: 1006"})
        ctl.tick(NOW)
        self.assertEqual(self.state()["executor_events"]["path"], str(self.events_path))
        self.assertGreater(self.state()["executor_events"]["offset"], 0)


# ── 2. 时间戳与 reason 解析（relay 的实际行形状） ──────────────────────────


class EventParsingTest(unittest.TestCase):
    def test_iso8601_z_dead_at(self):
        self.assertEqual(rc._parse_event_time("2026-12-01T23:11:54Z"), 1796166714.0)

    def test_iso8601_offset_dead_at(self):
        self.assertEqual(rc._parse_event_time("2026-12-01T23:11:54+00:00"), 1796166714.0)

    def test_numeric_and_string_epoch(self):
        self.assertEqual(rc._parse_event_time(1796166714), 1796166714.0)
        self.assertEqual(rc._parse_event_time(1796166714.5), 1796166714.5)
        self.assertEqual(rc._parse_event_time("1796166714"), 1796166714.0)

    def test_garbage_is_none(self):
        for value in (None, True, "", "not-a-time", [], {}, float("nan")):
            self.assertIsNone(rc._parse_event_time(value), value)

    def test_event_time_prefers_dead_at_unix(self):
        self.assertEqual(rc._event_time(RELAY_DEAD_LINE), 1796166714.0)
        iso_only = {k: v for k, v in RELAY_DEAD_LINE.items() if k != "dead_at_unix"}
        self.assertEqual(rc._event_time(iso_only), 1796166714.0)

    def test_abnormal_1006_is_not_planned(self):
        # "abnormal" 里含子串 "normal"：按子串匹配会把所有 1006 当计划内事件丢掉。
        is_abnormal = rc.RotationController._death_event_is_abnormal
        self.assertTrue(is_abnormal("abnormal: 1006 abnormal closure (unexpected EOF)"))
        self.assertTrue(
            is_abnormal(
                "abnormal: read/write timeout (tunnel: pong timeout: no pong for 22s)"
            )
        )
        self.assertTrue(is_abnormal("tunnel reset"))
        self.assertTrue(is_abnormal(""))

    def test_planned_reasons_still_filtered(self):
        for reason in (
            "planned_stop_by_rotation",
            "graceful shutdown",
            "normal shutdown",
            "intentional unassign",
            "drain before stop",
            "StopLease",
            "rotation",
        ):
            self.assertFalse(
                rc.RotationController._death_event_is_abnormal(reason), reason
            )


class RelayDeadLineTest(EventsFixture):
    def test_relay_dead_line_short_circuits_probe(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self.write_events(relay_line("colab-a", NOW - 5))
        ctl.tick(NOW)
        self.assertEqual(len(mgr.death_events), 1, "relay 的 1006 行必须被消费")
        event = mgr.death_events[0]
        self.assertEqual(event["backend"], "colab-a")
        self.assertAlmostEqual(event["dead_at"], NOW - 5, delta=1.0, msg="ISO dead_at 必须解析成 epoch")
        self.assertEqual(event["uptime_s"], 275)
        self.assertIn("1006", event["reason"])

    def test_iso_only_dead_at_is_parsed(self):
        iso_only = {k: v for k, v in RELAY_DEAD_LINE.items() if k != "dead_at_unix"}
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        iso_only["dead_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW - 5))
        self.write_events(iso_only)
        ctl.tick(NOW)
        self.assertEqual(len(mgr.death_events), 1)
        self.assertAlmostEqual(mgr.death_events[0]["dead_at"], NOW - 5, delta=1.0)

    def test_event_wakes_probe_worker(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self.write_events(relay_line("colab-a", NOW - 5))
        ctl.tick(NOW)
        self.assertEqual(mgr.probe_requests, 1, "事件消费后必须立刻唤醒探活")
        # 没有事件的一轮不打扰监控线程。
        ctl.tick(NOW + 1)
        self.assertEqual(mgr.probe_requests, 1)


class EventWatchLoopTest(EventsFixture):
    """事件消费不能等 30s 的 plan tick：两次 tick 之间有独立的事件轮询。"""

    def test_loop_consumes_events_between_ticks(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        # tick_interval_s=60 且 now 是假时钟（固定 NOW）：正式 plan 一轮都跑不到，
        # 只有事件 watcher 能把事件消费掉。
        ctl = self.controller(mgr, tick_interval_s=60.0)
        ctl.start()
        self.addCleanup(ctl.stop)
        time.sleep(0.1)
        self.write_events(relay_line("colab-a", NOW - 1))
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline and not mgr.death_events:
            time.sleep(0.05)
        self.assertEqual(len(mgr.death_events), 1, "事件必须在 tick 之间被消费")
        self.assertEqual(mgr.probe_requests, 1, "消费后立刻唤醒探活")


# ── 3. 不重放历史、不误杀新租约、不崩溃 ────────────────────────────────────


class NoReplayTest(EventsFixture):
    def test_history_present_at_startup_is_tailed_not_replayed(self):
        # 控制器启动时文件里已经有“很新”的 dead 行（例如进程刚重启）。
        self.write_events({"name": "colab-a", "dead_at": NOW - 5, "reason": "abnormal: 1006"})
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        ctl.tick(NOW)
        self.assertEqual(mgr.death_events, [], "启动时不重放历史 dead 事件")
        self.assertEqual(self.state()["executor_events"]["offset"], self.events_path.stat().st_size)
        # 启动之后追加的行照常消费。
        self.append_event({"name": "colab-a", "dead_at": NOW + 1, "reason": "abnormal: 1006"})
        ctl.tick(NOW + 2)
        self.assertEqual(len(mgr.death_events), 1)

    def test_event_older_than_current_lease_is_ignored(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a", created=NOW - 30)])
        ctl = self.controller(mgr)
        # 上一代租约的死亡事件（dead_at 早于当前租约创建时间）：不能误杀新租约。
        self.write_events({"name": "colab-a", "dead_at": NOW - 120, "reason": "abnormal: 1006"})
        ctl.tick(NOW)
        self.assertEqual(mgr.death_events, [])

    def test_event_after_lease_creation_applies(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a", created=NOW - 300)])
        ctl = self.controller(mgr)
        self.write_events({"name": "colab-a", "dead_at": NOW - 10, "reason": "abnormal: 1006"})
        ctl.tick(NOW)
        self.assertEqual(len(mgr.death_events), 1)

    def test_missing_file_falls_back_without_crash(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self.assertFalse(self.events_path.exists())
        for offset in (0, 1, 2):
            ctl.tick(NOW + offset)  # 不抛异常，回落到探活确认
        self.assertEqual(mgr.death_events, [])
        self.assertEqual(self.state()["executor_events"]["offset"], 0)
        # 文件后来才出现：老的（超过窗口）不消费，新的消费。
        self.write_events(
            {"name": "colab-a", "dead_at": NOW - 6 * HOUR, "reason": "abnormal: 1006"},
            {"name": "colab-a", "dead_at": NOW + 5, "reason": "abnormal: 1006"},
        )
        ctl.tick(NOW + 10)
        self.assertEqual(len(mgr.death_events), 1)
        self.assertEqual(mgr.death_events[0]["dead_at"], NOW + 5)

    def test_partial_line_waits_for_newline(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self.write_events({"name": "colab-a", "dead_at": NOW - 5, "reason": "abnormal: 1006"})
        with self.events_path.open("a") as fh:
            fh.write(json.dumps({"name": "colab-b", "dead_at": NOW - 4, "reason": "abnormal: 1006"}))
        ctl.tick(NOW)
        self.assertEqual([e["backend"] for e in mgr.death_events], ["colab-a"])
        with self.events_path.open("a") as fh:
            fh.write("\n")
        ctl.tick(NOW + 1)
        self.assertEqual([e["backend"] for e in mgr.death_events], ["colab-a", "colab-b"])

    def test_rotated_file_is_consumed_once(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self.write_events({"name": "colab-a", "dead_at": NOW - 5, "reason": "abnormal: 1006"})
        ctl.tick(NOW)
        self.assertEqual(len(mgr.death_events), 1)
        # relay 轮转：新 inode + 更短的文件（只剩一条新事件）。
        rotated = self.events_path.with_name("executor-events.jsonl.new")
        self.write_events(
            {"name": "colab-b", "dead_at": NOW + 1, "reason": "abnormal: 1006"}, path=rotated
        )
        os.replace(rotated, self.events_path)
        ctl.tick(NOW + 2)
        ctl.tick(NOW + 3)
        self.assertEqual([e["backend"] for e in mgr.death_events], ["colab-a", "colab-b"])

    def test_truncated_file_resets_offset(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self.write_events({"name": "colab-a", "dead_at": NOW - 5, "reason": "abnormal: 1006"})
        ctl.tick(NOW)
        self.assertEqual(len(mgr.death_events), 1)
        # copytruncate：同 inode、内容被清空（offset > 新 size）。
        self.events_path.write_text("")
        ctl.tick(NOW + 1)
        self.assertEqual(len(mgr.death_events), 1, "清空后不能重放旧行")
        self.append_event({"name": "colab-b", "dead_at": NOW + 2, "reason": "abnormal: 1006"})
        ctl.tick(NOW + 3)
        self.assertEqual([e["backend"] for e in mgr.death_events], ["colab-a", "colab-b"])


# ── 4. 端到端：一次探活即 lost（不是 4 × 60s） ─────────────────────────────

TOKEN = "ya29.test-token-do-not-leak"
RELAY_TOKEN = "relay-shared-secret-do-not-leak"
PROXY_TOKEN = "proxy-token-do-not-leak"
OK_STDOUT = (
    "__BRIDGE_PID__ 4242\n"
    "__BRIDGE_BOOTSTRAP__ ok\n"
)
PROBE_DEAD = 'probe\n__BRIDGE_PROBE__ {"alive": false, "output": ""}\n'


class _Runtime:
    """最小的 Colab runtime 替身：探活恒失败、runtime 已被回收（endpoint 变）。"""

    def __init__(self) -> None:
        self.probe_calls = 0
        self.allocate_calls = 0
        self.endpoint = "m-s-dead"

    def allocate(self, token, accelerator, notebook_hash=None):
        self.allocate_calls += 1
        return {
            "endpoint": self.endpoint,
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
        }

    def start_keepalive(self, token, endpoint):
        return threading.Event()

    def create_session(self, proxy_url, proxy_token):
        return "kernel-1"

    def execute_code(
        self, proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint
    ):
        if "__BRIDGE_PROBE__" in code:
            self.probe_calls += 1
            return PROBE_DEAD, "", 0
        return OK_STDOUT, "", 0

    def unassign(self, token, endpoint):
        return None


class DeathEventToOneProbeLostTest(EventsFixture):
    def setUp(self):
        super().setUp()
        self.rt = _Runtime()
        self.store = sch.StateStore(self.dir / "leases.json")
        self.clock = {"now": NOW - 300.0}
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=el.LeaseConfig(
                bridge_url="https://colab.example/dl/bridge/deadbeef",
                bridge_sha256="deadbeef",
                ttl_s=3600,
                monitor_interval_s=30.0,
                sync_workspace=False,
                # create() 预检源头凭据：临时根 + 假凭据，不碰真实文件。
                workspace_src_root=str(self.dir),
            ),
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
            now=lambda: self.clock["now"],
        )
        self.addCleanup(self.mgr.shutdown)
        cred_dir = self.dir / "newapi" / ".secrets"
        cred_dir.mkdir(parents=True, exist_ok=True)
        (cred_dir / "git-credentials").write_text(
            "https://sentinel-user:sentinel-pass@github.com\n"
        )

    def _active_lease(self, name: str = "colab-a") -> dict:
        rec = self.mgr.create("primary", name=name, async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        self.clock["now"] = NOW
        # runtime 已被回收：recover 时 allocate 会拿到另一个 endpoint。
        self.rt.endpoint = "m-s-recycled"
        return self.mgr.get(rec["id"])

    def test_one_probe_after_death_event_marks_lost(self):
        rec = self._active_lease()
        mgr = self.mgr
        ctl = self.controller(mgr)
        self.write_events(relay_line("colab-a", NOW - 5))
        ctl.tick(NOW)
        after_event = mgr.get(rec["id"])
        self.assertEqual(after_event["probe_failures"], el.PROBE_FAIL_LIMIT - 1)
        self.assertEqual(after_event["last_probe_at"], 0.0)
        self.assertEqual(after_event["status"], el.LEASE_ACTIVE, "事件本身不直接判死")
        # 一次探活就 lost：不是 4 × 60s。
        mgr._probe_active(mgr.get(rec["id"]), NOW)
        final = mgr.get(rec["id"])
        self.assertEqual(final["status"], el.LEASE_LOST)
        self.assertEqual(self.rt.probe_calls, 1, "死亡事件之后只探一次就该判死")
        # 2026-12-15 inc 同口径：lost 必须落 reclaim 字段并显式请求接班。
        self.assertGreater(float(final.get("reclaimed_at") or 0), 0)
        self.assertEqual(final.get("reclaim_reason"), final.get("lost_reason"))
        self.assertTrue(final.get("successor_needed"))
        self.assertGreater(float(final.get("successor_since") or 0), 0)
        self.assertIsNone(mgr.find_by_name("colab-a"), "lost 后必须释放该 backend 的槽位")

    def test_pong_timeout_death_event_retires_with_successor(self):
        rec = self._active_lease()
        mgr = self.mgr
        ctl = self.controller(mgr)
        self.write_events(
            relay_line(
                "colab-a",
                NOW - 5,
                reason="abnormal: read/write timeout (tunnel: pong timeout: no pong for 22s)",
            )
        )
        ctl.tick(NOW)
        after_event = mgr.get(rec["id"])
        self.assertEqual(after_event["status"], el.LEASE_ACTIVE, "事件本身不直接判死")
        self.assertEqual(after_event["probe_failures"], el.PROBE_FAIL_LIMIT - 1)
        self.assertIn("pong timeout", after_event.get("death_event_reason") or "")
        allocate_calls_before_probe = self.rt.allocate_calls
        mgr._probe_active(mgr.get(rec["id"]), NOW)
        final = mgr.get(rec["id"])
        self.assertEqual(final["status"], el.LEASE_LOST)
        self.assertEqual(final.get("lost_reason"), "probe_failed_4x")
        self.assertGreater(float(final.get("reclaimed_at") or 0), 0)
        self.assertEqual(final.get("reclaim_reason"), "probe_failed_4x")
        self.assertTrue(final.get("successor_needed"))
        self.assertGreater(float(final.get("successor_since") or 0), 0)
        self.assertIsNone(mgr.find_by_name("colab-a"), "pong timeout 退休后必须释放槽位")
        self.assertEqual(
            self.rt.allocate_calls, allocate_calls_before_probe, "退休只查活，不新建 runtime"
        )

    def test_monitor_wake_shortens_death_confirmation(self):
        rec = self._active_lease()
        mgr = self.mgr
        mgr.start()
        # 让 monitor 线程先进入长等待（monitor_interval_s=30）。
        time.sleep(0.05)
        ctl = self.controller(mgr)
        self.write_events(relay_line("colab-a", NOW - 5))
        started = time.monotonic()
        ctl.tick(NOW)
        deadline = started + 15.0
        while time.monotonic() < deadline:
            if mgr.get(rec["id"])["status"] == el.LEASE_LOST:
                break
            time.sleep(0.05)
        self.assertEqual(mgr.get(rec["id"])["status"], el.LEASE_LOST)
        self.assertLess(time.monotonic() - started, 15.0, "死亡确认必须在秒级完成")


class ProbeWaitTest(unittest.TestCase):
    def test_request_probe_wakes_monitor_wait(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        mgr = el.LeaseManager(
            sch.StateStore(Path(tmp.name) / "leases.json"),
            token_for=lambda slug: TOKEN,
            config=el.LeaseConfig(monitor_interval_s=30.0, sync_workspace=False),
        )
        self.addCleanup(mgr.shutdown)
        mgr._probe_wake.clear()
        timer = threading.Timer(0.2, mgr.request_probe)
        timer.start()
        self.addCleanup(timer.cancel)
        started = time.monotonic()
        stopped = mgr._wait_monitor_tick(30.0)
        self.assertFalse(stopped)
        self.assertLess(time.monotonic() - started, 5.0)
        self.assertFalse(mgr._probe_wake.is_set(), "唤醒后必须清掉，下一轮重新等")


if __name__ == "__main__":
    unittest.main()
