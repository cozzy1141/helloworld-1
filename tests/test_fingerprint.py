"""指纹模块（``validate/fingerprint.py``）的单元测试。

这里是 G1/W2 结果级缓存的正确性底线：指纹漏一个字段 → 结果变了却命中缓存，
是**静默错误**。所以每个「会改变结果的输入」都要有一条会变红的断言。
"""

from __future__ import annotations

import json
import os

from validate import fingerprint as fp

WINDOW = ("BTCUSDT", "4h", 1_700_000_000_000, 1_800_000_000_000, 1500)
PARAMS = {"timeout": 45.0, "min_version": 5, "max_loops": 10_000_000,
          "retry_short": True, "ltf_interval": "", "min_trades": 1}


def _setup(tmp_path):
    data_dir = tmp_path / "data"
    (data_dir / "pine_libs" / "wbburgin" / "utils").mkdir(parents=True)
    pine = tmp_path / "s.pine"
    pine.write_text("//@version=5\nstrategy('x')\n", encoding="utf-8")
    return data_dir, pine


def test_file_sha256_missing_and_content(tmp_path):
    assert fp.file_sha256(tmp_path / "nope") == "<missing>"
    assert fp.file_sha256(None) == "<missing>"
    p = tmp_path / "a.txt"
    p.write_text("one", encoding="utf-8")
    h1 = fp.file_sha256(p)
    assert len(h1) == 64
    p.write_text("two", encoding="utf-8")
    assert fp.file_sha256(p) != h1


def test_g1_fingerprint_is_stable_and_readable(tmp_path):
    data_dir, pine = _setup(tmp_path)
    kw = dict(path=str(pine), window=WINDOW, chart_tf="240", chart_symbol="BTCUSDT",
              libs=(), params=PARAMS)
    a = fp.g1_fingerprint(str(data_dir), **kw)
    b = fp.g1_fingerprint(str(data_dir), **kw)
    assert a == b and len(a) == 64


def test_g1_fingerprint_tracks_every_input(tmp_path):
    data_dir, pine = _setup(tmp_path)
    lib = data_dir / "pine_libs" / "wbburgin" / "utils" / "2.pine"
    lib.write_text("//#version=5\nexport f() => 1\n", encoding="utf-8")
    base = dict(path=str(pine), window=WINDOW, chart_tf="240",
                chart_symbol="BTCUSDT", libs=("wbburgin/utils/2",), params=PARAMS)
    ref = fp.g1_fingerprint(str(data_dir), **base)

    # 源码内容变了（内容 hash，不是 mtime：touch 不改内容不该失效）
    pine.write_text("//@version=5\nstrategy('y')\n", encoding="utf-8")
    src_changed = fp.g1_fingerprint(str(data_dir), **base)
    assert src_changed != ref
    os.utime(pine)  # 只改 mtime
    assert fp.g1_fingerprint(str(data_dir), **base) == src_changed

    # 数据窗口滑动
    assert fp.g1_fingerprint(str(data_dir), **{**base,
                                              "window": WINDOW[:3] + (WINDOW[3] + 1,) + WINDOW[4:]}) != ref

    # census 参数（timeout / min_version / max_loops / retry_short / ltf / min_trades）
    for key, value in (("timeout", 10.0), ("min_version", 6), ("max_loops", 1),
                       ("retry_short", False), ("ltf_interval", "5m"),
                       ("min_trades", 5)):
        assert fp.g1_fingerprint(str(data_dir), **{**base, "params": {**PARAMS, key: value}}) != ref

    # 图表格口 / 标的（preprocess 的 shim 改写依赖这两个值）
    assert fp.g1_fingerprint(str(data_dir), **{**base, "chart_tf": "60"}) != ref
    assert fp.g1_fingerprint(str(data_dir), **{**base, "chart_symbol": "ETHUSDT"}) != ref

    # 社区库内容变了
    lib.write_text("//#version=5\nexport f() => 2\n", encoding="utf-8")
    assert fp.g1_fingerprint(str(data_dir), **base) != ref


