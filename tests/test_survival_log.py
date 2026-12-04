#!/usr/bin/env python3
"""SNT1 生存日志：schema 校验、写入器幂等/fsync/截断容忍、fold、sessions join、三源钩子。"""

from __future__ import annotations

import json
import sys
import threading
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import survival_log as sl  # noqa: E402

T0 = 1_800_000_000.0


@pytest.fixture()
def log_path(tmp_path):
    return tmp_path / "survival-events.jsonl"


def test_event_schema_validate():
    good = {"ts": T0, "ts_iso": "x", "provider": "kaggle", "account": "a",
            "lease_id": "L1", "seq": 1, "event": "active", "data": {}}
    assert sl.validate_event(good) == []
    bad = dict(good)
    del bad["seq"]
    bad["provider"] = "nope"
    errs = sl.validate_event(bad)
    assert "missing:seq" in errs and any(e.startswith("bad_provider") for e in errs)


def test_write_read_roundtrip_and_schema(log_path):
    log = sl.SurvivalEventLog(log_path)
    assert log.append("kaggle", "acct", "L1", sl.EVENT_REGISTER_START, {"ref": "r"}, ts=T0)
    assert log.append("kaggle", "acct", "L1", sl.EVENT_ACTIVE, {}, ts=T0 + 5)
    evs = log.events("L1")
    assert [e["seq"] for e in evs] == [1, 2]
    assert all(sl.validate_event(e) == [] for e in evs)
    assert log.events("OTHER") == []
    assert log.lease_ids() == ["L1"]


def test_idempotent_lease_seq(log_path):
    log = sl.SurvivalEventLog(log_path)
    assert log.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0, seq=3) is True
    assert log.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0, seq=3) is False
    assert log.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0, seq=2) is False
    assert log.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0, seq=4) is True
    assert log.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0) is True  # auto seq=5
    assert len(log.events("L1")) == 3
    # 重开后幂等仍成立（索引从文件恢复）
    log2 = sl.SurvivalEventLog(log_path)
    assert log2.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0, seq=5) is False
    assert len(log2.events("L1")) == 3
