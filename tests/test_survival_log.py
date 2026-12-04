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


def test_truncated_tail_tolerated_and_repaired(log_path):
    log = sl.SurvivalEventLog(log_path)
    log.append("kaggle", "a", "L1", sl.EVENT_REGISTER_START, ts=T0)
    log.append("kaggle", "a", "L1", sl.EVENT_ACTIVE, ts=T0 + 1)
    with open(log_path, "ab") as fh:
        fh.write(b'{"ts": 99, "lease_id": "L1", "seq": 3, "ev')  # 截断尾行
    log2 = sl.SurvivalEventLog(log_path)
    assert [e["seq"] for e in log2.events("L1")] == [1, 2]
    assert log2.append("kaggle", "a", "L1", sl.EVENT_ALIVE, ts=T0 + 2) is True
    log3 = sl.SurvivalEventLog(log_path)
    assert [e["seq"] for e in log3.events("L1")] == [1, 2, 3]
    # 完整但缺换行的尾行：补换行而不是丢弃
    with open(log_path, "ab") as fh:
        fh.write(json.dumps({"ts": T0 + 3, "ts_iso": "x", "provider": "kaggle", "account": "a",
                             "lease_id": "L1", "seq": 4, "event": "alive", "data": {}}).encode())
    log4 = sl.SurvivalEventLog(log_path)
    assert [e["seq"] for e in log4.events("L1")] == [1, 2, 3, 4]


def test_missing_and_empty_file(log_path):
    log = sl.SurvivalEventLog(log_path)
    assert log.events() == [] and log.lease_ids() == [] and log.fold("NOPE") is not None
    log_path.write_text("")
    assert sl.SurvivalEventLog(log_path).events() == []


def test_concurrent_append_unique_seq(log_path):
    log = sl.SurvivalEventLog(log_path)
    def worker(n):
        for i in range(50):
            assert log.append("modelscope", "a", "L1", sl.EVENT_ALIVE, ts=T0 + i)
    threads = [threading.Thread(target=worker, args=(n,)) for n in range(4)]
    for t in threads: t.start()
    for t in threads: t.join()
    seqs = sorted(e["seq"] for e in log.events("L1"))
    assert seqs == list(range(1, 201))


def test_record_never_raises(log_path):
    assert sl.record("kaggle", "a", "L1", sl.EVENT_ACTIVE, path=log_path, ts=T0) is True
    # 父路径是普通文件 → mkdir/open 必然失败，record 必须吞掉异常返回 False
    blocker = log_path.parent / "blocker"
    blocker.write_text("x")
    assert sl.record("kaggle", "a", "L2", sl.EVENT_ACTIVE, path=blocker / "f.jsonl") is False
