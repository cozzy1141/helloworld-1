#!/usr/bin/env python3
"""MS tunnel self-heal (serve supervisor) + successor prewarm 确定性单测。

全部离线：假时钟（sleep 只推进假时钟）、假进程、假平台 API、注入式挂载
探针；不触网、不读真实 token、不打印任何秘密明文。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[1]
if str(REPO / "harness") not in sys.path:
    sys.path.insert(0, str(REPO / "harness"))

import modelscope_lease as ml  # noqa: E402

CONFIG = REPO / "harness" / "modelscope-accounts.json"
TOKEN_SENTINEL = "ms-TOKEN-SENTINEL-do-not-leak"
NONCE_SENTINEL = "NONCE-PLAINTEXT-SENTINEL"


def _render_app_ns(base: Path) -> dict:
    """用 SpaceBuilder 生成 app.py 并 exec 到命名空间（__name__ 非 __main__）。"""
    table = ml.load_sites(CONFIG)
    acct = table.account("stickland")
    site = table.site(acct.site)
    cfg = ml.MsLeaseConfig(state_dir=str(base / "state"))
    builder = ml.SpaceBuilder(root=base / "spaces")
    spec = builder.build(
        acct, site, ml.SpaceRef(acct.account_owner, ml.space_name(acct.slug, 0)), cfg
    )
    text = (spec.workdir / "app.py").read_text()
    ns: dict = {"__name__": "rendered_app_under_test", "__file__": str(spec.workdir / "app.py")}
    exec(compile(text, str(spec.workdir / "app.py"), "exec"), ns)
    return ns


class FakeClock:
    def __init__(self, now: float = 1000.0):
        self.now = float(now)

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += float(seconds)


class FakeProc:
    def __init__(self, pid: int, clock: FakeClock, die_at: float | None = None, exit_code: int = 1):
        self.pid = pid
        self.clock = clock
        self.die_at = die_at
        self.exit_code = exit_code
        self.terminated = False
        self.killed = False
        self._dead = False

    def poll(self):
        if self._dead:
            return self.exit_code
        if self.die_at is not None and self.clock.now >= self.die_at:
            self._dead = True
            return self.exit_code
        return None

    def terminate(self) -> None:
        self.terminated = True
        self._dead = True

    def kill(self) -> None:
        self.killed = True
        self._dead = True


class ServeSupervisorTest(unittest.TestCase):
    def setUp(self) -> None:
        vendor_off = mock.patch.dict(os.environ, {"MS_BOOTSTRAP_VENDOR": "0"})
        vendor_off.start()
        self.addCleanup(vendor_off.stop)
        self._tmp = tempfile.TemporaryDirectory(prefix="ms-selfheal-serve-")
        self.addCleanup(self._tmp.cleanup)
        self.ns = _render_app_ns(Path(self._tmp.name))

    def _supervisor(self, clock, spawn_fn, progress_fn, **kw):
        sleeps: list[float] = []

        def sleep_fn(seconds: float) -> None:
            sleeps.append(float(seconds))
            clock.advance(seconds)

        sup = self.ns["BridgeSupervisor"](
            {}, spawn_fn=spawn_fn, clock=clock, sleep_fn=sleep_fn,
            progress_fn=progress_fn, **kw,
        )
        return sup, sleeps

    def test_frame_stall_boundary_and_delay_cap_pure(self) -> None:
        frame_stalled = self.ns["frame_stalled"]
        self.assertFalse(frame_stalled(100.0, 144.0, 45))
        self.assertTrue(frame_stalled(100.0, 145.0, 45))  # 恰满 45s 判停滞
        self.assertFalse(frame_stalled(None, 9999.0, 45))
        self.assertFalse(frame_stalled(100.0, 9999.0, 0))
        delays = [self.ns["reconnect_delay"](n) for n in range(0, 8)]
        self.assertEqual(delays, [0, 5, 10, 20, 40, 60, 60, 60])
        # 模块级镜像必须与模板内同逻辑一致。
        mirror = [ml.reconnect_delay(n, base_s=5, cap_s=60) for n in range(0, 8)]
        self.assertEqual(mirror, delays)

    def test_stall_triggers_kill_and_respawn_at_45s(self) -> None:
        clock = FakeClock(1000.0)
        proc1 = FakeProc(111, clock)
        spawned: list[tuple[int, float]] = []

        def spawn_fn(cfg):
            proc = FakeProc(222, clock)
            spawned.append((proc.pid, clock.now))
            return proc

        def progress_fn(pid: int):
            if pid == 111:
                return clock.now <= 1010.0  # 1010 后连接进度静默
            return True

        sup, _sleeps = self._supervisor(clock, spawn_fn, progress_fn)
        sup.run(proc1, max_polls=25)
        # 最后进度 1010，满 45s 静默在 1055 判停滞，退避 5s 后 1060 重 spawn。
        self.assertTrue(proc1.terminated)
        self.assertEqual(spawned, [(222, 1060.0)])
        self.assertEqual(sup.total_reconnects, 1)
        self.assertEqual(self.ns["STATE"]["phase"], "serving")
        self.assertEqual(self.ns["STATE"]["bridge_pid"], 222)

    def test_repeated_death_backoff_cap_then_exhausted(self) -> None:
        clock = FakeClock(1000.0)
        spawned_pids: list[int] = []

        def spawn_fn(cfg):
            pid = 300 + len(spawned_pids)
            spawned_pids.append(pid)
            return FakeProc(pid, clock, die_at=0.0)  # 一 poll 即死

        sup, sleeps = self._supervisor(clock, spawn_fn, lambda pid: True)
        sup.run(FakeProc(299, clock, die_at=0.0))  # 自行耗尽返回，不挂死
        self.assertEqual(sleeps, [5.0, 10.0, 20.0, 40.0, 60.0])
        self.assertEqual(len(spawned_pids), 5)  # 至多 5 次重连尝试（上限）
        self.assertEqual(sup.attempts, 6)
        state = self.ns["STATE"]
        self.assertEqual(state["phase"], "bridge_dead")
        self.assertEqual(state["claim"], "tunnel_reconnect_exhausted")

    def test_spawn_failure_counts_toward_cap(self) -> None:
        clock = FakeClock(1000.0)

        def spawn_fn(cfg):
            raise RuntimeError("boom")

        sup, sleeps = self._supervisor(clock, spawn_fn, lambda pid: True)
        self.assertFalse(sup._reconnect_or_stop())
        self.assertEqual(sleeps, [5.0, 10.0, 20.0, 40.0, 60.0])
        self.assertEqual(sup.attempts, 6)

    def test_unknown_progress_never_kills(self) -> None:
        clock = FakeClock(1000.0)
        proc1 = FakeProc(111, clock)
        spawned: list[int] = []

        def spawn_fn(cfg):
            spawned.append(1)
            return FakeProc(222, clock)

        sup, _ = self._supervisor(clock, spawn_fn, lambda pid: None)
        sup.run(proc1, max_polls=30)  # 假时钟推进 150s > 45s 静默阈值
        self.assertFalse(proc1.terminated)
        self.assertEqual(spawned, [])
        self.assertEqual(sup.attempts, 0)

    def test_stable_survival_resets_attempt_budget(self) -> None:
        clock = FakeClock(1000.0)
        spawns: list[int] = []

        def spawn_fn(cfg):
            spawns.append(len(spawns) + 1)
            if len(spawns) == 1:
                # 1007 spawn，1080 死；stable=60 时 1067 已清零尝试计数。
                return FakeProc(222, clock, die_at=clock.now + 73)
            return FakeProc(333, clock)

        sup, sleeps = self._supervisor(
            clock, spawn_fn, lambda pid: True,
            stable_s=60, base_s=7, cap_s=60, poll_s=1,
        )
        sup.run(FakeProc(111, clock, die_at=0.0), max_polls=80)
        self.assertEqual(sleeps.count(7.0), 2)  # 第二轮 episode 退避重新从 base 起
        self.assertNotIn(14.0, sleeps)
        self.assertEqual(sup.attempts, 1)


class FakeClaimer:
    def __init__(self, prefix: str = ""):
        self.prefix = prefix or NONCE_SENTINEL
        self.issued: list[str] = []

    def issue(self, backend: str = "modelscope", ttl: int = 600) -> str:
        nonce = f"{self.prefix}-{len(self.issued) + 1}"
        self.issued.append(nonce)
        return nonce


class FakeStudioApi:
    def __init__(self, status: str = "running", host: str = ""):
        self.status_value = status
        self.host = host
        self.calls: list[tuple[str, str]] = []
        self.secret_values: dict[str, dict[str, str]] = {}
        self.created: set[str] = set()
        self.failures: dict[str, Exception] = {}
        # 按空间状态：真实平台 status 按空间独立；停死代不能污染预热代。
        self.stopped_spaces: set[str] = set()
        self.space_status: dict[str, str] = {}

    def _record(self, op: str, space) -> None:
        self.calls.append((op, space.name))
        if op in self.failures:
            raise self.failures[op]

    def ops(self) -> list[str]:
        return [op for op, _ in self.calls]

    def count(self, op: str) -> int:
        return self.ops().count(op)

    def create(self, space, cfg) -> bool:
        self._record("create", space)
        fresh = space.name not in self.created
        self.created.add(space.name)
        return fresh

    def deploy(self, space) -> None:
        self._record("deploy", space)
        self.status_value = "deploying"
        self.space_status[space.name] = "deploying"
        self.stopped_spaces.discard(space.name)

    def stop(self, space) -> None:
        self._record("stop", space)
        self.status_value = "stopped"
        self.space_status[space.name] = "stopped"
        self.stopped_spaces.add(space.name)

    def status(self, space):
        self._record("status", space)
        if space.name in self.stopped_spaces:
            current = "stopped"
        elif self.status_value == "deploying":
            current = self.space_status.get(space.name, "deploying")
        elif self.status_value == "stopped":
            # 另一空间被 stop 污染的全局旧值，本空间未停即按 running。
            current = "running"
        else:
            current = self.status_value
        return ml.StudioInfo(status=current, host=self.host, app_port=7860, raw={})

    def put_secret(self, space, key: str, value: str) -> None:
        self._record("put_secret", space)
        self.secret_values.setdefault(space.name, {})[key] = value

    def put_variable(self, space, key: str, value: str) -> None:
        self._record("put_variable", space)

    def secrets(self, space) -> list[str]:
        self._record("secrets", space)
        return sorted(self.secret_values.get(space.name, {}))

    def log_tail(self, space, kind: str = "run", lines: int = 200) -> str:
        self._record("log_tail", space)
        return ""


class FakePusher:
    def __init__(self):
        self.pushes: list[tuple[str, bool]] = []

    def push(self, spec, token: str) -> None:
        self.pushes.append((spec.git_url, bool(token)))


class PrewarmControllerTest(unittest.TestCase):
    def setUp(self) -> None:
        vendor_off = mock.patch.dict(os.environ, {"MS_BOOTSTRAP_VENDOR": "0"})
        vendor_off.start()
        self.addCleanup(vendor_off.stop)
        self._tmp = tempfile.TemporaryDirectory(prefix="ms-selfheal-pw-")
        self.addCleanup(self._tmp.cleanup)
        self.base = Path(self._tmp.name)
        self.state_dir = self.base / "state"
        self.lease_file = self.base / "modelscope-lease.json"
        self.sites_path = self.base / "sites.json"
        doc = json.loads(CONFIG.read_text())
        self.token_file = self.base / "token-staging"
        self.token_file.write_text(TOKEN_SENTINEL)
        self.sites_path.write_text(json.dumps(doc))
        self.table = ml.load_sites(self.sites_path)
        self.cfg = ml.MsLeaseConfig(
            sites_file=str(self.sites_path),
            state_dir=str(self.state_dir),
            state_file=str(self.lease_file),
            nonce_channel="secrets",
        )
        self.api = FakeStudioApi()
        self.store = ml.LeaseStore(self.state_dir / ml.STATE_FILENAME)
        self.budget = ml.DeployBudget(self.state_dir / ml.BUDGET_FILENAME, 20)
        self.clock = [1_700_000_000.0]
        self.g1_mount = [True]

        def mount_probe(rec: dict) -> bool:
            # 预热代（slot1 backend）隧道独立健康；其余代听 g1_mount 开关。
            if rec.get("backend") == "modelscope-cn-stickland-2":
                return True
            return self.g1_mount[0]

        self.ctrl = ml.ModelscopeLeaseController(
            self.cfg, self.table,
            api_factory=lambda account, site: self.api,
            store=self.store, budget=self.budget, claimer=FakeClaimer(),
            channel=ml.StudioNonceChannel("secrets"),
            builder=ml.SpaceBuilder(root=self.base / "spaces"),
            pusher=FakePusher(), token_loader=lambda path: TOKEN_SENTINEL,
            mount_probe=mount_probe, now=lambda: self.clock[0],
        )

    @property
    def stickland(self) -> ml.MsAccount:
        return self.table.account("stickland")

    def advance(self, seconds: float) -> None:
        self.clock[0] += float(seconds)

    def activate_first(self) -> dict:
        rec = self.ctrl.start_lease("stickland", now=self.clock[0], slot=0)
        self.assertIsNotNone(rec)
        self.api.status_value = "running"
        self.ctrl.reconcile()
        cur = self.store.get(rec["id"])
        self.assertEqual(cur["status"], ml.LEASE_ACTIVE)
        return cur

    def by_slot(self, slot: int) -> dict:
        for rec in self.store.all():
            if rec.get("slot") == slot and rec.get("status") in ml.LIVE_STATUSES:
                return rec
        self.fail(f"no live lease in slot {slot}: {self.store.all()}")
        raise AssertionError

    def drive_prewarm_ready(self) -> tuple[dict, dict]:
        g1 = self.activate_first()
        self.advance(ml.DEFAULT_TUNNEL_PERIOD_S - ml.DEFAULT_PREWARM_LEAD_S)
        self.ctrl.reconcile()
        pre = self.by_slot(1)
        self.assertEqual(pre["prewarm_for"], g1["id"])
        self.api.status_value = "running"
        self.advance(10)
        self.ctrl.reconcile()
        pre = self.store.get(pre["id"])
        self.assertEqual(pre["status"], ml.LEASE_ACTIVE)
        self.assertGreater(pre["prewarm_ready_at"], 0)
        return self.store.get(g1["id"]), pre

    # —— 纯函数边界 ——
    def test_prewarm_due_boundary(self) -> None:
        rec = {"ready_at": 10_000, "started": 10_000, "deployed_at": 9_900}
        self.assertFalse(ml.prewarm_due(rec, 11_342, period_s=1823, lead_s=480))
        self.assertTrue(ml.prewarm_due(rec, 11_343, period_s=1823, lead_s=480))
        self.assertFalse(ml.prewarm_due(rec, 99_999, period_s=0, lead_s=480))
        self.assertFalse(
            ml.prewarm_due({"ready_at": 0, "started": 0, "deployed_at": 0},
                           99_999, period_s=1823, lead_s=480)
        )
        deployed_only = {"ready_at": 0, "started": 0, "deployed_at": 20_000}
        self.assertFalse(ml.prewarm_due(deployed_only, 21_342, period_s=1823, lead_s=480))
        self.assertTrue(ml.prewarm_due(deployed_only, 21_343, period_s=1823, lead_s=480))
        # lead >= period 时触发年龄为 0，锚点时刻即到期。
        self.assertTrue(ml.prewarm_due(rec, 10_000, period_s=100, lead_s=480))

    # —— 触发集成 ——
    def test_trigger_at_lower_bound_minus_lead_on_other_slot(self) -> None:
        g1 = self.activate_first()
        trigger_age = ml.DEFAULT_TUNNEL_PERIOD_S - ml.DEFAULT_PREWARM_LEAD_S
        self.advance(trigger_age - 1)
        self.ctrl.reconcile()
        self.assertEqual(len(self.store.all()), 1)  # 1342s 尚未触发
        self.advance(1)
        self.ctrl.reconcile()
        self.assertEqual(len(self.store.all()), 2)  # 1343s 恰触发
        pre = self.by_slot(1)
        self.assertEqual(pre["prewarm_for"], g1["id"])
        self.assertEqual(pre["backend"], "modelscope-cn-stickland-2")
        self.assertEqual(self.budget.used("stickland", self.clock[0]), 2)
        # slot1 的 app.py 必须 REGISTER slot1 名，不得顶替现役 slot0 注册。
        app1 = (self.base / "spaces" / ml.space_name("stickland", 1) / "app.py").read_text()
        self.assertIn('BACKEND = "modelscope-cn-stickland-2"', app1)
        app0 = (self.base / "spaces" / ml.space_name("stickland", 0) / "app.py").read_text()
        self.assertIn('BACKEND = "modelscope-cn-stickland"', app0)
        # 预热代就绪后现役每代只尝试一次，不重复烧预算。
        self.api.status_value = "running"
        self.advance(10)
        self.ctrl.reconcile()
        pre = self.store.get(pre["id"])
        self.assertEqual(pre["status"], ml.LEASE_ACTIVE)
        self.assertGreater(pre["prewarm_ready_at"], 0)
        self.advance(10)
        self.ctrl.reconcile()
        self.assertEqual(len(self.store.all()), 2)
        self.assertEqual(self.budget.used("stickland", self.clock[0]), 2)

    def test_adoption_zero_gap_without_extra_deploy(self) -> None:
        g1, pre = self.drive_prewarm_ready()
        self.g1_mount[0] = False
        self.advance(1)
        self.ctrl.reconcile()  # 挂载掉线 episode 起点
        self.advance(300)
        before = self.budget.used("stickland", self.clock[0])
        self.ctrl.reconcile()  # 301s 退休 + 同 tick 收养预热代
        dead = self.store.get(g1["id"])
        self.assertEqual(dead["successor_id"], pre["id"])
        self.assertEqual(dead["successor_latency_s"], 0)
        self.assertFalse(dead["successor_needed"])
        self.assertEqual(self.budget.used("stickland", self.clock[0]), before)
        adopted = self.store.get(pre["id"])
        self.assertEqual(adopted["status"], ml.LEASE_ACTIVE)
        self.assertEqual(adopted["mount_recoveries"], dead["mount_recoveries"])
        self.assertEqual(self.api.count("stop"), 1)  # 只停死代，不误停预热代

    def test_adoption_gap_not_zero_when_target_not_ready(self) -> None:
        g1 = self.activate_first()
        self.advance(ml.DEFAULT_TUNNEL_PERIOD_S - ml.DEFAULT_PREWARM_LEAD_S)
        self.ctrl.reconcile()
        pre = self.by_slot(1)
        self.assertEqual(pre["status"], ml.LEASE_STARTING)
        pending = self.store.get(g1["id"])
        pending["successor_needed"] = True
        pending["successor_since"] = int(self.clock[0]) - 100
        pending["lost_reason"] = ml.MOUNT_UNMOUNTED_CAUSE
        self.store.upsert(pending)
        self.assertTrue(self.ctrl._adopt_prewarmed_successor(pending, self.clock[0]))
        adopted = self.store.get(g1["id"])
        self.assertEqual(adopted["successor_id"], pre["id"])
        self.assertEqual(adopted["successor_latency_s"], 100)

    def test_budget_reserve_boundary(self) -> None:
        acct = self.stickland
        g1 = self.activate_first()  # 已消耗 1 次（默认上限 20 口径计数）
        acct.max_deploys_per_day = 2  # remaining == 1 == reserve → 不预热
        self.advance(ml.DEFAULT_TUNNEL_PERIOD_S - ml.DEFAULT_PREWARM_LEAD_S)
        self.ctrl.reconcile()
        self.assertEqual(len(self.store.all()), 1)
        acct.max_deploys_per_day = 3  # remaining == 2 > reserve → 预热且留 1
        self.advance(1)
        self.ctrl.reconcile()
        self.assertEqual(len(self.store.all()), 2)
        self.assertEqual(self.by_slot(1)["prewarm_for"], g1["id"])
        self.assertEqual(self.budget.used("stickland", self.clock[0]), 2)

    def test_concurrency_cap_blocks_prewarm(self) -> None:
        acct = self.stickland
        self.activate_first()
        acct.max_concurrent = 1
        self.advance(ml.DEFAULT_TUNNEL_PERIOD_S - ml.DEFAULT_PREWARM_LEAD_S)
        self.ctrl.reconcile()
        self.assertEqual(len(self.store.all()), 1)  # 无异槽可用，不突破并发上限
        acct.max_concurrent = 2
        self.advance(1)
        self.ctrl.reconcile()
        self.assertEqual(len(self.store.all()), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
