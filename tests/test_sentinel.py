#!/usr/bin/env python3
"""Sentinel 槽接线：全离线单测（不触网、不激活任何真实哨兵）。

覆盖：泛化标记 {"leases":{id:{provider,slot,mode,since}}} 与旧 lease_id 兼容、
空标记=现行为、Kaggle 槽 2 默认哨兵（max_concurrent>=3、busy/idle 代际轮换、
expires=start+13h 无 drain、接班只在 lost 后）、ModelScope 记录模式（接班关）、
Colab 哨兵账号排空豁免+标记、停止计数 n>=20/层或 14 天、pi_version/regime 事件。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import sentinel as sn  # noqa: E402

T0 = 1_800_000_000.0


def _write_json(path: Path, doc) -> Path:
    path.write_text(json.dumps(doc))
    return path


# --- 标记泛化与空标记=现行为 -------------------------------------------------


def test_missing_marker_file_is_empty_leases(tmp_path):
    assert sn.load_marker(tmp_path / "nope.json") == {"leases": {}}


def test_empty_and_blank_docs_normalize_to_empty(tmp_path):
    for doc in ({}, {"leases": {}}, {"leases": {"x": "not-a-dict"}}):
        p = _write_json(tmp_path / "m.json", doc)
        assert sn.load_marker(p) == {"leases": {}}


def test_empty_marker_means_current_behavior(tmp_path):
    p = _write_json(tmp_path / "m.json", {"leases": {}})
    marker = sn.load_marker(p)
    rec = {"id": "abc", "provider": "kaggle", "status": "active", "expires_at": 111}
    assert sn.is_sentinel(rec, marker) is False
    out = sn.apply_policy(dict(rec))
    assert out == rec  # 未标记哨兵：记录原样返回，无任何策略字段


def test_legacy_single_lease_id_marker_compat(tmp_path):
    doc = {"lease_id": "L1", "provider": "kaggle", "slot": 2, "mode": "idle", "since": 42}
    p = _write_json(tmp_path / "m.json", doc)
    marker = sn.load_marker(p)
    assert "lease_id" not in marker
    assert marker["leases"]["L1"] == {
        "provider": "kaggle",
        "slot": 2,
        "mode": "idle",
        "since": 42.0,
    }
    assert sn.marker_lease(marker, "L1")["mode"] == "idle"
    assert sn.is_sentinel({"id": "L1"}, marker) is True


def test_legacy_minimal_marker_defaults(tmp_path):
    p = _write_json(tmp_path / "m.json", {"lease_id": "L2"})
    row = sn.marker_lease(sn.load_marker(p), "L2")
    assert row == {"provider": "kaggle", "slot": 0, "mode": "busy", "since": 0.0}


def test_v2_marker_passthrough_and_bad_rows_dropped(tmp_path):
    doc = {"leases": {"a": {"provider": "kaggle", "slot": 2, "mode": "busy", "since": 1},
                      "b": 7, "": {"provider": "x"}}}
    marker = sn.load_marker(_write_json(tmp_path / "m.json", doc))
    assert set(marker["leases"]) == {"a"}
    assert marker["leases"]["a"]["slot"] == 2


# --- Kaggle 槽 2 默认哨兵 ------------------------------------------------------


def test_sentinel_slot_defaults_to_2_when_max_concurrent_ge_3():
    assert sn.sentinel_slot(1) is None
    assert sn.sentinel_slot(2) is None
    assert sn.sentinel_slot(3) == 2
    assert sn.sentinel_slot(5) == 2
    assert sn.sentinel_slot(5, enabled=False) is None
    assert sn.sentinel_slot(5, configured_slot=0) == 0


def test_generation_mode_rotates_busy_idle():
    assert [sn.generation_mode(g) for g in range(6)] == [
        "busy", "idle", "busy", "idle", "busy", "idle",
    ]
    assert sn.generation_mode(1, busy_on_even=False) == "busy"
    assert sn.kaggle_sentinel_mode({"generation": 3}) == "idle"
    assert sn.kaggle_sentinel_mode({"generation": 4}) == "busy"


def test_kaggle_sentinel_policy_expires_start_plus_13h_no_drain():
    rec = {"id": "k1", "provider": "kaggle", "sentinel": True, "started": T0}
    out = sn.apply_policy(rec, now=T0)
    assert out["expires_at"] == int(T0 + 13 * 3600)
    assert out["drain_at"] == out["expires_at"]  # 无独立 drain 窗口
    assert out["skip_drain"] is True
    assert out["skip_successor_preopen"] is True
    assert out["sentinel"] is True


def test_non_kaggle_policy_keeps_existing_expiry():
    rec = {"id": "m1", "provider": "modelscope", "sentinel": True,
           "started": T0, "expires_at": int(T0 + 3600)}
    out = sn.apply_policy(rec, now=T0)
    assert out["expires_at"] == int(T0 + 3600)
    assert out["skip_drain"] is True  # 记录模式同样不排空


# --- 接班只在 lost 后 / ModelScope 记录模式 ------------------------------------


def test_takeover_only_after_lost():
    base = {"id": "k1", "provider": "kaggle", "sentinel": True}
    for status in ("starting", "active", "stopped", "draining"):
        assert sn.takeover_allowed({**base, "status": status}) is False
    assert sn.takeover_allowed({**base, "status": "lost"}) is True
    assert sn.takeover_allowed({**base, "status": "LOST"}) is True
    assert sn.takeover_allowed({"id": "k1", "provider": "kaggle", "status": "lost"}) is False


def test_takeover_via_marker_without_flag():
    marker = {"leases": {"k9": {"provider": "kaggle", "slot": 2, "mode": "busy", "since": 1}}}
    assert sn.takeover_allowed({"id": "k9", "status": "lost"}, marker) is True
    assert sn.takeover_allowed({"id": "k9", "status": "active"}, marker) is False


def test_modelscope_record_mode_never_takes_over():
    assert sn.provider_mode("modelscope") == "record"
    assert sn.provider_mode("kaggle") == "sentinel"
    rec = {"id": "m1", "provider": "modelscope", "sentinel": True, "status": "lost"}
    assert sn.takeover_allowed(rec) is False


def test_simulated_tick_sequence_takeover_and_record_mode():
    marker = {"leases": {
        "k1": {"provider": "kaggle", "slot": 2, "mode": "busy", "since": T0},
        "m1": {"provider": "modelscope", "slot": 0, "mode": "busy", "since": T0},
    }}
    kaggle = {"id": "k1", "provider": "kaggle", "status": "active"}
    ms = {"id": "m1", "provider": "modelscope", "status": "active"}
    for tick in range(3):  # 活跃 tick：一律不接班
        kaggle["status"], ms["status"] = "active", "active"
        assert sn.takeover_allowed(kaggle, marker) is False
        assert sn.takeover_allowed(ms, marker) is False
        tick += 1
    kaggle["status"] = "lost"  # lost tick：kaggle 接班，modelscope 仍关
    ms["status"] = "lost"
    assert sn.takeover_allowed(kaggle, marker) is True
    assert sn.takeover_allowed(ms, marker) is False


# --- Colab 哨兵账号排空豁免 + 标记 --------------------------------------------


def test_colab_sentinel_accounts_exempt_and_marked():
    assert sn.colab_sentinel_account("cozzy1147") is True
    assert sn.colab_sentinel_account("cozzy1180") is True
    assert sn.colab_sentinel_account("cozzy1141") is False
    assert sn.colab_sentinel_account("x", accounts=["x"]) is True
    rec = {"id": "c1", "provider": "colab", "account": "cozzy1147"}
    assert sn.drain_exempt(rec) is True
    out = sn.mark_colab_sentinel(rec)
    assert out["sentinel"] is True and out["skip_drain"] is True
    assert out["sentinel_account"] == "cozzy1147"
    assert sn.drain_exempt({"provider": "colab", "account": "cozzy1141"}) is False
    assert sn.drain_exempt({"provider": "kaggle", "account": "cozzy1147"}) is False
    plain = {"id": "c2", "provider": "colab", "account": "cozzy1141"}
    assert sn.mark_colab_sentinel(plain) == plain  # 非哨兵账号不标记


# --- 停止计数：n>=20/层 或 14 天 -------------------------------------------------


def _survival_log(path: Path, rows: list[dict]) -> Path:
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    return path


def test_survival_death_count_per_provider_mode_layer(tmp_path):
    rows = (
        [{"provider": "kaggle", "mode": "busy", "event": "death"} for _ in range(20)]
        + [{"provider": "kaggle", "mode": "idle", "event": "lost"} for _ in range(5)]
        + [{"provider": "modelscope", "mode": "busy", "event": "lost"} for _ in range(7)]
        + [{"provider": "kaggle", "mode": "busy", "event": "tick"}]
        + ["not-json", {"provider": "kaggle", "mode": "busy", "dead": True}]
    )
    log = _survival_log(tmp_path / "survival.jsonl", rows)
    assert sn.survival_death_count(log, "kaggle", "busy") == 21  # 20 death + dead:true
    assert sn.survival_death_count(log, "kaggle", "idle") == 5
    assert sn.survival_death_count(log, "modelscope", "busy") == 7
    assert sn.survival_death_count(tmp_path / "missing.jsonl", "kaggle", "busy") == 0


def test_disabled_reason_death_limit_and_14_days(tmp_path):
    rec = {"id": "k1", "sentinel_since": T0}
    assert sn.disabled_reason(rec, T0 + 1, death_count=20) == f"death_count>={sn.SENTINEL_DEATH_LIMIT}"
    assert sn.disabled_reason(rec, T0 + 1, death_count=19) == ""
    assert sn.disabled_reason(rec, T0 + sn.SENTINEL_MAX_AGE_S, death_count=0) == "enabled_for_14_days"
    assert sn.disabled_reason(rec, T0 + sn.SENTINEL_MAX_AGE_S - 1, death_count=0) == ""
    assert sn.should_disable(rec, T0 + 1, death_count=20) is True
    assert sn.should_disable(rec, T0 + 1, death_count=19) is False


# --- pi_version 与 regime 事件记录 ----------------------------------------------


def test_record_event_writes_jsonl_with_pi_version_and_regime(tmp_path, monkeypatch):
    monkeypatch.setenv(sn.PI_VERSION_ENV, "pi-9.9.9-test")
    log = tmp_path / "events.jsonl"
    row = sn.regime_event(log, "h1", provider="kaggle", lease_id="k1", mode="busy", now=T0)
    assert row["event"] == "regime" and row["regime"] == "h1"
    assert row["pi_version"] == "pi-9.9.9-test" and row["ts"] == int(T0)
    back = json.loads(log.read_text().splitlines()[0])
    assert back == row
    assert sn.detect_pi_version() == "pi-9.9.9-test"


def test_record_event_without_path_returns_row_only(monkeypatch):
    monkeypatch.delenv(sn.PI_VERSION_ENV, raising=False)
    monkeypatch.delenv("COLAB_LAB_PI_VERSION", raising=False)
    row = sn.record_event(None, event="tick", provider="kaggle")
    assert row["event"] == "tick" and "pi_version" in row
