"""stability 模块的离线自测：合成成交单，不碰网络、不跑 node。

这里测的是**口径**，不是 Pine 执行 —— 因为口径错了，检测结果就是假的：
* ``exit_bar`` 必须排他（否则截断重跑会把「平仓那根」误判成前视）；
* 未平仓成交必须一直占到最后一根（否则和 ``RunResult.position`` 对不上）；
* 窗口长度不同时，成交指纹要按「距末根偏移」比，不能按绝对下标比。
"""

import os
import sys

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from validate import stability as stab  # noqa: E402


def trade(entry_bar, exit_bar, size, **kw):
    d = {"entry_bar": entry_bar, "exit_bar": exit_bar, "size": size,
         "entry_time": None, "exit_time": None}
    d.update(kw)
    return d


def res(trades=(), open_trades=()):
    return type("R", (), {"trades": list(trades), "open_trades": list(open_trades),
                          "position": 0})()


# --------------------------------------------------------------------------
# position_series
# --------------------------------------------------------------------------
def test_exit_bar_is_exclusive():
    """第 3 根平仓 → 第 3 根结束时是空仓。"""
    pos = stab.position_series([trade(1, 3, 1)], [], 6)
    assert list(pos) == [0, 1, 1, 0, 0, 0]


def test_short_and_long_alternate():
    pos = stab.position_series([trade(0, 2, 1), trade(2, 5, -2)], [], 6)
    assert list(pos) == [1, 1, -1, -1, -1, 0]


def test_open_trade_runs_to_last_bar():
    """未平仓成交必须占到最后一根 —— 不然会跟 RunResult.position 打架。"""
    pos = stab.position_series([], [trade(4, None, 3)], 8)
    assert list(pos) == [0, 0, 0, 0, 1, 1, 1, 1]


def test_open_trade_overrides_closed_on_same_bar():
    pos = stab.position_series([trade(0, 5, 1)], [trade(5, None, -1)], 7)
    assert list(pos) == [1, 1, 1, 1, 1, -1, -1]


def test_clamps_out_of_range_bars():
    pos = stab.position_series([trade(-5, 999, 1)], [], 4)
    assert list(pos) == [1, 1, 1, 1]


def test_falls_back_to_time_when_bar_missing():
    times = np.array([0, 10, 20, 30])
    t = {"entry_bar": None, "exit_bar": None, "entry_time": 10, "exit_time": 30,
         "size": 1}
    pos = stab.position_series([t], [], 4, times)
    assert list(pos) == [0, 1, 1, 0]


def test_zero_or_missing_size_ignored():
    pos = stab.position_series([trade(1, 3, 0), {"entry_bar": 2, "exit_bar": 4}], [], 5)
    assert not pos.any()


def test_empty_input():
    assert list(stab.position_series([], [], 0)) == []
    assert list(stab.position_series([], [], 3)) == [0, 0, 0]


# --------------------------------------------------------------------------
# recent_signature
# --------------------------------------------------------------------------
def test_signature_uses_offset_from_end():
    """同一个「距末根 2 根进场」的成交，在 100 根和 300 根窗口里签名必须相同。"""
    a = res([trade(97, 99, 1)])
    b = res([trade(297, 299, 1)])
    assert stab.recent_signature(a, 100) == stab.recent_signature(b, 300)


def test_signature_drops_old_trades():
    a = res([trade(3, 10, 1), trade(95, 99, 1)])
    sig = stab.recent_signature(a, 100, tail=10)
    assert len(sig) == 1 and sig[0][0] == 4


def test_signature_marks_still_open_trade():
    a = res([], [trade(90, None, 1)])
    # 未平仓：持仓根数记 -1，末根仓位靠 position_series/position 看
    assert stab.recent_signature(a, 100) == [[9, -1, 1]]


# --------------------------------------------------------------------------
# 判定与汇总
# --------------------------------------------------------------------------
def test_summarise_treats_missing_as_none_not_zero():
    rows = [
        {"missing_file": True},
        {"lookahead": {"checked": 4, "violations": [{"bar": 1}]},
         "window": {"rows": {"300": {}}, "stable": False, "drift": ["300"]}},
        {"lookahead": {"checked": 4, "violations": []},
         "window": {"rows": {"300": {}}, "stable": True}},
    ]
    s = stab.summarise(rows)
    assert s["scripts"] == 3 and s["missing_file"] == 1
    assert s["lookahead_checked"] == 2 and s["lookahead_bad"] == 1
    assert s["window_tested"] == 2 and s["window_stable"] == 1
    assert s["drift_at"] == {"300": 1}


def test_sample_points_within_bounds_and_dedup():
    pts = stab._sample_points(1000, 6, min_warmup=50)
    assert pts == sorted(set(pts))
    assert all(50 <= p <= 998 for p in pts)
    assert len(pts) == 6
    assert stab._sample_points(40, 6, min_warmup=50) == []


