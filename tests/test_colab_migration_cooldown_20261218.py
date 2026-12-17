"""COLAB-MIGRATION-COOLDOWN-20261218

全候选冷却时给出按候选分级（tier/state/reason/left）的结构化原因；
冷却到期后走显式 half-open 探活，健康候选优先于探活候选；
默认不提前回收健康租约（no-reclaim）。
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "harness"))

import rotation as rot  # noqa: E402

NOW = 1_800_000_000.0


def acc(slug, backend, **kw):
    kw.setdefault("enabled", True)
    return rot.AccountView(slug=slug, backend=backend, **kw)


def cfg(**kw):
    kw.setdefault("enabled", True)
    kw.setdefault("proactive_reclaim", False)
    kw.setdefault("stagger_s", 0.0)
    return rot.RotationConfig(**kw)


def test_all_candidates_cooling_have_structured_tiered_reasons():
    short = acc("short", "colab-short", cooldown_until=NOW + 10, consecutive_failures=1)
    medium = acc("medium", "colab-medium", cooldown_until=NOW + 120, consecutive_failures=2)
    long = acc("long", "colab-long", cooldown_until=NOW + 3600, consecutive_failures=8)
    picked, rows = rot.pick_account(NOW, cfg(), [short, medium, long], [])
    assert picked is None
    by_slug = {row["slug"]: row for row in rows}
    for slug, tier in (("short", "short"), ("medium", "medium"), ("long", "long")):
        row = by_slug[slug]
        assert row["ok"] is False
        assert row["cooldown_state"] == "open"
        assert row["cooldown_tier"] == tier
        assert row["cooldown_reason"].startswith("consecutive_failures=")
        assert row["cooldown_left_s"] > 0
        assert any(
            item.startswith("cooldown:") and f"tier={tier}" in item
            and "state=open" in item and "reason=" in item
            for item in row["blockers"]
        ), row["blockers"]
        assert f"tier={tier}" in row["reason"]
    assert by_slug["long"]["cooldown_tier"] == "long"


def test_expired_cooldown_is_explicit_half_open_probe():
    probe = acc("probe", "colab-probe", cooldown_until=NOW - 1, consecutive_failures=2)
    picked, rows = rot.pick_account(NOW, cfg(), [probe], [])
    assert picked is not None and picked.slug == "probe"
    row = rows[0]
    assert row["ok"] is True
    assert row["cooldown_state"] == "half-open"
    assert row["half_open_probe"] is True
    assert row["cooldown_tier"] in ("short", "medium", "long")
    assert "半开探活" in row["reason"]
    assert "state=half-open" in row["reason"]
    assert "reason=consecutive_failures=2" in row["reason"]


def test_healthy_candidate_preferred_over_half_open_probe():
    probe = acc("probe", "colab-probe", cooldown_until=NOW - 1, consecutive_failures=1)
    healthy = acc("healthy", "colab-healthy")
    picked, rows = rot.pick_account(NOW, cfg(), [probe, healthy], [])
    assert picked is not None and picked.slug == "healthy"
    by_slug = {row["slug"]: row for row in rows}
    assert by_slug["healthy"]["cooldown_state"] == "none"
    assert by_slug["probe"]["half_open_probe"] is True
    assert by_slug["probe"]["ok"] is True


def test_default_does_not_reclaim_healthy_lease_early():
    lease = rot.LeaseView(
        id="L1",
        account="a",
        name="colab-a",
        status=rot.ACTIVE,
        role=rot.ROLE_ACTIVE,
        created=NOW - 10,
        started=NOW - 10,
        expires_at=NOW + 60,
    )
    assert rot._active_should_drain(lease, NOW, cfg()) is False
    plan = rot.plan(NOW, cfg(), [acc("a", "colab-a")], [lease])
    assert not any(isinstance(a, rot.MarkDraining) for a in plan.actions)
