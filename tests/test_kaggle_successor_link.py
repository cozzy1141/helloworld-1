#!/usr/bin/env python3
"""Kaggle successor 链接/覆盖 + slot>4 后端注册：离线单测。

对应 fix/kaggle-successor-link-20261214 的两个根因（2026-12-14 22:54 现场）：

A. **接班覆盖**：``max_concurrent`` 临时由 5 抬到 10 后 ``_ensure_pool`` 推了
   slot5-9 的 successor（``backend=kaggle-balsercamps-6..10``，**没有**
   ``predecessor`` 链接）。改回 5 后这批仍 live/queued；旧批 slot0-4 同步退休时
   链接式 ``_live_successor`` 认不出（槽号不同 + 无链接）→ 又推 5 台，变成
   5 active + 5 queued 的流水线（10 starts/日）。
   修法：退休判定改**账号维度**（live_after < max_concurrent 才需要接班），
   ``_start_successors`` 加同口径 live 总数门（只补到上限）。

B. **slot>4 注册面**：``harness/relay-backends/`` 只有 slot0-4 的 5 份模板，
   ``kaggle-balsercamps-6..10`` 没有端口/策略文件 → relay group 白名单里没有这些
   名字，claim 到租约也注册不上。修法：``harness/kaggle_slot_backends.py`` 按槽号
   确定性派生名字/端口/策略文档（见该模块 docstring 的取舍说明）。

所有用例只读本机模板目录 + tmp_path，不触网、不读 staging token。
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import kaggle_lease as kl  # noqa: E402
import kaggle_slot_backends as ksb  # noqa: E402
import test_kaggle_lease as base  # noqa: E402

T0 = base.T0
HOUR = 3600


# ── 通用工具 ────────────────────────────────────────────────────────────


def _live(ctrl) -> list[dict]:
    return [r for r in ctrl.store.all() if r["status"] in kl.LIVE_STATUSES]


def _queued(ctrl) -> list[dict]:
    return [r for r in ctrl.store.all() if r["status"] == kl.LEASE_STARTING]


def _dead(rec: dict) -> bool:
    return rec["status"] in (kl.LEASE_LOST, kl.LEASE_STOPPED)


def _incident_stock(ctrl, *, slots: int = 5) -> tuple[list[dict], list[dict]]:
    """复现现场：旧批 slot0-4 active + 抬并发时 ``_ensure_pool`` 推的 slot5-9（无链接）。

    返回 ``(旧批, 存量 successor)``。推完把 ``max_concurrent`` 改回 ``slots``
    （等价于账号文件改回 5 后 keeper 重载配置；已推出去的租约不回收）。
    """
    _stagger_off(ctrl)
    acct = ctrl.accounts[0]
    acct.max_concurrent = 2 * slots
    old = [base._active_lease_in_slot(ctrl, slot, started=T0) for slot in range(slots)]
    assert ctrl._ensure_pool(T0 + 1) == slots, "抬并发后应为多出来的槽补 successor"
    stock = [r for r in _queued(ctrl) if int(r.get("slot", 0)) >= slots]
    assert [int(r["slot"]) for r in stock] == list(range(slots, 2 * slots))
    assert all(not r.get("predecessor") for r in stock), "存量 successor 就是无链接形态"
    assert {r["backend"] for r in stock} == {
        kl.backend_name("balsercamps", s) for s in range(slots, 2 * slots)
    }
    acct.max_concurrent = slots  # 配置回落（账号文件 10 → 5，keeper 重载）
    return old, stock


def _stranded_pending(ctrl, slots: list[int]) -> list[dict]:
    """构造"待接班但还没推"的存量终态记录（模拟旧版本留下的 pending）。"""
    out: list[dict] = []
    for i, slot in enumerate(slots):
        rec = ctrl._start_lease(ctrl.accounts[0], T0 - 60 * (i + 1), slot=slot)
        assert rec is not None
        rec.update(
            status=kl.LEASE_LOST,
            lost_reason="session_max",
            updated=T0 - 60 * i,
            successor_needed=True,
            successor_next_at=0,
            successor_since=int(T0 - 60 * i),
        )
        ctrl.api.statuses[rec["ref"]] = "complete"
        ctrl.store.upsert(rec)
        out.append(rec)
    return out


class TimedApi(base.FakeApi):
    """按"推送时刻 + 排队时延"推进 kernel 状态的假 API（供全天仿真用）。

    ``stuck`` 里的 ref 永远停在 ``queued``（模拟 Kaggle 侧排不上的存量 successor）。
    """

    def __init__(self, clock, queue_s: int = 120) -> None:
        super().__init__()
        self._clock = clock
        self.queue_s = int(queue_s)
        self.pushed_at: dict[str, float] = {}
        self.stuck: set[str] = set()

    def push(self, spec, env) -> None:
        super().push(spec, env)
        self.pushed_at[spec.ref] = float(self._clock())

    def status(self, ref: str, env: dict[str, str]) -> str:
        st = self.statuses.get(ref, "unknown")
        if st != "queued":
            return st
        if ref in self.stuck:
            return "queued"
        since = self.pushed_at.get(ref)
        if since is not None and float(self._clock()) - since >= self.queue_s:
            return "running"
        return "queued"


def _stagger_off(ctrl):
    """关掉相位错峰（仅当分支里有 ``stagger_enabled`` 开关时）。

    本文件的用例断言的是**覆盖判定/补槽上限**的整批口径（例如 ``_ensure_pool``
    一次补 5 槽、同步批退休后整批重推）。``fix/kaggle-slot-stagger-20261214``
    合入后同账号相邻两次提交至少间隔一个相位，整批动作会被错峰拆开——那是
    该分支自己的测试面（``tests/test_kaggle_stagger*.py``）；这里显式关掉
    错峰以便隔离验证覆盖语义。beta 上无该字段，跳过。
    """
    cfg = getattr(ctrl, "cfg", None)
    if cfg is not None and hasattr(cfg, "stagger_enabled"):
        import dataclasses

        ctrl.cfg = dataclasses.replace(cfg, stagger_enabled=False)
    return ctrl


def _make_ctrl(*args, **kwargs):
    ctrl, api, t = base.make_ctrl(*args, **kwargs)
    return _stagger_off(ctrl), api, t


def _make_sim(tmp_path, *, slots: int, budget: int = 20, start: float = T0):
    acct = base.make_account(
        tmp_path, "balsercamps", max_concurrent=slots, max_starts_per_day=budget
    )
    holder = {"now": float(start)}
    api = TimedApi(lambda: holder["now"])
    ctrl, _, _ = _make_ctrl(
        tmp_path,
        [acct],
        max_starts=budget,
        session_count=lambda rec: 0,  # 排空即时归零：drain_at(11h) 一到就退休
        clock=lambda: holder["now"],
    )
    ctrl.api = api
    ctrl.cfg.provisioning = True
    return _stagger_off(ctrl), api, holder


def _simulate(ctrl, api, holder, *, start: float, hours: float, step: int = 900) -> dict:
    """推进 ``hours`` 小时的 tick 循环，返回逐 tick 观测与按 UTC 日统计的 starts。"""
    now = float(start)
    end = start + hours * HOUR
    samples: list[dict] = []
    while now + step <= end + 1e-6:
        now += step
        holder["now"] = now
        ctrl.reconcile(now=now)
        live = _live(ctrl)
        samples.append(
            {
                "now": int(now),
                "live": len(live),
                "active": len([r for r in live if r["status"] == kl.LEASE_ACTIVE]),
                "pushed": len(api.pushed),
            }
        )
    starts_by_day: dict[int, int] = {}
    for spec, _env in api.pushed:
        day = kl.utc_day(api.pushed_at.get(spec.ref, start))
        starts_by_day[day] = starts_by_day.get(day, 0) + 1
    return {"samples": samples, "starts_by_day": starts_by_day, "now": now}


# ── A1. 同批退休 + 存量无链接 successor：不得再推 ────────────────────────


def test_sync_batch_retire_recognizes_unlinked_queued_successors(tmp_path):
    """验收 1：5 台同批退休 + 已有异槽无链接 queued successor → 退休不再推。"""
    acct = base.make_account(
        tmp_path, "balsercamps", max_concurrent=5, max_starts_per_day=20
    )
    ctrl, api, _ = _make_ctrl(tmp_path, [acct], max_starts=20)
    old, stock = _incident_stock(ctrl)
    pushes = len(api.pushed)
    assert pushes == 10, "现场态：旧批 5 + 抬并发推的 5"
    assert len(_live(ctrl)) == 10

    # 配置回落后先跑一轮 tick：存量 queued 不得被删、不得重复计数。
    ctrl.reconcile(now=T0 + 120)
    assert len(api.pushed) == pushes, "回落本身不应再推"
    assert {r["id"] for r in _queued(ctrl)} == {r["id"] for r in stock}
    assert len(_live(ctrl)) == 10, "live 口径不重复计数"

    # 旧批同步退休（05:00-06:30 同批 error 的等价形态）。
    for rec in old:
        api.statuses[rec["ref"]] = "error"
    ctrl.reconcile(now=T0 + 180)

    assert len(api.pushed) == pushes, "已有异槽后继覆盖时不得再推（核心验收）"
    dead = [ctrl.store.get(r["id"]) for r in old]
    assert all(_dead(d) for d in dead)
    assert all(d["successor_needed"] is False for d in dead), "全覆盖：不应挂待接班"
    assert all(d["successor_covered_by"] == "account_live" for d in dead)
    assert dead[0]["successor_coverage"] == {"live_before": 10, "live_after": 9, "cap": 5}
    assert dead[-1]["successor_coverage"] == {"live_before": 6, "live_after": 5, "cap": 5}
    # 「谁在覆盖」的证据：存量 queued successor 都必须在证据里（异槽、无链接）。
    covering = {c["slot"]: c["status"] for c in dead[0]["successor_covering"]}
    assert {slot: covering[slot] for slot in range(5, 10)} == {
        slot: kl.LEASE_STARTING for slot in range(5, 10)
    }
    assert len(dead[0]["successor_covering"]) == 9, "其余 4 台旧批此时仍是 live（逐个退休）"

    # 队列不变：仍是那 5 台，一台不多一台不少。
    assert sorted(int(r["slot"]) for r in _queued(ctrl)) == [5, 6, 7, 8, 9]
    assert {r["id"] for r in _queued(ctrl)} == {r["id"] for r in stock}
    assert len(_live(ctrl)) == 5
    assert len(api.pushed) == pushes, "退休后 _ensure_pool 也不得在 live=cap 时补台"


def test_unlinked_successor_stock_self_heals_to_max_concurrent(tmp_path):
    """存量 5 台 stuck queued 走到 queue_timeout：退休不补推，live 回落到上限。"""
    acct = base.make_account(
        tmp_path, "balsercamps", max_concurrent=5, max_starts_per_day=20
    )
    holder = {"now": T0}
    ctrl, _, _ = _make_ctrl(
        tmp_path, [acct], max_starts=20, clock=lambda: holder["now"]
    )
    api = TimedApi(lambda: holder["now"])
    ctrl.api = api
    old, stock = _incident_stock(ctrl)
    for rec in stock:
        api.stuck.add(rec["ref"])
    pushes = len(api.pushed)

    # 8h 排队超时：存量 successor 全部被判 queue_timeout，逐个退休都不应补推。
    ctrl.reconcile(now=T0 + kl.DEFAULT_QUEUE_TIMEOUT_S + 60)
    dead_stock = [ctrl.store.get(r["id"]) for r in stock]
    assert all(_dead(d) for d in dead_stock), "排队超时应退休"
    assert all(d["successor_covered_by"] == "account_live" for d in dead_stock)
    assert all(d["lost_reason"] == "queue_timeout" for d in dead_stock)
    assert len(api.pushed) == pushes, "存量队列超时退休不得补推（live 仍 >= cap）"
    assert len(_live(ctrl)) == 5, "live 收敛回 max_concurrent"


# ── A2. 无后继时正常接班（不得误杀）─────────────────────────────────────


def test_sync_batch_retire_without_successor_still_pushes(tmp_path):
    """验收 2：同批 5 台退休且无任何后继 → 正常推 5 台接班（带链接）。"""
    acct = base.make_account(
        tmp_path, "balsercamps", max_concurrent=5, max_starts_per_day=20
    )
    ctrl, api, _ = _make_ctrl(tmp_path, [acct], max_starts=20)
    old = [base._active_lease_in_slot(ctrl, slot) for slot in range(5)]
    pushes = len(api.pushed)
    for rec in old:
        api.statuses[rec["ref"]] = "error"
    ctrl.reconcile(now=T0 + 60)
    assert len(api.pushed) == pushes + 5, "无后继时必须补齐 5 台"
    live = _live(ctrl)
    assert len(live) == 5, "补到 max_concurrent 为止"
    assert {r["predecessor"] for r in live} == {r["id"] for r in old}
    assert all(r["status"] == kl.LEASE_STARTING for r in live)
    dead = [ctrl.store.get(r["id"]) for r in old]
    assert all(d["successor_needed"] is False and d["successor_ref"] for d in dead)
    assert all(d["successor_covered_by"] == "" for d in dead)


def test_single_death_below_cap_pushes_exactly_one(tmp_path):
    """单台死亡且 live 未满 → 只补 1 台（正常接班不被账号级门挡住）。"""
    acct = base.make_account(
        tmp_path, "balsercamps", max_concurrent=5, max_starts_per_day=20
    )
    ctrl, api, _ = _make_ctrl(tmp_path, [acct], max_starts=20)
    for slot in range(5):
        base._active_lease_in_slot(ctrl, slot)
    pushes = len(api.pushed)
    dying = [r for r in ctrl.store.all() if r["slot"] == 2][0]
    api.statuses[dying["ref"]] = "error"
    ctrl.reconcile(now=T0 + 60)
    assert len(api.pushed) == pushes + 1
    assert len(_live(ctrl)) == 5
    dead = ctrl.store.get(dying["id"])
    assert dead["successor_coverage"] == {"live_before": 5, "live_after": 4, "cap": 5}
    assert dead["successor_covered_by"] == ""


# ── A3. ``_start_successors`` live 总数门 ───────────────────────────────


def test_start_successors_gate_blocks_at_max_concurrent(tmp_path):
    """验收 3a：live 已到 max_concurrent → 待接班记录不推，只记 gate 证据。"""
    acct = base.make_account(
        tmp_path, "balsercamps", max_concurrent=5, max_starts_per_day=20
    )
    ctrl, api, _ = _make_ctrl(tmp_path, [acct], max_starts=20)
    ctrl.cfg.provisioning = False  # 隔离 _ensure_pool，只看接班门
    for slot in range(5):
        base._active_lease_in_slot(ctrl, slot)
    pending = _stranded_pending(ctrl, [0])[0]
    pushes = len(api.pushed)
    assert ctrl._start_successors(T0 + 60) == 0
    assert len(api.pushed) == pushes, "live=cap 时不得 push"
    row = ctrl.store.get(pending["id"])
    assert row["successor_gate"] == "at_max_concurrent"
    assert row["successor_gate_live"] == 5 and row["successor_gate_cap"] == 5
    assert not row.get("successor_attempts"), "被门挡住不烧退避次数"
    assert not row.get("successor_next_at")


def test_start_successors_gate_fills_only_to_cap(tmp_path):
    """验收 3b：live 低于上限 → 只补到上限，多余待接班继续等。"""
    acct = base.make_account(
        tmp_path, "balsercamps", max_concurrent=5, max_starts_per_day=20
    )
    ctrl, api, _ = _make_ctrl(tmp_path, [acct], max_starts=20)
    ctrl.cfg.provisioning = False
    base._active_lease_in_slot(ctrl, 0)  # live=1，cap=5 → 还缺 4 台
    pending = _stranded_pending(ctrl, [1, 2, 3, 4, 0])
    pushes = len(api.pushed)
    ctrl.reconcile(now=T0 + 60)
    assert len(api.pushed) - pushes == 4, "只补到 5 台，不超推"
    assert len(_live(ctrl)) == 5
    still_pending = [
        r
        for r in ctrl.store.all()
        if r.get("successor_needed") and r["status"] in (kl.LEASE_LOST, kl.LEASE_STOPPED)
    ]
    assert len(still_pending) == 1, "第 6 台继续等（账号满票）"
    assert still_pending[0].get("successor_gate") == "at_max_concurrent"
    assert len(pending) == 5


def test_max_concurrent_revert_does_not_recount_or_burn_budget(tmp_path):
    """抬并发再回落后：queued 存量保留，starts 记账只烧 10 次，不动预算。"""
    acct = base.make_account(
        tmp_path, "balsercamps", max_concurrent=5, max_starts_per_day=20
    )
    ctrl, api, _ = _make_ctrl(tmp_path, [acct], max_starts=20)
    _incident_stock(ctrl)
    assert len(api.pushed) == 10, "10 台真实 push = 10 次 starts（live 口径与之无关）"
    assert ctrl.budget.remaining("balsercamps", T0 + 60, 20) == 10
    ctrl.reconcile(now=T0 + 120)
    assert ctrl.budget.remaining("balsercamps", T0 + 120, 20) == 10, "只等不推不烧预算"


# ── A4. 全天同步批仿真：starts 不超预算、无空窗、不超并发 ────────────────


def test_full_day_synchronized_batch_stays_within_budget(tmp_path):
    """验收 4：全天同步批（5 台同批起、同批 11h 退休）日启动数不超预算。"""
    slots = 5
    ctrl, api, holder = _make_sim(tmp_path, slots=slots, budget=20, start=T0)
    for slot in range(slots):
        base._active_lease_in_slot(ctrl, slot, started=T0)
    base_pushes = len(api.pushed)
    assert base_pushes == slots
    sim = _simulate(ctrl, api, holder, start=T0, hours=26, step=900)

    # 口径：每台生命周期 = drain_at(11h) → 24h 内每槽最多 ceil(24/11)=3 轮。
    per_day_cap = slots * math.ceil(24 / 11)
    assert per_day_cap == 15
    new_starts = sum(sim["starts_by_day"].values()) - base_pushes
    assert new_starts <= per_day_cap, f"26h 内新启动 {new_starts} 次，超口径 {per_day_cap}"
    assert max(sim["starts_by_day"].values()) <= 20, "任何 UTC 日都不得超预算 20"
    assert all(s["live"] == slots for s in sim["samples"]), "稳态必须始终 5 台 live（无空窗/不超并发）"
    assert all(s["active"] <= slots for s in sim["samples"])


def test_full_day_incident_stock_does_not_double_pipeline(tmp_path):
    """验收 4b：现场态（10 live = 5 active + 5 queued）不会变成双批流水线。"""
    slots = 5
    ctrl, api, holder = _make_sim(tmp_path, slots=slots, budget=20, start=T0)
    old, stock = _incident_stock(ctrl, slots=slots)
    for rec in stock:
        api.stuck.add(rec["ref"])  # 存量 5 台始终排不上队，8h 后 queue_timeout
    base_pushes = len(api.pushed)
    assert base_pushes == 10
    sim = _simulate(ctrl, api, holder, start=T0 + 60, hours=26, step=900)

    assert max(s["live"] for s in sim["samples"]) <= 2 * slots, "不得再涨（10 台是现场上限）"
    assert sim["samples"][-1]["live"] == slots, "26h 后收敛到 max_concurrent=5"
    assert all(s["live"] >= 1 for s in sim["samples"]), "任何 tick 都不得空窗"
    new_starts = sum(sim["starts_by_day"].values()) - base_pushes
    assert new_starts <= slots * math.ceil(24 / 11), "不得因存量 stock 多推一批"
    assert max(sim["starts_by_day"].values()) <= 20
    # 8h 排队超时那段（live 10 → 5）不得补推：push 计数全程不变。
    early = [s for s in sim["samples"] if s["now"] - (T0 + 60) <= 8 * HOUR]
    assert len({s["pushed"] for s in early}) == 1, "存量超时退休期间不得补推"
    assert min(s["live"] for s in early) == slots
    dead_stock = [ctrl.store.get(r["id"]) for r in stock]
    assert all(d["successor_covered_by"] == "account_live" for d in dead_stock)


# ── B. slot>4 backend 注册（名字/端口/策略/退休释放）──────────────────────


def test_slot_ports_extend_template_series_deterministically():
    """slot0-4 用模板端口；slot5-9 顺延且唯一；多次调用完全一致。"""
    plan = ksb.slot_ports("balsercamps", 10)
    assert [plan[s]["source"] for s in range(5)] == ["template"] * 5
    assert [plan[s]["source"] for s in range(5, 10)] == ["dynamic"] * 5
    assert [plan[s]["name"] for s in range(10)] == [
        kl.backend_name("balsercamps", s) for s in range(10)
    ]
    assert [plan[s]["port"] for s in range(10)] == [
        19018, 19020, 19021, 19022, 19023, 19024, 19025, 19026, 19027, 19028
    ]
    ports = [plan[s]["port"] for s in range(10)]
    assert len(set(ports)) == len(ports), "端口不得冲突"
    assert ports == [ksb.slot_ports("balsercamps", 10)[s]["port"] for s in range(10)]
    tpl = set(ksb.template_ports().values())
    assert not (set(ports[5:]) & tpl), "动态端口不得撞模板端口（含 colab 组 19002-19007）"
    assert ksb.slot_ports("balsercamps", 6, reserved=[19024, 19025])[5]["port"] == 19026


def test_slot5_9_backend_name_matches_lease_registration():
    """派生名必须与租约侧 ``backend_name`` 逐字一致（否则白名单对不上）。"""
    for slot in range(5, 10):
        name = ksb.backend_name("balsercamps", slot)
        assert name == f"kaggle-balsercamps-{slot + 1}"
        assert ksb.slot_of_backend_name(name) == slot
    assert ksb.slot_of_backend_name("kaggle-balsercamps") == 0
    assert ksb.slot_of_backend_name("colab-a") is None
    assert ksb.slot_of_backend_name("kaggle-balsercamps-x") is None


def test_slot5_9_policies_register_and_are_scheduling_visible(tmp_path):
    """验收 5：slot5-9 策略落盘成功且可被 relay 白名单看到 → 租约注册面可见。"""
    policy_dir = tmp_path / "policy"
    result = ksb.ensure_policies(
        policy_dir, slug="balsercamps", max_slots=10, live_slots=[5, 6, 7, 8, 9]
    )
    assert result["conflicts"] == []
    assert sorted(result["created"]) == sorted(
        f"kaggle-balsercamps-{n}" for n in range(6, 11)
    )
    assert sorted(p.stem for p in policy_dir.glob("*.json")) == sorted(result["created"])

    docs = {}
    for path in policy_dir.glob("*.json"):
        docs[path.stem] = json.loads(path.read_text())
    for slot in range(5, 10):
        name = result["created"][slot - 5]
        doc = docs[name]
        assert doc["name"] == name
        assert doc["kind"] == "kaggle"
        assert doc["listen"]["backend"] == result["ports"][name]
        assert doc["listen"]["relay"] == ksb.KAGGLE_RELAY_PORT, "必须挂 kaggle relay 组"
        assert doc["token_file"] == "~/.config/bridge/kaggle.token", "复用模板的凭据面"
    ports = [d["listen"]["backend"] for d in docs.values()]
    assert len(set(ports)) == len(ports), "策略目录内端口唯一"
    mode = (policy_dir / f"{result['created'][0]}.json").stat().st_mode & 0o777
    assert mode == ksb.POLICY_MODE

    # 调度可见性：relay group 的后端白名单 = 策略目录文件名 → slot5-9 名字在列。
    allowlist = {p.stem for p in policy_dir.glob("*.json")}
    health = ksb.merged_health_ports()
    for slot in range(5, 10):
        backend = kl.backend_name("balsercamps", slot)
        assert backend in allowlist, "注册名必须在 relay 后端白名单里"
        assert health[backend] == result["ports"][backend], "健康探针端口一致"
        assert kl.default_health_backend_ports()[backend] == result["ports"][backend]


def test_slot5_9_claim_uses_registered_name_and_unique_port(tmp_path):
    """claim 出来的租约 backend 名/端口必须命中策略目录（注册面闭环）。"""
    acct = base.make_account(
        tmp_path, "balsercamps", max_concurrent=10, max_starts_per_day=20
    )
    ctrl, api, _ = _make_ctrl(tmp_path, [acct], max_starts=20)
    for slot in range(5):
        base._active_lease_in_slot(ctrl, slot)
    ctrl._ensure_pool(T0 + 1)
    claimed = _queued(ctrl)
    assert [int(r["slot"]) for r in claimed] == [5, 6, 7, 8, 9]
    res = ksb.ensure_policies(
        tmp_path / "policy", slug="balsercamps", max_slots=10,
        live_slots=[int(r["slot"]) for r in claimed],
    )
    allowlist = {p.stem for p in (tmp_path / "policy").glob("*.json")}
    tpl_ports = set(ksb.template_ports().values())
    for rec in claimed:
        assert rec["backend"] in allowlist, f"{rec['backend']} 不在白名单 → 注册被拒"
        assert rec["backend"] in res["ports"]
        assert res["ports"][rec["backend"]] not in tpl_ports, "端口不得与既有后端冲突"
    assert len(set(res["ports"].values())) == len(claimed)


def test_slot_policy_release_on_retirement(tmp_path):
    """验收 5b：退休后释放策略文件（白名单/端口回收），再落盘可幂等重建。"""
    policy_dir = tmp_path / "policy"
    ksb.ensure_policies(policy_dir, max_slots=7, live_slots=[5, 6])
    assert (policy_dir / "kaggle-balsercamps-6.json").exists()
    assert (policy_dir / "kaggle-balsercamps-7.json").exists()
    again = ksb.ensure_policies(policy_dir, max_slots=7, live_slots=[5, 6])
    assert again["created"] == [] and again["updated"] == []
    assert set(again["unchanged"]) == {"kaggle-balsercamps-6", "kaggle-balsercamps-7"}
    # slot5 退休 → 只释放那一份，其他不动。
    out = ksb.ensure_policies(policy_dir, max_slots=7, retire=["kaggle-balsercamps-6"])
    assert out["released"] == ["kaggle-balsercamps-6"]
    assert not (policy_dir / "kaggle-balsercamps-6.json").exists()
    assert (policy_dir / "kaggle-balsercamps-7.json").exists()
    # 释放后再有同槽 claim：幂等重建，端口仍是确定性派生值。
    rebuilt = ksb.ensure_policies(policy_dir, max_slots=7, live_slots=[5])
    assert rebuilt["created"] == ["kaggle-balsercamps-6"]
    assert rebuilt["ports"]["kaggle-balsercamps-6"] == ksb.slot_ports("balsercamps", 7)[5]["port"]
    # 退休一个不存在的名字：不报错、不误删。
    assert ksb.ensure_policies(policy_dir, max_slots=7, retire=["kaggle-nope"])["released"] == []


def test_slot_policy_dry_run_and_health_ports_wiring(tmp_path):
    """dry-run 不写盘；``default_health_backend_ports`` 能解析 slot>4 端口。"""
    policy_dir = tmp_path / "policy"
    res = ksb.ensure_policies(policy_dir, max_slots=10, live_slots=[5, 9], dry_run=True)
    assert res["created"] and not policy_dir.exists(), "dry-run 不得落盘"
    hp = kl.default_health_backend_ports()
    assert hp["kaggle-balsercamps-6"] == res["ports"]["kaggle-balsercamps-6"]
    assert hp["kaggle-balsercamps-10"] == res["ports"]["kaggle-balsercamps-10"]
    assert hp["kaggle-balsercamps"] == 19018, "模板端口仍是最高优先级"
    assert ksb.main(["--max-slots", "6"]) == 0