def test_render_says_no_drift_when_untested():
    out = {"meta": {"bars": 10, "interval": "4h", "windows": [], "tail": 5,
                    "points": 2, "generated_at": "x"},
           "summary": stab.summarise([]), "results": []}
    text = stab.render(out)
    assert "窗口漂移：未测" in text


# --------------------------------------------------------------------------
# 断点续跑（离线：只用 tmp_path，不跑 node / 不联网）
# --------------------------------------------------------------------------
def _fake_result(uuid):
    """一条结构完整的假结果，够 load_partial 的结构校验。"""
    return {"uuid": uuid, "name": "x", "bars": 100, "trades": 9,
            "lookahead": {"checked": 3, "violations": [], "base_kind": "ok"},
            "window": {"rows": {"300": {"ok": True}}, "stable": True},
            "elapsed_ms": 12}


def test_partial_append_and_load_roundtrip(tmp_path):
    p = str(tmp_path / "nested" / "s.partial.jsonl")
    fp = "fpA"
    stab.append_partial(p, "u1", fp, _fake_result("u1"))
    stab.append_partial(p, "u2", fp, _fake_result("u2"))
    done = stab.load_partial(p, fp)
    assert set(done) == {"u1", "u2"}
    assert done["u1"]["lookahead"]["checked"] == 3


def test_partial_skips_bad_and_mismatched_lines(tmp_path):
    p = str(tmp_path / "s.partial.jsonl")
    with open(p, "w", encoding="utf-8") as fh:
        fh.write("{\"uuid\": \"u0\", \"fp\": \"fpA\"\n")  # 截断的半行
        fh.write("\n")
        fh.write('{"uuid":"u1","fp":"fpB","result":{"lookahead":{},"window":{}}}\n')  # 指纹不符
        fh.write('{"uuid":"u2","fp":"fpA","result":{"lookahead":{},"window":{}}}\n')  # 结构不全
        fh.write('{"uuid":"u3","fp":"fpA","result":{"lookahead":{},"window":{"rows":{}}}}\n')  # ok
    done = stab.load_partial(p, "fpA")
    assert set(done) == {"u3"}


def test_partial_later_duplicate_uuid_wins(tmp_path):
    """同一 uuid 重算后追加，应以最后一条为准（参数一致时的重试覆盖）。"""
    p = str(tmp_path / "s.partial.jsonl")
    a = _fake_result("u1"); a["elapsed_ms"] = 1
    b = _fake_result("u1"); b["elapsed_ms"] = 2
    stab.append_partial(p, "u1", "fpA", a)
    stab.append_partial(p, "u1", "fpA", b)
    assert stab.load_partial(p, "fpA")["u1"]["elapsed_ms"] == 2


def test_load_complete_requires_matching_fingerprint(tmp_path):
    p = str(tmp_path / "stability.json")
    import json
    with open(p, "w", encoding="utf-8") as fh:
        json.dump({"meta": {"fingerprint": "fpA"}, "results": [_fake_result("u1")]}, fh)
    assert stab.load_complete(p, "fpA") is not None
    assert stab.load_complete(p, "fpB") is None


def test_load_complete_empty_results_is_none(tmp_path):
    p = str(tmp_path / "stability.json")
    import json
    with open(p, "w", encoding="utf-8") as fh:
        json.dump({"meta": {"fingerprint": "fpA"}, "results": []}, fh)
    assert stab.load_complete(p, "fpA") is None


def test_fingerprint_changes_with_params(tmp_path):
    """参数变化必须产生不同指纹；同一组参数必须稳定。"""
    dd = str(tmp_path)
    args = dict(data_dir=dd, interval="4h", bars=1500, points=6,
                windows=[100, 300], tail=60, min_trades=5)
    fp1 = stab.params_fingerprint(**args)
    fp2 = stab.params_fingerprint(**args)
    assert fp1 == fp2 and len(fp1) == 64
    assert stab.params_fingerprint(**{**args, "bars": 300}) != fp1
    assert stab.params_fingerprint(**{**args, "points": 8}) != fp1
    assert stab.params_fingerprint(**{**args, "windows": [100, 500]}) != fp1
    # windows 顺序不同不影响（已排序规范化）
    assert stab.params_fingerprint(**{**args, "windows": [300, 100]}) == fp1


def test_fingerprint_changes_when_data_changes(tmp_path):
    """w2_runs.json 内容变了，指纹也要变。"""
    import json
    dd = str(tmp_path)
    vdir = tmp_path / "validation"; vdir.mkdir()
    rp = vdir / "w2_runs.json"
    rp.write_text("{}")
    args = dict(data_dir=dd, interval="4h", bars=1500, points=6,
                windows=[100], tail=60, min_trades=5)
    fp1 = stab.params_fingerprint(**args)
    rp.write_text('{"interval":"4h","results":[1,2,3]}')
    assert stab.params_fingerprint(**args) != fp1
