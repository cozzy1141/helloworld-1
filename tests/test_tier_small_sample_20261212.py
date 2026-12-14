#!/usr/bin/env python3
"""小样本档位 + T4 兜底认领的离线测试（TIER-SMALL-SAMPLE-FIX-20261212）。

背景（2026-12-12 现场）：9 个 Colab 账号里 6 个样本 ``n=0``/``n=2`` 被钉死 T4，
T4 又不接班/不扩容 → 没数据不运行、不运行永远没数据（冷启动死循环）；11:13
唯一非 T4 账号掉线后池子 1→0。

覆盖：
* n=0 / n=2 的小样本 T4 不算“真 T4”：不写进档位（T3 等效）、有资格、有 probe 标记；
* 样本足够（n>=3）或文件里没有样本数时，T4 钉死语义保持不变；
* 可服务租约 < min_serving（尤其 =0）时 T4 兜底认领/扩容（池不空转）；
* 池达到 min_serving 时不无谓用 T4 扩容，仍优先非 T4。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import rotation as rot  # noqa: E402
import survival_tiers  # noqa: E402

NOW = 1_000_000.0
HOUR = 3600.0


def acc(slug: str, backend: str, **kw) -> rot.AccountView:
    kw.setdefault("budget", rot.Budget(max_hours_24h=8.0, max_hours_7d=40.0))
    return rot.AccountView(slug=slug, backend=backend, **kw)


def cfg(**kw) -> rot.RotationConfig:
    kw.setdefault("enabled", True)
    kw.setdefault("proactive_reclaim", True)
    kw.setdefault("lead_s", 900.0)
    return rot.RotationConfig(**kw)


def cfg_pool(**kw) -> rot.RotationConfig:
    pool_kw = kw.pop("pool", {})
    pool_kw.setdefault("enabled", True)
    return cfg(pool=rot.PoolConfig(**pool_kw), **kw)


def view_from_snapshot(
    snap: survival_tiers.TierSnapshot, slug: str, backend: str, **kw
) -> rot.AccountView:
    """按控制面 ``_account_views`` 的口径造视图（档位 + 样本数 + 探针标记）。"""
    return acc(
        slug,
        backend,
        tier=snap.tier_for(slug, backend),
        tier_samples=snap.sample_for(slug, backend),
        probe_eligible=snap.is_small_sample(slug, backend),
        **kw,
    )


def load(payload: dict) -> survival_tiers.TierSnapshot:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "survival-tiers.json"
        path.write_text(json.dumps(payload), encoding="utf-8")
        return survival_tiers.load_tiers(path, now=NOW)


def lease(
    lid: str,
    account: str,
    name: str,
    *,
    status: str = rot.ACTIVE,
    role: str = rot.ROLE_ACTIVE,
    **kw,
) -> rot.LeaseView:
    kw.setdefault("created", NOW - 10)
    kw.setdefault("started", NOW - 10)
    kw.setdefault("expires_at", NOW + 20000)
    return rot.LeaseView(id=lid, account=account, name=name, status=status, role=role, **kw)


class SmallSampleSnapshotTest(unittest.TestCase):
    def test_zero_sample_t4_is_not_pinned(self):
        snap = load(
            {
                "updated_at": NOW,
                "tiers": {"cozzy1141": {"tier": "T4", "n": 0}},
            }
        )
        self.assertEqual(snap.reason, "ok")
        self.assertEqual(snap.tier_for("cozzy1141"), "", "n=0 不得钉死 T4")
        self.assertTrue(snap.is_small_sample("cozzy1141"))
        self.assertEqual(snap.small_sample, {"cozzy1141": "T4"})
        self.assertEqual(snap.sample_for("cozzy1141"), 0)

    def test_two_sample_t4_is_not_pinned(self):
        snap = load({"updated_at": NOW, "tiers": {"cozzy1147": {"tier": "T4", "samples": 2}}})
        self.assertEqual(snap.tier_for("cozzy1147"), "")
        self.assertTrue(snap.is_small_sample("cozzy1147"))

    def test_measured_t4_stays_pinned(self):
        snap = load({"updated_at": NOW, "tiers": {"primary": {"tier": "T4", "n": 88}}})
        self.assertEqual(snap.tier_for("primary"), "T4")
        self.assertFalse(snap.is_small_sample("primary"))
        self.assertEqual(snap.small_sample, {})

    def test_threshold_boundary_is_min_tier_sample_n(self):
        payload = {
            "updated_at": NOW,
            "tiers": {
                "at": {"tier": "T4", "n": survival_tiers.MIN_TIER_SAMPLE_N},
                "below": {"tier": "T4", "n": survival_tiers.MIN_TIER_SAMPLE_N - 1},
            },
        }
        snap = load(payload)
        self.assertEqual(snap.tier_for("at"), "T4", "样本达到阈值时档位可信")
        self.assertEqual(snap.tier_for("below"), "")

    def test_explicit_probe_eligible_demotes_t4(self):
        snap = load({"updated_at": NOW, "tiers": {"cozzy1174": {"tier": "T4", "probe_eligible": True}}})
        self.assertEqual(snap.tier_for("cozzy1174"), "")
        self.assertTrue(snap.is_small_sample("cozzy1174"))

    def test_sample_aliases_are_understood(self):
        snap = load(
            {
                "updated_at": NOW,
                "tiers": [
                    {"slug": "a", "tier": "T4", "deaths": 1},
                    {"slug": "b", "tier": "T4", "events": 0},
                    {"slug": "c", "tier": "T4", "observations": 2},
                ],
            }
        )
        for slug in ("a", "b", "c"):
            self.assertEqual(snap.tier_for(slug), "", slug)
            self.assertTrue(snap.is_small_sample(slug), slug)

    def test_without_sample_counts_t4_stays_pinned(self):
        # 生成器没写样本数时无法判断，T4 语义保持不变；此时靠 rotation 的
        # “低于 min_serving 时 T4 兜底”防止池子空转（生成器侧配套改造见报告）。
        snap = load({"updated_at": NOW, "tiers": {"primary": "T4", "cozzy1141": "T4"}})
        self.assertEqual(snap.tier_for("primary"), "T4")
        self.assertFalse(snap.is_small_sample("primary"))
        self.assertEqual(snap.samples, {})

    def test_small_sample_does_not_touch_non_t4_tiers(self):
        snap = load(
            {
                "updated_at": NOW,
                "tiers": {"x": {"tier": "T1", "n": 0}, "y": {"tier": "T3", "n": 1}},
            }
        )
        self.assertEqual(snap.tier_for("x"), "T1")
        self.assertEqual(snap.tier_for("y"), "T3")


class SmallSampleEligibilityTest(unittest.TestCase):
    def test_zero_sample_account_is_eligible(self):
        snap = load({"updated_at": NOW, "tiers": {"cozzy1141": {"tier": "T4", "n": 0}}})
        views = [view_from_snapshot(snap, "cozzy1141", "colab-a")]
        chosen, rows = rot.pick_account(NOW, cfg(), views, [])
        self.assertIsNotNone(chosen, "n=0 账号必须有资格运行，否则永远攒不到样本")
        self.assertEqual(chosen.slug, "cozzy1141")
        self.assertTrue(rows[0]["ok"])
        self.assertTrue(rows[0]["probe_eligible"])
        self.assertEqual(rows[0]["tier_samples"], 0)
        self.assertNotEqual(rows[0].get("blocked_by"), "tier")
        self.assertEqual(rows[0]["reason"], rot.TIER_PROBE_REASON)

    def test_probe_eligible_account_bypasses_t4_gate(self):
        # 双保险：即使上游仍把 tier 写成 T4，只要标了 probe_eligible 就不门控。
        views = [acc("a", "colab-a", tier="T4", probe_eligible=True, tier_samples=2)]
        chosen, rows = rot.pick_account(NOW, cfg(), views, [])
        self.assertIsNotNone(chosen)
        self.assertTrue(rows[0]["ok"])

    def test_real_t4_stays_gated_when_pool_healthy(self):
        views = [acc("a", "colab-a", tier="T4", tier_samples=88)]
        chosen, rows = rot.pick_account(NOW, cfg(), views, [])
        self.assertIsNone(chosen)
        self.assertEqual(rows[0]["blocked_by"], "tier")

    def test_small_sample_ranks_after_measured_accounts(self):
        snap = load(
            {
                "updated_at": NOW,
                "tiers": {
                    "small": {"tier": "T4", "n": 0},
                    "real": {"tier": "T4", "n": 40},
                },
            }
        )
        views = [
            view_from_snapshot(snap, "small", "colab-a"),
            view_from_snapshot(snap, "real", "colab-b"),
        ]
        chosen = rot.pick_account(NOW, cfg(), views, [], allow_t4=True)[0]
        self.assertEqual(chosen.slug, "small", "小样本按未知档位（T3 等效）排在真 T4 之前")


class TierFallbackTest(unittest.TestCase):
    def test_fallback_allowed_only_below_min_serving(self):
        accounts = [acc("a", "colab-a", tier="T4"), acc("b", "colab-b", tier="T4")]
        c = cfg_pool(pool={"min_serving": 1})
        self.assertTrue(rot.tier_fallback_allowed(c, accounts, []), "池空（0 < 1）时必须兜底")
        serving = [lease("L1", "a", "colab-a")]
        self.assertFalse(rot.tier_fallback_allowed(c, accounts, serving))

    def test_fallback_false_without_accounts(self):
        self.assertFalse(rot.tier_fallback_allowed(cfg(), [], []))

    def test_pool_empty_bootstraps_with_t4(self):
        # 池空（0 < min_serving）→ T4 兜底 bootstrap，不让池子空转。
        accounts = [acc("a", "colab-a", tier="T4")]
        plan = rot.plan(NOW, cfg_pool(), accounts, [])
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual([(c.account, c.role) for c in creates], [("a", rot.ROLE_ACTIVE)])
        self.assertEqual(plan.reason, "bootstrap first lease")

    def test_pool_below_min_serving_tops_up_with_t4(self):
        # N=3 → floor=2；只有 1 条可服务租约 → 允许 T4 补 resident warm。
        accounts = [
            acc("a", "colab-a", tier="T1"),
            acc("b", "colab-b", tier="T4"),
            acc("c", "colab-c", tier="T4"),
        ]
        leases = [lease("L1", "a", "colab-a")]
        plan = rot.plan(NOW, cfg_pool(), accounts, leases)
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1)
        self.assertIn(creates[0].account, {"b", "c"})
        # warm=null 的发布口径：只报缺口/创建中，不得写死 “resident warm”。
        self.assertIn("min_serving unmet 1/2", plan.reason)
        self.assertIn("warm 创建中", plan.reason)
        self.assertNotIn("resident warm", plan.reason)

    def test_pool_at_min_serving_prefers_non_t4_and_skips_t4_expansion(self):
        # N=3 → floor=2，已有 active + warm READY（serving=2）；空闲的 T4 不该被
        # 拿来扩容，且挂了 active 时后继仍优先非 T4。
        accounts = [
            acc("a", "colab-a", tier="T1"),
            acc("b", "colab-b", tier="T1"),
            acc("c", "colab-c", tier="T4"),
        ]
        leases = [
            lease("L1", "a", "colab-a"),
            lease("L2", "b", "colab-b", role=rot.ROLE_WARM),
        ]
        self.assertFalse(rot.tier_fallback_allowed(cfg_pool(), accounts, leases))
        plan = rot.plan(NOW, cfg_pool(), accounts, leases)
        self.assertFalse(
            [a for a in plan.actions if isinstance(a, rot.CreateLease)],
            "池已达标时不得用 T4 无谓扩容",
        )
        self.assertEqual(plan.reason, "warm ready, active healthy")
        # 同 tick 的后继选号：两个非 T4 都在持租约（holding），空闲的只有 T4，
        # 池已到 min_serving → 不无谓拿 T4（后继等 active 真临期/掉线再说）。
        chosen = rot.pick_account(NOW, cfg_pool(), accounts, leases)[0]
        self.assertIsNone(chosen, "池已达标时 T4 不得被当作无谓扩容/接班人")

    def test_below_min_serving_still_prefers_non_t4(self):
        accounts = [
            acc("a", "colab-a", tier="T3", last_used=NOW - 3600),
            acc("b", "colab-b", tier="T4", last_used=0.0),
        ]
        chosen = rot.pick_account(NOW, cfg_pool(pool={"min_serving": 1}), accounts, [], allow_t4=True)[0]
        self.assertEqual(chosen.slug, "a", "档位偏好仍生效：T3 优于 T4")

    def test_candidate_row_marks_t4_fallback(self):
        accounts = [acc("a", "colab-a", tier="T4", tier_samples=40)]
        chosen, rows = rot.pick_account(NOW, cfg(), accounts, [], allow_t4=True)
        self.assertEqual(chosen.slug, "a")
        self.assertTrue(rows[0]["ok"])
        self.assertTrue(rows[0].get("tier_fallback"))
        self.assertEqual(rows[0]["reason"], rot.TIER_FALLBACK_REASON)


class Incident20261212Test(unittest.TestCase):
    """2026-12-12 现场复现：9 个账号全 T4（其中 6 个小样本）+ 池空。

    旧行为：T4 全部被档位门控 → 没有可用账号 → 池永远 0（没数据就不运行，
    不运行永远没数据）。新行为：首选**非真 T4**（小样本按未知档位；T2 优先），
    把池拉起。
    """

    SLUGS = {
        "primary": 88,
        "cozzy1178": 40,
        "cozzy1141": 0,
        "cozzy1147": 2,
        "cozzy1148": 0,
        "cozzy1149": 2,
        "cozzy1163": 0,
        "cozzy1174": 0,
    }

    def _retained(self):
        tiers = {slug: {"tier": "T4", "n": n} for slug, n in self.SLUGS.items()}
        tiers["cozzy1180"] = {"tier": "T2", "n": 6}
        snap = load({"updated_at": NOW, "tiers": tiers})
        views = [
            view_from_snapshot(snap, slug, f"colab-{i}")
            for i, slug in enumerate(sorted(tiers))
        ]
        return snap, views

    def test_small_samples_are_eligible_real_t4_is_not(self):
        _snap, views = self._retained()
        by_slug = {v.slug: v for v in views}
        for slug in ("cozzy1141", "cozzy1147", "cozzy1148", "cozzy1149", "cozzy1163", "cozzy1174"):
            self.assertEqual(by_slug[slug].tier, "", slug)
            self.assertTrue(by_slug[slug].probe_eligible, slug)
        self.assertEqual(by_slug["primary"].tier, "T4")
        self.assertEqual(by_slug["cozzy1178"].tier, "T4")

    def test_empty_pool_recovers_without_using_real_t4(self):
        _snap, views = self._retained()
        plan = rot.plan(NOW, cfg_pool(), views, [])
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1, "池空时必须能拉起一台")
        self.assertNotIn(creates[0].account, {"primary", "cozzy1178"}, "真 T4 不应优先进场")
        self.assertEqual(creates[0].role, rot.ROLE_ACTIVE)


class RealTiersFileContractTest(unittest.TestCase):
    """TIER-CONTRACT-20261212：控制面生成器**现行**文件格式（顶层 ``stats``）。

    2026-12-12 14:17 重算后的真实结构：``tiers`` 是扁平 ``slug -> "T3"``，
    样本数 ``n`` 在顶层 ``stats.<slug>.n``（小样本带 ``note: small-sample keep``，
    tier 保持 prev）。旧加载器只看条目内部字段，于是读到 ``samples={}``，
    4651 的小样本解除钉死完全没生效——本组用例锁定这个契约。
    """

    REAL_1417 = {
        "updated_at": NOW,
        "tiers": {
            "primary": "T4",
            "cozzy1178": "T4",
            "cozzy1180": "T4",
            "cozzy1141": "T3",
            "cozzy1147": "T3",
            "cozzy1148": "T3",
            "cozzy1149": "T3",
            "cozzy1163": "T3",
            "cozzy1174": "T3",
        },
        "stats": {
            "primary": {"n": 88, "note": "bootstrap failures, measured"},
            "cozzy1178": {"n": 40, "note": "bootstrap failures, measured"},
            "cozzy1180": {"n": 7, "note": "measured"},
            "cozzy1141": {"n": 1, "note": "small-sample keep"},
            "cozzy1147": {"n": 2, "note": "small-sample keep"},
            "cozzy1148": {"n": 0, "note": "small-sample keep"},
            "cozzy1149": {"n": 1, "note": "small-sample keep"},
            "cozzy1163": {"n": 0, "note": "small-sample keep"},
            "cozzy1174": {"n": 2, "note": "small-sample keep"},
        },
    }
    SMALL = ("cozzy1141", "cozzy1147", "cozzy1148", "cozzy1149", "cozzy1163", "cozzy1174")
    REAL_T4 = ("primary", "cozzy1178", "cozzy1180")

    def _payload(self, tiers: dict[str, str] | None = None) -> dict:
        payload = json.loads(json.dumps(self.REAL_1417))
        if tiers:
            payload["tiers"].update(tiers)
        return payload

    def test_top_level_stats_are_read(self):
        snap = load(self._payload())
        self.assertEqual(snap.reason, "ok")
        self.assertEqual(snap.sample_for("cozzy1148"), 0)
        self.assertEqual(snap.sample_for("cozzy1147"), 2)
        self.assertEqual(snap.sample_for("primary"), 88)
        for slug in self.SMALL:
            self.assertTrue(snap.is_small_sample(slug), slug)
        for slug in self.REAL_T4:
            self.assertFalse(snap.is_small_sample(slug), slug)

    def test_stats_aggregates_are_ignored(self):
        payload = self._payload()
        payload["stats"]["total"] = {"accounts": 9, "serviceable": 2}
        payload["stats"]["generated_in_ms"] = 12
        snap = load(payload)
        self.assertNotIn("total", snap.samples)
        self.assertNotIn("generated_in_ms", snap.samples)
        self.assertEqual(snap.sample_for("cozzy1141"), 1)

    def test_small_sample_t4_from_real_format_is_not_pinned(self):
        # 符合“generator 再写 T4”的情形：只要样本数在顶层 stats 里，
        # 小样本 T4 必须被解除钉死（否则 4651 的修复永远不触发）。
        payload = self._payload({slug: "T4" for slug in self.SMALL})
        snap = load(payload)
        for slug in self.SMALL:
            self.assertEqual(snap.tier_for(slug), "", slug)
            self.assertTrue(snap.is_small_sample(slug), slug)
            self.assertEqual(snap.small_sample[slug], "T4", slug)

    def test_real_t4_from_real_format_stays_gated(self):
        snap = load(self._payload())
        for slug in self.REAL_T4:
            self.assertEqual(snap.tier_for(slug), "T4", slug)
        views = [
            acc(slug, f"colab-{i}", tier=snap.tier_for(slug), tier_samples=snap.sample_for(slug))
            for i, slug in enumerate(self.REAL_T4)
        ]
        chosen, rows = rot.pick_account(NOW, cfg_pool(), views, [])
        self.assertIsNone(chosen, "真 T4（n 足够）池已达标时必须仍被门控")
        self.assertTrue(all(row["blocked_by"] == "tier" for row in rows))

    def test_real_format_pool_recovers_without_real_t4(self):
        snap = load(self._payload({slug: "T4" for slug in self.SMALL}))
        slugs = list(self.REAL_1417["tiers"])
        views = [view_from_snapshot(snap, slug, f"colab-{i}") for i, slug in enumerate(slugs)]
        plan = rot.plan(NOW, cfg_pool(), views, [])
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1, "池空时必须能拉起一台")
        self.assertIn(creates[0].account, set(self.SMALL), "应优先小样本（探针级），不用真 T4")
        probe_rows = [
            row for row in plan.candidates if row["slug"] == creates[0].account
        ]
        self.assertTrue(probe_rows and probe_rows[0]["probe_eligible"])

    def test_real_format_below_min_serving_still_falls_back_to_real_t4(self):
        # 只剩真 T4 可用且池低于 min_serving：仍必须兜底，不让池空转。
        snap = load(self._payload())
        views = [
            acc(slug, f"colab-{i}", tier=snap.tier_for(slug), tier_samples=snap.sample_for(slug))
            for i, slug in enumerate(self.REAL_T4)
        ]
        self.assertTrue(rot.tier_fallback_allowed(cfg_pool(), views, []))
        chosen, rows = rot.pick_account(NOW, cfg_pool(), views, [], allow_t4=True)
        self.assertIsNotNone(chosen, "池低于 min_serving 时真 T4 兜底仍生效")
        self.assertTrue(any(row.get("tier_fallback") for row in rows))

    def test_explicit_new_format_samples_and_probe_list(self):
        # 可选新契约：顶层 samples + probe_eligible 列表，tiers 仍是扁平字符串。
        snap = load(
            {
                "updated_at": NOW,
                "tiers": {"a": "T4", "b": "T4", "c": "T3"},
                "samples": {"a": 0, "b": 5, "c": 1},
                "probe_eligible": ["a"],
            }
        )
        self.assertEqual(snap.tier_for("a"), "")
        self.assertTrue(snap.is_small_sample("a"))
        self.assertEqual(snap.tier_for("b"), "T4", "n=5 达到阈值，仍是真 T4")
        self.assertFalse(snap.is_small_sample("b"))
        self.assertEqual(snap.tier_for("c"), "T3", "非 T4 档位不受小样本规则影响")

    def test_entry_level_count_wins_over_top_level(self):
        snap = load(
            {
                "updated_at": NOW,
                "tiers": {"a": {"tier": "T4", "n": 40}},
                "stats": {"a": {"n": 0, "note": "stale"}},
            }
        )
        self.assertEqual(snap.sample_for("a"), 40)
        self.assertEqual(snap.tier_for("a"), "T4")

    def test_stats_without_tiers_does_not_fabricate_probe_accounts(self):
        snap = load({"updated_at": NOW, "stats": {"a": {"n": 0}}})
        self.assertFalse(snap.available)
        self.assertEqual(snap.samples, {})
        self.assertFalse(snap.is_small_sample("a"))


if __name__ == "__main__":
    unittest.main()
