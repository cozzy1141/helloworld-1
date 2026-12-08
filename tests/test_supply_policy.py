#!/usr/bin/env python3
"""P3-H3 双源补货策略层离线测试（无网络、无真实 runtime、无状态目录依赖）。

覆盖报告段1清单：
1. 接班生存分位 S(H)<0.8，H 取 provider 接班延迟中位；
2. BudgetGate 四路径统一：日启动 / 24h+7d 时长 / 全局 8/hr 排队 / 手动审计；
3. SupplyState 原子写、坏文件容错、1h 窗口裁剪；
4. 短命熔断扩展 120→600→1800→7200、3 连休整、长命清零、provider 隔离；
5. 双源**生存概率加权**有效库存与补货优先级（基荷 → Colab）；
6. 影子模式零消费（不改 state、不占全局计数、只写 JSONL）；
7. 真实动作面护栏（空闲 10 分钟释放、取消 warm 的在途/checkpoint 阻断）；
8. 回放对比 verdict。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import lease_params as lp  # noqa: E402
import rotation as rot  # noqa: E402
import supply_policy as sp  # noqa: E402

NOW = 1_000_000.0


def flat_params(rate: float) -> dict:
    return {
        "providers": {
            p: {
                "hazard_idle": [rate] * lp.NUM_SEGMENTS,
                "hazard_busy": [rate] * lp.NUM_SEGMENTS,
            }
            for p in lp.KNOWN_PROVIDERS
        },
        "accounts": {lp.PROVIDER_COLAB: {}},
        "reference_median_min": {},
    }


def lease(
    lid: str,
    *,
    account: str = "acct",
    name: str = "colab-c",
    role: str = rot.ROLE_POOL,
    status: str = rot.ACTIVE,
) -> rot.LeaseView:
    return rot.LeaseView(
        id=lid,
        account=account,
        name=name,
        status=status,
        role=role,
        created=NOW - 3600,
        started=NOW - 3600,
    )


class TestSuccessor(unittest.TestCase):
    def test_horizon_matches_h1(self):
        self.assertEqual(sp.successor_horizon_s("colab"), 75.0)
        self.assertEqual(sp.successor_horizon_s("modelscope"), 168.0)
        self.assertEqual(sp.successor_horizon_s("kaggle"), 240.0)
        self.assertEqual(sp.successor_horizon_s("ms-ai"), 168.0, "别名归一化")

    def test_residual_survival_matches_lease_params(self):
        want = lp.survival_prob("colab", None, 360.0, False, 75.0)
        self.assertAlmostEqual(sp.successor_survival("colab", None, 360.0, False), want)

    def test_triggers_in_spike_window_not_before(self):
        self.assertFalse(sp.successor_triggered("colab", None, 0.0, False))
        self.assertTrue(sp.successor_triggered("colab", None, 360.0, False))

    def test_threshold_edges(self):
        self.assertTrue(sp.successor_triggered("colab", None, 0.0, False, threshold=0.0))
        self.assertFalse(sp.successor_triggered("colab", None, 0.0, False, threshold=1.0))

    def test_provider_horizon_changes_verdict(self):
        # 常数危害 0.1/min：Colab H=75s → S≈0.882；Kaggle H=240s → S≈0.670。
        params = flat_params(0.1)
        self.assertFalse(sp.successor_triggered("colab", None, 0.0, False, params=params))
        self.assertTrue(sp.successor_triggered("kaggle", None, 0.0, False, params=params))


class TestBudgetGate(unittest.TestCase):
    def test_daily_starts_denied(self):
        gate = sp.BudgetGate(max_creates_per_hour=8)
        state = sp.SupplyState()
        budget = rot.Budget(max_hours_24h=4.0, max_hours_7d=20.0, max_starts_24h=2)
        d = gate.admit(
            state, NOW, kind="replenish", budget=budget, usage=rot.Usage(starts_24h=2)
        )
        self.assertEqual(d.status, "denied")
        self.assertIn("日启动上限", d.reason)
        self.assertEqual(state.creates, [])

    def test_24h_and_7d_hours_denied(self):
        gate = sp.BudgetGate(max_creates_per_hour=8)
        budget = rot.Budget(max_hours_24h=4.0, max_hours_7d=20.0, max_starts_24h=20)
        d24 = gate.admit(
            sp.SupplyState(),
            NOW,
            kind="replenish",
            budget=budget,
            usage=rot.Usage(hours_24h=3.5),
            lease_hours=1.0,
        )
        self.assertEqual(d24.status, "denied")
        self.assertIn("24h", d24.reason)
        d7 = gate.admit(
            sp.SupplyState(),
            NOW,
            kind="successor",
            budget=budget,
            usage=rot.Usage(hours_7d=19.5),
            lease_hours=1.0,
        )
        self.assertEqual(d7.status, "denied")
        self.assertIn("7d", d7.reason)

    def test_all_four_kinds_use_same_gate(self):
        for kind in sp.CREATE_KINDS:
            state = sp.SupplyState()
            gate = sp.BudgetGate(max_creates_per_hour=0)
            d = gate.admit(state, NOW, kind=kind, count=1)
            self.assertEqual(d.status, "allowed", kind)
            if kind == "manual":
                self.assertTrue(d.manual)
                self.assertEqual(len(state.audit), 1, "手动 ensure 必须留审计")

    def test_global_rate_queues_not_drops(self):
        gate = sp.BudgetGate(max_creates_per_hour=2)
        state = sp.SupplyState()
        self.assertEqual(gate.admit(state, NOW, kind="replenish", count=2).granted, 2)
        d = gate.admit(state, NOW + 1, kind="recover", count=2)
        self.assertEqual(d.status, "queued")
        self.assertEqual(d.granted, 0)
        self.assertEqual(d.queued, 2)
        self.assertEqual(len(state.queued), 1)
        released = sp.release_queued(state, NOW + sp.HOUR_S + 2, gate=gate)
        self.assertEqual([r["status"] for r in released], ["allowed"])
        self.assertEqual(len(state.creates), 2)
        self.assertEqual(state.queued, [])

    def test_partial_allow_and_queue(self):
        gate = sp.BudgetGate(max_creates_per_hour=3)
        state = sp.SupplyState()
        gate.admit(state, NOW, kind="replenish", count=2)
        d = gate.admit(state, NOW + 1, kind="replenish", count=3)
        self.assertEqual(d.status, "queued")
        self.assertEqual(d.granted, 1)
        self.assertEqual(d.queued, 2)
        self.assertEqual(len(state.creates), 3)

    def test_consume_false_is_pure_preview(self):
        gate = sp.BudgetGate(max_creates_per_hour=2)
        state = sp.SupplyState()
        d = gate.admit(state, NOW, kind="replenish", count=5, consume=False)
        self.assertEqual(d.status, "queued")
        self.assertEqual(d.granted, 2)
        self.assertEqual(state.creates, [], "预演不得占全局计数")
        self.assertEqual(state.queued, [], "预演不得写排队")

    def test_manual_override_is_audited(self):
        gate = sp.BudgetGate(max_creates_per_hour=0)
        state = sp.SupplyState()
        budget = rot.Budget(max_starts_24h=0, max_hours_24h=0.0, max_hours_7d=0.0)
        d = gate.admit(
            state,
            NOW,
            kind="manual",
            account="primary",
            source="colab",
            budget=budget,
            usage=rot.Usage(starts_24h=99),
        )
        self.assertEqual(d.status, "allowed")
        self.assertTrue(d.manual)
        self.assertEqual(state.audit[0]["account"], "primary")
        self.assertIn("已审计", state.audit[0]["reason"])

    def test_unknown_kind_rejected(self):
        with self.assertRaises(ValueError):
            sp.BudgetGate().admit(sp.SupplyState(), NOW, kind="adopt")


class TestState(unittest.TestCase):
    def test_atomic_roundtrip(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "nested" / "state.json"
            state = sp.SupplyState()
            state.creates = [NOW]
            state.queued = [
                {"ts": NOW, "not_before": NOW + 10, "kind": "replenish", "count": 1}
            ]
            state.audit = [{"ts": NOW, "kind": "manual"}]
            state.idle_since = {"L1": NOW - 5}
            state.save(path)
            self.assertFalse(path.with_suffix(".json.tmp").exists())
            loaded = sp.SupplyState.load(path)
            self.assertEqual(loaded.creates, [NOW])
            self.assertEqual(loaded.queued[0]["count"], 1)
            self.assertEqual(loaded.audit[0]["kind"], "manual")
            self.assertEqual(loaded.idle_since["L1"], NOW - 5)

    def test_corrupt_file_starts_empty(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "state.json"
            path.write_text("{not json", encoding="utf-8")
            self.assertEqual(
                sp.SupplyState.load(path).to_dict(), sp.SupplyState().to_dict()
            )

    def test_prune_drops_old_creates(self):
        state = sp.SupplyState(creates=[NOW - sp.HOUR_S - 1, NOW - 10])
        state.prune(NOW)
        self.assertEqual(state.creates, [NOW - 10])


class TestCircuit(unittest.TestCase):
    def test_short_lived_backoff_escalates_and_trips_rest(self):
        state = sp.SupplyState()
        e1 = sp.record_death(state, "colab", "acct", 300.0, NOW)
        self.assertEqual(e1["failures"], 1)
        self.assertAlmostEqual(sp.circuit_remaining_s(state, "colab", "acct", NOW), 120.0)
        sp.record_death(state, "colab", "acct", 300.0, NOW + 121)
        self.assertAlmostEqual(
            sp.circuit_remaining_s(state, "colab", "acct", NOW + 121), 600.0
        )
        e3 = sp.record_death(state, "colab", "acct", 300.0, NOW + 800)
        self.assertEqual(e3["failures"], 3)
        self.assertGreaterEqual(
            sp.circuit_remaining_s(state, "colab", "acct", NOW + 800), 7200.0
        )
        self.assertTrue(sp.circuit_open(state, "colab", "acct", NOW + 800))

    def test_long_lived_death_resets_counter(self):
        state = sp.SupplyState()
        sp.record_death(state, "colab", "acct", 300.0, NOW)
        self.assertEqual(sp.short_lived_failures(state, "colab", "acct"), 1)
        sp.record_death(state, "colab", "acct", 5000.0, NOW + 2000)
        self.assertEqual(sp.short_lived_failures(state, "colab", "acct"), 0)
        self.assertFalse(sp.circuit_open(state, "colab", "acct", NOW + 2000))

    def test_threshold_matches_rotation_1800s(self):
        state = sp.SupplyState()
        self.assertTrue(
            sp.record_death(state, "colab", "a", 1260.0, NOW)["short_lived"]
        )
        self.assertTrue(
            sp.record_death(state, "colab", "b", 1799.0, NOW)["short_lived"]
        )
        self.assertFalse(
            sp.record_death(state, "colab", "c", 1800.0, NOW)["short_lived"]
        )

    def test_unknown_lifetime_is_short(self):
        state = sp.SupplyState()
        self.assertEqual(sp.record_death(state, "kaggle", "k1", None, NOW)["failures"], 1)

    def test_circuit_is_per_provider_account(self):
        state = sp.SupplyState()
        sp.record_death(state, "colab", "same", 100.0, NOW)
        self.assertTrue(sp.circuit_open(state, "colab", "same", NOW))
        self.assertFalse(sp.circuit_open(state, "kaggle", "same", NOW))
        self.assertFalse(sp.circuit_open(state, "colab", "other", NOW))

    def test_reset_circuit(self):
        state = sp.SupplyState()
        sp.record_death(state, "colab", "same", 100.0, NOW)
        sp.reset_circuit(state, "colab", "same")
        self.assertFalse(sp.circuit_open(state, "colab", "same", NOW))


class TestWeightedInventoryAndReplenish(unittest.TestCase):
    def test_effective_inventory_weights_survival(self):
        inv = sp.effective_inventory(
            serviceable=1,
            floor=4,
            reserves={"kaggle": 2, "ms": 2},
            reserve_survival={"kaggle": 0.5, "modelscope": 0.5},
            in_flight=1,
            colab_accounts=2,
            colab_survival=0.5,
        )
        self.assertEqual(inv.reserves["modelscope"], 2, "别名归并且保留原始条数")
        self.assertEqual(inv.reserve_total, 4)
        self.assertAlmostEqual(inv.reserve_weighted, 2.0)
        self.assertAlmostEqual(inv.colab_weighted, 1.0)
        self.assertAlmostEqual(inv.effective_total, 1 + 1 + 2 + 1)
        self.assertEqual(inv.deficit, 2, "毛缺口只减可服务与在途")

    def test_reserve_dict_can_carry_weight(self):
        inv = sp.effective_inventory(
            serviceable=0,
            floor=2,
            reserves={"kaggle": {"count": 2, "survival": 0.5}},
        )
        self.assertAlmostEqual(inv.reserve_weighted, 1.0)
        self.assertEqual(inv.weighted("kaggle"), 1)

    def test_weight_zero_is_not_counted(self):
        inv = sp.effective_inventory(
            serviceable=0, floor=1, reserves={"kaggle": 5}, reserve_survival={"kaggle": 0.0}
        )
        self.assertEqual(inv.reserve_weighted, 0.0)
        self.assertEqual(inv.weighted("kaggle"), 0)

    def test_replenish_priority_base_load_first(self):
        plan = sp.replenish_plan(
            NOW,
            sp.SupplyState(),
            sp.effective_inventory(
                serviceable=0,
                floor=4,
                reserves={"kaggle": 1, "modelscope": 1},
                colab_accounts=5,
            ),
        )
        self.assertEqual([p["source"] for p in plan], ["kaggle", "modelscope", "colab"])
        self.assertEqual([p["count"] for p in plan], [1, 1, 2])

    def test_replenish_uses_weighted_capacity(self):
        # 未加权：1+2+6=9 可覆盖 floor 6；加权后：1+1+3=5，仍缺 1。
        plan = sp.replenish_plan(
            NOW,
            sp.SupplyState(),
            sp.effective_inventory(
                serviceable=0,
                floor=6,
                reserves={"kaggle": 1, "modelscope": 2},
                reserve_survival={"kaggle": 1.0, "modelscope": 0.5},
                colab_accounts=6,
                colab_survival=0.5,
            ),
        )
        self.assertEqual(
            [(p["source"], p["count"]) for p in plan[:3]],
            [("kaggle", 1), ("modelscope", 1), ("colab", 3)],
        )
        self.assertEqual(plan[-1]["source"], "none")
        self.assertEqual(plan[-1]["status"], "denied")
        self.assertIn("剩余 1", plan[-1]["reason"])

    def test_no_source_reports_shortfall(self):
        plan = sp.replenish_plan(
            NOW, sp.SupplyState(), sp.effective_inventory(serviceable=0, floor=2)
        )
        self.assertEqual(plan[0]["source"], "none")
        self.assertEqual(plan[0]["status"], "denied")

    def test_budget_preview_accumulates_without_consuming(self):
        state = sp.SupplyState()
        gate = sp.BudgetGate(max_creates_per_hour=1)
        plan = sp.replenish_plan(
            NOW,
            state,
            sp.effective_inventory(
                serviceable=0, floor=2, reserves={"kaggle": 1, "modelscope": 1}
            ),
            gate=gate,
        )
        self.assertEqual(plan[0]["status"], "allowed")
        self.assertEqual(plan[1]["status"], "queued")
        self.assertEqual(state.creates, [])
        self.assertEqual(state.queued, [])


class TestShadowEvaluate(unittest.TestCase):
    def test_shadow_zero_consumption_and_jsonl_fields(self):
        with tempfile.TemporaryDirectory() as td:
            shadow = Path(td) / "supply-shadow.jsonl"
            state = sp.SupplyState()
            inv = sp.effective_inventory(
                serviceable=0,
                floor=3,
                reserves={"kaggle": 1},
                reserve_survival={"kaggle": 0.5},
                colab_accounts=2,
                colab_survival=0.5,
            )
            before = state.to_dict()
            result = sp.evaluate_supply(
                NOW, state, inv, enabled=False, shadow_path=shadow
            )
            self.assertEqual(result["mode"], "shadow")
            self.assertFalse(result["consumed"])
            self.assertEqual(state.to_dict(), before, "影子模式不得改状态")
            self.assertEqual(state.creates, [])
            self.assertEqual(state.queued, [])
            rows = [
                json.loads(x) for x in shadow.read_text(encoding="utf-8").splitlines()
            ]
            self.assertTrue(rows)
            for row in rows:
                self.assertEqual(
                    set(row),
                    {"ts", "kind", "source", "account", "count", "reason", "mode"},
                )
                self.assertEqual(row["mode"], "shadow")
                self.assertEqual(row["kind"], "replenish")

    def test_shadow_does_not_change_production_selection(self):
        with tempfile.TemporaryDirectory() as td:
            state = sp.SupplyState()
            inv = sp.effective_inventory(
                serviceable=0,
                floor=2,
                reserves={"kaggle": 1, "modelscope": 1},
                reserve_survival={"kaggle": 0.5, "modelscope": 0.5},
                colab_accounts=2,
                colab_survival=0.5,
            )
            cfg = rot.RotationConfig(pool=rot.PoolConfig(min_serving=1))
            accounts = [
                rot.AccountView(slug="a", backend="colab-a", last_used=NOW - 20),
                rot.AccountView(slug="b", backend="colab-b", last_used=NOW - 10),
            ]
            leases = []

            def selection():
                chosen, rows = rot.pick_account(NOW, cfg, accounts, leases)
                return json.dumps(
                    {"chosen": chosen.slug if chosen else None, "rows": rows},
                    sort_keys=True,
                )

            before = selection()
            self.assertFalse(sp.evaluate_supply.__kwdefaults__["enabled"])
            result = sp.evaluate_supply(
                NOW,
                state,
                inv,
                enabled=False,
                shadow_path=Path(td) / "shadow.jsonl",
            )
            after = selection()
            self.assertEqual(before, after, "影子评估不得改变生产选路结果")
            self.assertFalse(result["enabled"])
            self.assertEqual(result["mode"], "shadow")
            self.assertFalse(result["consumed"])
            self.assertEqual(state.creates, [])
            self.assertEqual(state.queued, [])
            self.assertEqual(state.audit, [])

    def test_live_mode_consumes_global_budget(self):
        with tempfile.TemporaryDirectory() as td:
            state = sp.SupplyState()
            gate = sp.BudgetGate(max_creates_per_hour=8)
            inv = sp.effective_inventory(
                serviceable=0, floor=2, reserves={"kaggle": 1, "modelscope": 1}
            )
            result = sp.evaluate_supply(
                NOW, state, inv, enabled=True, gate=gate, shadow_path=Path(td) / "x"
            )
            self.assertEqual(result["mode"], "live")
            self.assertTrue(result["consumed"])
            self.assertEqual(len(state.creates), 2)


class TestRealActionGuards(unittest.TestCase):
    def test_idle_release_after_10_minutes(self):
        state = sp.SupplyState()
        l = lease("L1")
        sp.observe_lease(state, l, NOW, sessions=0)
        early = sp.idle_releases(NOW + 599, [l], state)[0]
        self.assertFalse(early["release"])
        due = sp.idle_releases(NOW + 600, [l], state)[0]
        self.assertTrue(due["release"])
        self.assertAlmostEqual(due["idle_s"], 600.0)

    def test_idle_release_blocked_by_sessions_flight_checkpoint(self):
        state = sp.SupplyState()
        l = lease("L1")
        sp.observe_lease(state, l, NOW, sessions=0)
        self.assertFalse(
            sp.idle_releases(NOW + 601, [l], state, sessions={"L1": 1})[0]["release"]
        )
        self.assertFalse(
            sp.idle_releases(NOW + 601, [l], state, in_flight={"L1"})[0]["release"]
        )
        self.assertFalse(
            sp.idle_releases(
                NOW + 601, [l], state, uncheckpointed=lambda lid: lid == "L1"
            )[0]["release"]
        )

    def test_active_lease_not_idle_released(self):
        state = sp.SupplyState()
        l = lease("L1", role=rot.ROLE_ACTIVE)
        sp.observe_lease(state, l, NOW, sessions=0)
        self.assertEqual(sp.idle_releases(NOW + 601, [l], state), [])

    def test_unobserved_lease_not_released(self):
        l = lease("L1")
        rows = sp.idle_releases(NOW + 10000, [l], sp.SupplyState())
        self.assertFalse(rows[0]["release"], "未观察空闲起点不得直接释放")

    def test_cancel_warm_when_weighted_reserves_cover_floor(self):
        l = lease("W1", role=rot.ROLE_WARM, status=rot.STARTING)
        rows = sp.warm_cancellations(
            NOW, [l], reserves={"kaggle": 2}, serviceable=1, floor=3
        )
        self.assertEqual(len(rows), 1)
        self.assertTrue(rows[0]["cancel"])

    def test_cancel_warm_not_covered_after_weight(self):
        l = lease("W1", role=rot.ROLE_WARM)
        rows = sp.warm_cancellations(
            NOW,
            [l],
            reserves={"kaggle": 2},
            reserve_survival={"kaggle": 0.5},
            serviceable=1,
            floor=3,
        )
        self.assertEqual(rows, [], "加权后仅 1 条，不够覆盖缺口 2")

    def test_cancel_warm_guard_blocks_in_flight(self):
        l = lease("W1", role=rot.ROLE_WARM, status=rot.STARTING)
        rows = sp.warm_cancellations(
            NOW,
            [l],
            reserves={"kaggle": 2},
            serviceable=1,
            floor=3,
            sessions={"W1": 1},
        )
        self.assertFalse(rows[0]["cancel"])
        self.assertTrue(rows[0]["blockers"])


class TestReplayCompare(unittest.TestCase):
    BASE = {
        "ticks": 100,
        "serviceable_ticks": 50,
        "ratio": 0.5,
        "min_serviceable": 1,
        "max_serviceable": 3,
        "avg_successor_latency_s": 100.0,
        "p95_successor_latency_s": 200.0,
        "creates": 10,
        "deaths_seen": 5,
    }

    def test_better_ratio(self):
        cand = dict(self.BASE, ratio=0.6, serviceable_ticks=60)
        out = sp.replay_compare(self.BASE, cand, target=3)
        self.assertEqual(out["verdict"], "better")
        self.assertAlmostEqual(out["delta"]["ratio"], 0.1)
        self.assertEqual(out["target"], 3)

    def test_worse_ratio(self):
        out = sp.replay_compare(self.BASE, dict(self.BASE, ratio=0.4))
        self.assertEqual(out["verdict"], "worse")

    def test_equal_ratio_then_latency(self):
        faster = dict(self.BASE, p95_successor_latency_s=150.0)
        self.assertEqual(sp.replay_compare(self.BASE, faster)["verdict"], "better")
        same = dict(self.BASE)
        self.assertEqual(sp.replay_compare(self.BASE, same)["verdict"], "equal")

    def test_accepts_objects(self):
        base = SimpleNamespace(**self.BASE)
        cand = SimpleNamespace(**dict(self.BASE, ratio=0.7))
        self.assertEqual(sp.replay_compare(base, cand)["verdict"], "better")


if __name__ == "__main__":
    unittest.main()