def test_g1_fingerprint_treats_missing_lib_as_state(tmp_path):
    """库从「缺」变「有」必须让指纹变（否则 needs_lib 的失败会被永久缓存）。"""
    data_dir, pine = _setup(tmp_path)
    libs = ("HeWhoMustNotBeNamed/ta/1",)
    kw = dict(path=str(pine), window=WINDOW, chart_tf="240", chart_symbol="BTCUSDT",
              libs=libs, params=PARAMS)
    missing = fp.g1_fingerprint(str(data_dir), **kw)
    p = data_dir / "pine_libs" / "HeWhoMustNotBeNamed" / "ta" / "1.pine"
    p.parent.mkdir(parents=True)
    p.write_text("//#version=5\nexport f() => 1\n", encoding="utf-8")
    assert fp.g1_fingerprint(str(data_dir), **kw) != missing


def test_w2_fingerprint_tracks_g1_signature(tmp_path):
    data_dir, pine = _setup(tmp_path)
    kw = dict(path=str(pine), window=WINDOW, chart_tf="240", chart_symbol="BTCUSDT",
              libs=(), params={"timeout": 150.0, "min_trades": 5})
    ref = fp.w2_fingerprint(str(data_dir), g1=("ok", 12, 1, 2), **kw)
    assert ref == fp.w2_fingerprint(str(data_dir), g1=("ok", 12, 1, 2), **kw)
    # G1 的 trade_list 变了（笔数/首末时间/kind）→ W2 必须重跑
    assert fp.w2_fingerprint(str(data_dir), g1=("ok", 13, 1, 2), **kw) != ref
    assert fp.w2_fingerprint(str(data_dir), g1=("zero_trades", 12, 1, 2), **kw) != ref
    # G1 与 W2 的指纹不互通（gate 名不同）
    kw2 = dict(path=str(pine), window=WINDOW, chart_tf="240", chart_symbol="BTCUSDT",
               libs=(), params={"a": 1})
    assert fp.g1_fingerprint(str(data_dir), **kw2) != \
        fp.w2_fingerprint(str(data_dir), g1=fp.trade_signature(None), **kw2)


def test_trade_signature():
    assert fp.trade_signature(None) == ("", 0, None, None)
    res = {"kind": "ok", "trade_list": [
        {"entry_time": 10, "exit_time": 20},
        {"entry_time": 30, "exit_time": 40},
    ]}
    assert fp.trade_signature(res) == ("ok", 2, 10, 40)


def test_cacheable_requires_complete_result():
    good = {k: None for k in fp.CACHEABLE_FIELDS}
    good["kind"] = "ok"
    # G1 的缓存结果必须带 retried_short（它做短窗口重试），W2 没有这个字段
    assert not fp.cacheable(good, "g1")
    assert fp.cacheable({**good, "retried_short": False}, "g1")
    assert fp.cacheable(good, "w2")
    assert not fp.cacheable(None, "w2")
    assert not fp.cacheable({**good, "kind": ""}, "w2")
    bad = dict(good)
    bad.pop("trade_list")
    assert not fp.cacheable(bad, "w2")


def test_load_results_tolerates_missing_and_broken_files(tmp_path):
    assert fp.load_results(str(tmp_path / "none.json")) == {}
    p = tmp_path / "broken.json"
    p.write_text("{not json", encoding="utf-8")
    assert fp.load_results(str(p)) == {}
    p.write_text(json.dumps({"results": [{"uuid": "u1", "kind": "ok"}, {"x": 1}]}),
                 encoding="utf-8")
    assert set(fp.load_results(str(p))) == {"u1"}


def test_libs_by_script_reverse_mapping():
    need = {"a/b/1": ["p1", "p2"], "c/d/2": ["p2"]}
    out = fp.libs_by_script(["p1", "p2", "p3"], need)
    assert out["p1"] == ("a/b/1",)
    assert out["p2"] == ("a/b/1", "c/d/2")
    assert out["p3"] == ()
