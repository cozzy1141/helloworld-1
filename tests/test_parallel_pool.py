#!/usr/bin/env python3
"""Colab 并行池策略层的确定性测试：注入时钟、无 sleep、无网络。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import colab_proxy as cp  # noqa: E402
import parallel_pool as pp  # noqa: E402


def hot(load: float = 5.0) -> dict:
    return {"load1": load, "cpu": 1.0, "sessions": 2, "max_sessions": 10, "source": "health"}


def idle(load: float = 0.5) -> dict:
    return {"load1": load, "cpu": 1.0, "sessions": 1, "max_sessions": 10, "source": "health"}


class ParallelPoolTest(unittest.TestCase):
    def test_disabled_by_default_is_noop(self) -> None:
        pool = pp.ParallelPool(target="colab-a")
        d = pool.tick(100.0, {"colab-b": hot()})
        self.assertEqual(d.actions, [])
        self.assertEqual(d.control["version"], 1)
        self.assertEqual(d.control["target"], "colab-a")
        self.assertEqual(d.control["generation"], 1)
        self.assertEqual(pool.status()["generation"], 1)

    def test_load_per_cpu_and_weight_math(self) -> None:
        self.assertAlmostEqual(pp.load_per_cpu({"load1": 7.0, "cpu": 2.0}), 3.5)
        self.assertAlmostEqual(pp.load_per_cpu({"load_per_cpu": 2.0}), 2.0)
        for bad in ({}, {"load1": 1}, {"load1": -1, "cpu": 1}, {"load1": 1, "cpu": 0}):
            self.assertIsNone(pp.load_per_cpu(bad))
        w, detail = pp.balance_weight(hot(5.0))
        # free=10-2=8, ratio=5 -> 8/6=1.333，落在 [0.1, 10] 内不钳位。
        self.assertAlmostEqual(w, 8.0 / 6.0)
        self.assertIn("load_per_cpu", detail)

    def test_balance_weight_clamps_and_unavailable(self) -> None:
        # free=10, ratio=0 -> 10 -> clamp 10
        w10, _ = pp.balance_weight({"load1": 0, "cpu": 1, "free_sessions": 10, "source": "health"})
        self.assertAlmostEqual(w10, pp.WEIGHT_MAX)
        # free=0, ratio=99 -> 0 -> clamp 0.1
        w01, _ = pp.balance_weight({"load1": 99, "cpu": 1, "free_sessions": 0, "source": "health"})
        self.assertAlmostEqual(w01, pp.WEIGHT_MIN)
        wdown, detail = pp.balance_weight({"unreachable": True, "load1": 1, "cpu": 1})
        self.assertEqual(wdown, 0.0)
        self.assertEqual(detail["reason"], "unavailable")

    def test_hysteresis_open_after_ticks(self) -> None:
        cfg = pp.ParallelPoolConfig(
            enabled=True, max_extra=1, scale_out_ticks=2, scale_in_seconds=30.0
        )
        pool = pp.ParallelPool(cfg, target="colab-a")
        first = pool.tick(0.0, {"colab-b": hot()})
        self.assertEqual(first.actions, [])
        self.assertEqual(pool.status()["hot_ticks"]["colab-b"], 1)
        second = pool.tick(1.0, {"colab-b": hot()})
        self.assertEqual([a["action"] for a in second.actions], ["open"])
        self.assertEqual(second.actions[0]["backend"], "colab-b")
        self.assertIn("colab-b", second.control["targets"])
        self.assertEqual(second.control["target"], "colab-a")
        self.assertEqual(second.control["mode"], "balance")

    def test_close_after_low_dwell_and_remove_target(self) -> None:
        cfg = pp.ParallelPoolConfig(enabled=True, max_extra=2, scale_out_ticks=1, scale_in_seconds=10.0)
        pool = pp.ParallelPool(cfg, target="colab-a")
        # 轮转 target 的负载快照由控制面单独提供；这里一并注入，避免权重全 0。
        base = {"colab-a": idle()}
        opened = pool.tick(0.0, {"colab-b": hot(), **base})
        self.assertEqual([a["action"] for a in opened.actions], ["open"])
        gen_opened = opened.control["generation"]
        # 低负载刚开始：迟滞未到，不关。
        pool.tick(1.0, {"colab-b": idle(), **base})
        self.assertEqual(pool.tick(5.0, {"colab-b": idle(), **base}).actions, [])
        closed = pool.tick(11.0, {"colab-b": idle(), **base})
        self.assertEqual([a["action"] for a in closed.actions], ["close"])
        self.assertNotIn("colab-b", closed.control["targets"])
        self.assertGreater(closed.control["generation"], gen_opened)

    def test_unknown_load_does_not_close_by_default(self) -> None:
        cfg = pp.ParallelPoolConfig(enabled=True, max_extra=1, scale_out_ticks=1, scale_in_seconds=1.0)
        pool = pp.ParallelPool(cfg, target="colab-a")
        pool.tick(0.0, {"colab-b": hot()})
        bad = {"load1": "x", "cpu": 0, "source": "health"}
        for t in (1.0, 2.0, 100.0):
            self.assertEqual(pool.tick(t, {"colab-b": bad}).actions, [])
        self.assertIn("colab-b", pool.status()["pool"])

    def test_all_zero_weights_keeps_last_control(self) -> None:
        cfg = pp.ParallelPoolConfig(enabled=True, max_extra=1, scale_out_ticks=1, scale_in_seconds=1.0)
        pool = pp.ParallelPool(cfg, target="colab-a")
        good = pool.tick(0.0, {"colab-a": hot(), "colab-b": hot()})
        self.assertIsNotNone(good.control)
        stale = pool.tick(
            1.0,
            {
                "colab-a": {"unreachable": True, "source": "proxy"},
                "colab-b": {"unreachable": True, "source": "proxy"},
            },
        )
        self.assertIsNone(stale.control, "全 0 权重必须拒绝写入，保持上一版 control")
        self.assertEqual(stale.generation, pool.generation)

    def test_generation_stable_when_weights_unchanged(self) -> None:
        cfg = pp.ParallelPoolConfig(enabled=True, max_extra=0, scale_out_ticks=1)
        pool = pp.ParallelPool(cfg, target="colab-a")
        a = pool.tick(0.0, {"colab-a": idle()})
        b = pool.tick(1.0, {"colab-a": idle()})
        self.assertEqual(a.control["generation"], b.control["generation"])
        self.assertEqual(a.control["weights"], b.control["weights"])

    def test_control_is_accepted_by_colab_proxy_parser(self) -> None:
        # 生成的 control v2 必须能被 colab-proxy 的 _parse_balance 直接消费。
        entries = {"colab-a": idle(), "colab-b": hot()}
        control, _ = pp.build_balance_control(entries, generation=9, target="colab-a")
        proxy = cp.ColabProxy(
            "127.0.0.1",
            0,
            {
                "colab-a": cp.Upstream("colab-a", "127.0.0.1", 19002),
                "colab-b": cp.Upstream("colab-b", "127.0.0.1", 19003),
            },
            "/tmp/parallel-pool-control.json",
            "/tmp/parallel-pool-status.json",
        )
        plan = proxy._parse_balance(control)
        self.assertIsNotNone(plan)
        assert plan is not None
        self.assertEqual(plan.mode, "balance")
        self.assertEqual(plan.targets, ["colab-a", "colab-b"])
        self.assertEqual(plan.active, ["colab-a", "colab-b"])

    def test_status_has_no_secrets(self) -> None:
        cfg = pp.ParallelPoolConfig(enabled=True, max_extra=1, scale_out_ticks=1)
        pool = pp.ParallelPool(cfg, target="colab-a")
        pool.tick(0.0, {"colab-b": hot()})
        blob = repr(pool.status())
        for token in ("token", "password", "secret", "authorization"):
            self.assertNotIn(token, blob.lower())


if __name__ == "__main__":
    unittest.main()
