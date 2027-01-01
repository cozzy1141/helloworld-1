"""离线自测：Pine 解析器（不联网）。pytest -q 或 python3 tests/test_pine.py。"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tvscrape import pine  # noqa: E402

SAMPLE = """// This Pine Script™ code is subject to the terms of the Mozilla Public License 2.0
// © someone
//@version=6
strategy("My Breakout", shorttitle = "MOB", overlay = true,
     initial_capital = 10000, default_qty_type = strategy.percent_of_equity,
     commission_type = strategy.commission.percent, commission_value = 0.04)

len = input.int(20, "Length")
src = input.source(close, "Source")
tp  = input.float(2.0, "TP")

if ta.crossover(close, ta.sma(close, len))
    strategy.entry("L", strategy.long)
    strategy.exit("X", "L", profit = tp)
alertcondition(true, "hit")
plot(close)
"""

INDICATOR = """//@version=5
indicator("Just An Oscillator", overlay=false)
plot(ta.rsi(close, 14))
"""


def test_strategy():
    m = pine.parse(SAMPLE)
    assert m.version == 6
    assert m.decl_type == "strategy"
    assert m.decl_name == "My Breakout"
    assert m.is_strategy
    assert m.params["shorttitle"] == "MOB"
    assert m.params["default_qty_type"] == "strategy.percent_of_equity"
    assert m.params["commission_value"] == "0.04"
    assert m.inputs == 3
    assert m.stats["strategy.entry"] == 1
    assert m.stats["strategy.exit"] == 1
    assert m.license == "MPL-2.0"
    assert m.copyright == "© someone"


def test_indicator_not_strategy():
    m = pine.parse(INDICATOR)
    assert m.decl_type == "indicator"
    assert not m.is_strategy
    assert m.decl_name == "Just An Oscillator"


def test_slug():
    assert pine.slugify("UT Bot Strategy [TradeIQ]") == "ut-bot-strategy-tradeiq"
    assert pine.slugify("") == "script"


if __name__ == "__main__":
    test_strategy()
    test_indicator_not_strategy()
    test_slug()
    print("ok")
