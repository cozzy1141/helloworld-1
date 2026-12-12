#!/usr/bin/env python3
"""控制器 ENOSPC 韧性硬化：确定性注入测试（2026-12-07 11:05 磁盘满窗口）。

全部注入假时钟/假 sleep：断言退避序列本身，不真实睡眠、不重试、不 skip、
不放宽断言。注入点为 ``disk_guard.atomic_write_bytes`` 与日志 ``_append_line``，
模拟 ENOSPC 写失败；验证不崩、旧状态文件不被截断、恢复后 tick 继续。
"""

from __future__ import annotations

import errno
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import claim  # noqa: E402
import disk_guard as dg  # noqa: E402
import kaggle_lease as kl  # noqa: E402
import provider_status as pstatus  # noqa: E402
import survival_log  # noqa: E402

T0 = 1_800_000_000.0
BACKOFF = [0.5, 1.0, 2.0, 4.0]


class FakeClock:
    """确定性时钟：sleep 只记账并推进假单调钟，绝不真实等待。"""

    def __init__(self, t: float = T0) -> None:
        self.t = t
        self.mono = 0.0
        self.sleeps: list[float] = []

    def now(self) -> float:
        return self.t

    def monotonic(self) -> float:
        return self.mono

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.mono += seconds


class EnospcInjector:
    """按路径注入 ENOSPC；failing 集合之外的写正常透传。"""

    def __init__(self) -> None:
        self.failing: set[str] = set()

    def guard(self, path: str | Path) -> None:
        if str(path) in self.failing:
            raise OSError(errno.ENOSPC, "No space left on device")


@pytest.fixture
def enospc(monkeypatch):
    """把 disk_guard 的原子写包一层 ENOSPC 注入；返回注入器。"""
    injector = EnospcInjector()
    original = dg.atomic_write_bytes

    def injected(path, data, **kw):
        injector.guard(path)
        return original(path, data, **kw)

    monkeypatch.setattr(dg, "atomic_write_bytes", injected)
    return injector


def _no_tmp_files(directory: Path) -> None:
    assert list(directory.glob(".*.tmp*")) == [], "原子写失败必须清理 tmp，不留半截文件"


def test_disk_guard_enospc_degrades_keeps_old_file_and_recovers(tmp_path, enospc, monkeypatch):
    clock = FakeClock()
    path = tmp_path / "state.json"
    old = {"version": 1, "leases": {"L1": {"status": "active"}}}
    new = {"version": 1, "leases": {"L1": {"status": "draining"}}}
    dg.atomic_write_json(path, old)
    old_bytes = path.read_bytes()

    enospc.failing.add(str(path))
    writer = dg.ResilientStateWriter(
        path, now=clock.now, sleep=clock.sleep, monotonic=clock.monotonic
    )
    assert writer.write(new) is False, "重试耗尽必须降级而非抛出"
    assert writer.degraded is True
    assert path.read_bytes() == old_bytes, "降级时旧文件必须逐字节保持完整"
    assert clock.sleeps == BACKOFF, "退避序列必须确定性"
    _no_tmp_files(tmp_path)

    enospc.failing.clear()
    assert writer.poll() is True, "磁盘恢复后只读探测应补写内存态"
    assert json.loads(path.read_text()) == new
    assert writer.degraded is False
    assert writer.status()["intervals"][0]["probe_attempts"] == 1
    assert clock.sleeps == BACKOFF, "探测不引入额外等待"
    assert writer.write({"version": 1, "leases": {}}) is True
    assert json.loads(path.read_text()) == {"version": 1, "leases": {}}


def test_claim_enospc_keeps_confirmed_consume(tmp_path, enospc):
    clock = FakeClock()
    path = tmp_path / "claim-nonces.json"
    store = claim.NonceStore(path, now=clock.now, sleep=clock.sleep, monotonic=clock.monotonic)
    nonce = store.issue("kaggle", ttl=600, now=clock.now())
    old_bytes = path.read_bytes()

    enospc.failing.add(str(path))
    assert store.consume(nonce, "kaggle", now=clock.now() + 1) is True
    assert store.is_used(nonce, "kaggle", now=clock.now() + 1) is True
    assert store.consume(nonce, "kaggle", now=clock.now() + 1) is False, "已确认消费不可重复"
    assert path.read_bytes() == old_bytes, "磁盘满时旧状态文件不得损坏"
    assert clock.sleeps == BACKOFF
    _no_tmp_files(tmp_path)

    enospc.failing.clear()
    store.issue("kaggle", ttl=600, now=clock.now() + 2)  # 正常写触发恢复补写
    doc = json.loads(path.read_text())
    digest = claim._hash_nonce(nonce)
    assert doc["nonces"][digest]["used"] is True, "恢复后已确认 consume 必须落盘"
    assert store.disk_status()["degraded"] is False


