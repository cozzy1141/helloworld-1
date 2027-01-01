"""stratsrc 的离线测试：**只用真实抓取的体积裁剪样本**，不联网。

为什么坚持用真样本：这些站点的坑都是"结构上的"（``<pre>`` 里套 ``<code>`` 导致重复、
MQL5 条目页根本没有代码、PWB 页面 0 命中代码块）。用自己编的假 HTML 测，等于测自己。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from stratsrc import Row, classify, hint_kind
from stratsrc.context import CrawlContext, safe_name
from stratsrc.model import code_blocks, code_text
from stratsrc.sources import mql5, prorealcode, pwb
from stratsrc.store import Store

FIX = Path(__file__).parent / "fixtures" / "stratsrc"


# --------------------------------------------------------------------------
# 模型：声明识别优先于标题
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    "code, expect",
    [
        ("//@version=5\nstrategy('s')", ("pine", "strategy")),
        ("//@version=5\nindicator('i')", ("pine", "indicator")),
        ("//@version=5\nlibrary('l')", ("pine", "library")),
        ("class A(IStrategy):\n    pass", ("python", "strategy")),
        ("def populate_indicators(self, d, m):\n    pass", ("python", "strategy")),
        ("def should_long(self):\n    pass", ("python", "strategy")),
        ("void OnTick() { }", ("mql", "strategy")),
        ("int OnCalculate(const int rates_total) { return 0; }", ("mql", "indicator")),
        ("DEFPARAM CumulateOrders = False", ("prorealtime", "code")),
        ("", ("", "unknown")),
    ],
)
def test_classify(code, expect):
    lang, kind, _ = classify(code)
    assert (lang, kind) == expect


def test_title_never_overrides_decl():
    """标题写着 Strategy，正文只有 indicator( —— 必须信声明。"""
    row = Row.from_code(
        source_site="t", source_id=1, url="u",
        title="Amazing Trading Strategy", code="//@version=5\nindicator('x')",
    )
    assert row.decl_kind == "indicator"
    assert row.kind_hint == "strategy"       # 提示保留，但不覆盖
    assert row.has_source == 1


def test_unclassifiable_short_text_is_not_source():
    row = Row.from_code(source_site="t", source_id=2, url="u", title="x", code="hello world")
    assert row.has_source == 0               # 既没声明、也不够长 → 不算源码

    tiny = Row.from_code(source_site="t", source_id=3, url="u", title="x", code="strategy('a')")
    assert tiny.has_source == 1              # 但认出声明就算拿到了源码


def test_hint_kind():
    assert hint_kind("Mean Reversion Strategy") == "strategy"
    assert hint_kind("RSI Divergence Indicator") == "indicator"
    assert hint_kind("Fibonacci Cross Screener") == "screener"
    assert hint_kind("Laguerre Structure Levels") == ""


def test_code_text_dedupes_and_drops_inline():
    html = (
        "<p>see <code>src = typicalprice</code></p>"
        "<pre>DEFPARAM CumulateOrders = False\nx = 1\n</pre>"
        "<pre>DEFPARAM CumulateOrders = False\nx = 1\n</pre>"  # 重复块
    )
    text = code_text(html)
    assert text.count("DEFPARAM") == 1
    assert "typicalprice" not in text   # 18 字符行内片段被丢


# --------------------------------------------------------------------------
# ProRealCode：WP REST JSON
# --------------------------------------------------------------------------
def test_prorealcode_parse_posts():
    items = json.loads((FIX / "prorealcode_posts.json").read_text(encoding="utf-8"))
    rows = prorealcode.parse_posts(items)
    assert len(rows) == 2
    for row in rows:
        assert row.source_site == "prorealcode"
        assert row.lang == "prorealtime"
        assert row.has_source == 1
        assert row.access == "public"
        assert row.decl_kind == "code"
        assert len(row.code_text) > 1000
        assert "export" not in row.as_dict()      # 源码不进导出
    assert rows[1].kind_hint == "screener"


# --------------------------------------------------------------------------
# MQL5：列表 ID / 条目页无代码
# --------------------------------------------------------------------------
def test_mql5_parse_list():
    html = (FIX / "mql5_list.html").read_text(encoding="utf-8")
    ids = mql5.parse_list(html)
    assert ids and all(i.isdigit() for i in ids)
    assert len(ids) == len(set(ids))          # 去重保序


def test_mql5_item_without_code():
    html = (FIX / "mql5_item.html").read_text(encoding="utf-8")
    meta = mql5.parse_item(html, "79805")
    assert meta["dl_path"] == "/en/code/download/79805/LotFromStopDailyRoom.mq5"
    assert meta["title"].startswith("Spectar Lot Size")

    row = mql5.rows_from_item(html, "79805")   # 未下载
    assert row.has_source == 0                 # 有链接 ≠ 有正文
    assert row.access == "public"              # 但记下"公开可下"
    assert row.lang == "mql"
    assert row.decl_kind == "unknown"          # 页面无代码 → 不瞎猜
    assert "重试" in row.notes

    row2 = mql5.rows_from_item(html, "79805", "//+---\nvoid OnTick(){}\n")
    assert row2.has_source == 1
    assert row2.decl_kind == "strategy"


def test_mql5_script_is_code_not_strategy():
    row = mql5.rows_from_item("<html></html>", "1", "void OnStart(){ Print(1); }")
    assert row.decl_kind == "code"             # MQL 脚本能跑，但不是可回测策略


def test_mql5_item_without_download_is_not_source():
    row = mql5.rows_from_item("<html><title>x</title></html>", "1")
    assert row.has_source == 0
    assert row.access == "login"


# --------------------------------------------------------------------------
# PWB：摘要来源，必须 has_source=0
# --------------------------------------------------------------------------
def test_pwb_list_and_row():
    html = (FIX / "pwb_list.html").read_text(encoding="utf-8")
    slugs = pwb.parse_list(html)
    assert "still-working" in slugs
    row = pwb.row_from_page("<h1>Dividend Capture</h1><p>rule only</p>", "dividend-capture")
    assert row.source_id == "dividend-capture"
    assert row.title == "Dividend Capture"
    assert row.has_source == 0
    assert row.access == "abstract"


# --------------------------------------------------------------------------
# Store：增量与导出
# --------------------------------------------------------------------------
@pytest.fixture()
def store(tmp_path):
    with Store(str(tmp_path / "s.db")) as st:
        yield st


def test_store_upsert_new_then_updated(store):
    row = Row(source_site="x", source_id="1", url="u", title="t", has_source=1)
    assert store.upsert(row) == "new"
    assert store.upsert(row) == "updated"
    assert store.exists("x", 1)              # 兼容 int
    assert store.stats()["with_source"] == 1


def test_store_export_and_filter(store, tmp_path):
    store.upsert(Row(source_site="a", source_id="1", url="u", has_source=1))
    store.upsert(Row(source_site="a", source_id="2", url="u", has_source=0))
    out = tmp_path / "o.jsonl"
    assert store.export_jsonl(str(out), only_source=True) == 1
    line = json.loads(out.read_text(encoding="utf-8").strip())
    assert line["source_id"] == "1"


def test_store_page_age(store):
    assert store.page_age("u") is None
    store.mark_page("u", "x", 1, 10)
    assert store.page_age("u") is not None


def test_safe_name():
    assert safe_name("a/b c") == "a-b-c"
    assert safe_name("") == "unnamed"


# --------------------------------------------------------------------------
# 上下文：limit 生效、源码落盘
# --------------------------------------------------------------------------
class _NoClient:
    requests_made = 0


def test_context_limit_and_blob(store, tmp_path):
    ctx = CrawlContext(client=_NoClient(), store=store, data_dir=str(tmp_path), limit=1)
    row = Row.from_code(
        source_site="t", source_id="9", url="u", title="n",
        code="strategy('x')\n" + "// pad\n" * 20,
    )
    row.blob_path = ctx.save_blob("t", row.source_id, row.code_text, "pine")
    ctx.save(row)
    assert ctx.seen == 1 and ctx.new == 1 and ctx.with_source == 1
    assert ctx.should_stop() is True
    assert Path(row.blob_path).exists()