def test_survival_log_enospc_pending_events_flush_on_recovery(tmp_path, enospc, monkeypatch):
    clock = FakeClock()
    path = tmp_path / "survival.jsonl"
    log = survival_log.SurvivalEventLog(
        path, now=clock.now, sleep=clock.sleep, monotonic=clock.monotonic
    )
    original = log._append_line

    def failing_append(line):
        enospc.guard(path)
        return original(line)

    monkeypatch.setattr(log, "_append_line", failing_append)
    enospc.failing.add(str(path))

    assert log.append("kaggle", "acct", "L1", survival_log.EVENT_REGISTER_START, ts=clock.now())
    assert log.degraded is True
    assert not path.exists(), "降级期事件只在内存 pending"
    assert [e["event"] for e in log.events("L1")] == [survival_log.EVENT_REGISTER_START]
    assert log.append(
        "kaggle", "acct", "L1", survival_log.EVENT_REGISTER_START, seq=1, ts=clock.now()
    ) is False, "内存 pending 的 seq 索引仍保证幂等"
    assert clock.sleeps == BACKOFF

    enospc.failing.clear()
    assert log.poll() is True
    assert path.exists()
    assert [e["event"] for e in log.events("L1")] == [survival_log.EVENT_REGISTER_START]
    status = log.disk_status()
    assert status["pending"] == 0 and status["degraded"] is False
    assert status["intervals"][0]["flushed"] == 1


def test_provider_status_offboard_event_not_repeated_while_degraded(tmp_path, enospc, monkeypatch):
    clock = FakeClock()
    path = tmp_path / "kaggle.json"
    writer = dg.ResilientStateWriter(
        path, label="provider status", now=clock.now, sleep=clock.sleep,
        monotonic=clock.monotonic,
        serialize=lambda doc: json.dumps(
            doc, ensure_ascii=False, indent=1, allow_nan=False
        ).encode("utf-8"),
    )
    monkeypatch.setattr(pstatus, "_WRITERS", {str(path): writer})
    active = [{"name": "b1", "state": "active", "health_ok": True}]
    gone = [{"name": "b1", "state": "offboarded", "health_ok": True}]

    first: list[dict] = []
    pstatus.publish_status(
        "kaggle", kind="leased", backends=active, status_dir=path, now=T0,
        on_events=first.extend,
    )
    assert [e["event"] for e in first] == ["onboard", "health"], "首见必记一条 health"
    assert first[-1]["detail"] == "health_ok=True"

    enospc.failing.add(str(path))
    before = path.read_bytes()
    second: list[dict] = []
    pstatus.publish_status(
        "kaggle", kind="leased", backends=gone, status_dir=path, now=T0 + 1,
        on_events=second.extend,
    )
    assert [e["event"] for e in second] == ["offboard"], "offboard 首条必须记录"
    clock.mono += 1.0  # 下一 tick：只读探测仍失败，但不引入真实等待
    third: list[dict] = []
    pstatus.publish_status(
        "kaggle", kind="leased", backends=gone, status_dir=path, now=T0 + 2,
        on_events=third.extend,
    )
    assert third == [], "降级期以内存态差分，offboard 不得每 tick 刷屏"
    assert path.read_bytes() == before, "降级期旧状态文件不得损坏"
    _no_tmp_files(tmp_path)

    enospc.failing.clear()
    clock.mono += 1.0  # 退避窗口过后下一 tick 恢复
    pstatus.publish_status(
        "kaggle", kind="leased", backends=gone, status_dir=path, now=T0 + 3,
        on_events=[].extend,
    )
    doc = json.loads(path.read_text())
    assert sum(1 for e in doc["events"] if e["event"] == "offboard") == 1
    assert doc["backends"][0]["state"] == "offboarded"


class _FakeApi:
    """仅覆盖 reconcile 所需的离线接口。"""

    def __init__(self):
        self.statuses: dict[str, str] = {}
        self.pushed: list[str] = []

    def push(self, spec, env):
        self.pushed.append(spec.ref)
        self.statuses.setdefault(spec.ref, "queued")

    def status(self, ref, env):
        return self.statuses.get(ref, "unknown")

    def delete(self, ref, env):
        return None

    def datasets_upsert(self, dataset, env):
        return None

    def datasets_status(self, ref, env):
        return "ready"

    def datasets_delete(self, ref, env):
        return None

    def list_kernels(self, owner, env):
        return "ref,status\n"

    def fetch_kernel_diagnostics(self, ref, env):
        return {}


class _FakeIssuer:
    def issue(self, backend="kaggle", ttl=600):
        return "nonce-plaintext-for-enospc-test"

    def is_consumed(self, nonce, backend="kaggle"):
        return False


def _controller(tmp_path, clock):
    acct = kl.KaggleAccount(
        slug="acct", username="acct", token_file=str(tmp_path / "token"),
        enabled=True, max_starts_per_day=10, max_concurrent=1,
    )
    (tmp_path / "token").write_text("fake:token\n")
    cfg = kl.KaggleLeaseConfig(
        state_dir=str(tmp_path), state_file=str(tmp_path / "published.json"),
        nonce_channel="env", bootstrap_path=str(ROOT / "kaggle" / "bootstrap.py"),
    )
    ctrl = kl.KaggleLeaseController(
        cfg, [acct], api=_FakeApi(),
        store=kl.LeaseStore(tmp_path / "state.json", now=clock.now, sleep=clock.sleep,
                            monotonic=clock.monotonic),
        budget=kl.StartBudget(tmp_path / "budget.json", 10, now=clock.now, sleep=clock.sleep,
                              monotonic=clock.monotonic),
        claimer=_FakeIssuer(), channel=kl.KernelNonceChannel("env"),
        builder=kl.KernelBuilder(cfg.bootstrap_path, root=tmp_path / "kernels"),
        now=clock.now, sleep=clock.sleep, monotonic=clock.monotonic,
    )
    return ctrl


def test_kaggle_controller_enospc_tick_survives_and_resumes(tmp_path, enospc, monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(kl.survival_log, "record", lambda *a, **kw: True)
    polls: list[int] = []

    def spy_poll():
        polls.append(1)
        return {}

    monkeypatch.setattr(kl.survival_log, "poll_recovery", spy_poll)
    status_path = tmp_path / "provider-status" / "kaggle.json"
    status_writer = dg.ResilientStateWriter(
        status_path, label="provider status", now=clock.now, sleep=clock.sleep,
        monotonic=clock.monotonic,
        serialize=lambda doc: json.dumps(
            doc, ensure_ascii=False, indent=1, allow_nan=False
        ).encode("utf-8"),
    )
    monkeypatch.setattr(pstatus, "_WRITERS", {str(status_path): status_writer})
    ctrl = _controller(tmp_path, clock)

    ctrl.reconcile(now=clock.now())
    rec = ctrl.store.all()[0]
    assert rec["status"] == kl.LEASE_STARTING
    state_path = ctrl.store.path
    good_bytes = state_path.read_bytes()
    enospc.failing.update({str(state_path), str(tmp_path / "published.json"),
                           str(status_path)})
    ctrl.api.statuses[rec["ref"]] = "running"

    snap = ctrl.reconcile(now=clock.now() + 120)  # 磁盘满窗口 tick：不得抛
    assert ctrl.store.all()[0]["status"] == kl.LEASE_ACTIVE
    assert state_path.read_bytes() == good_bytes, "状态文件在满盘 tick 中必须保持旧版完整"
    assert ctrl.store.disk_status()["degraded"] is True
    assert clock.sleeps == BACKOFF * 3, "三个写者各自退避 4 次，无真实等待"
    assert snap["leases"][0]["status"] == kl.LEASE_ACTIVE
    assert len(polls) == 2, "每 tick 都调用只读恢复轮询"
    _no_tmp_files(tmp_path)

    enospc.failing.clear()
    ctrl.reconcile(now=clock.now() + 180)
    on_disk = json.loads(state_path.read_text())
    assert on_disk["leases"][rec["id"]]["status"] == kl.LEASE_ACTIVE
    assert on_disk["leases"][rec["id"]]["last_status"] == "running"
    assert ctrl.store.disk_status()["degraded"] is False
    assert len(polls) == 3, "恢复后 tick 继续，轮询仍逐 tick 运行"
    assert clock.sleeps == BACKOFF * 3, "恢复补写不引入额外等待"
    _no_tmp_files(tmp_path)
