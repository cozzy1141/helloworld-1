"""AM3: starts 时间戳暴露（fail-first）。

背景：rotation 对外只有 starts_24h 计数，24h 滑动窗内每次 start 的
时间戳不暴露，starts 打顶后何时回落（重置）只能判 UNKNOWN。
UsageLedger 内部其实持有 starts 列表，缺的是 snapshot/候选行出口。

冻结预期：
- Usage.starts_timestamps_24h: 窗内时间戳升序 tuple，len == starts_24h
- Usage.starts_next_reset_at: 最老时间戳 + 86400（计数下一次回落时刻），
  无 start 时 None（缺失不填 0）
- asdict(Usage) 可 JSON 序列化（状态文件 usage 段自动带出）
- pick_account 候选行带 starts_timestamps_24h(list) + starts_next_reset_at
- 窗外（>24h 前）时间戳不暴露、不计数；恰在 cutoff 的按既有 prune 口径剔除
"""
import json
import sys
import unittest
from dataclasses import asdict
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT))
sys.path.insert(0, str(_ROOT / "harness"))  # rotation 顶层 import sentinel

from harness import rotation as rot

NOW = 1_800_000_000.0
DAY = 86400.0


class StartsTimestampsTest(unittest.TestCase):
    def test_snapshot_exposes_sorted_timestamps_and_next_reset(self):
        ledger = rot.UsageLedger(starts=[NOW - 3600, NOW - 7200, NOW - 60])
        usage = ledger.snapshot(NOW)
        self.assertEqual(usage.starts_24h, 3)
        self.assertEqual(
            usage.starts_timestamps_24h, (NOW - 7200, NOW - 3600, NOW - 60)
        )
        self.assertEqual(usage.starts_next_reset_at, NOW - 7200 + DAY)

    def test_empty_starts_reset_is_none_not_zero(self):
        usage = rot.UsageLedger().snapshot(NOW)
        self.assertEqual(usage.starts_24h, 0)
        self.assertEqual(usage.starts_timestamps_24h, ())
        self.assertIsNone(usage.starts_next_reset_at)

    def test_out_of_window_starts_not_exposed(self):
        ledger = rot.UsageLedger(starts=[NOW - DAY - 1, NOW - DAY, NOW - 10])
        usage = ledger.snapshot(NOW)
        self.assertEqual(usage.starts_24h, 1)
        self.assertEqual(usage.starts_timestamps_24h, (NOW - 10,))
        self.assertEqual(usage.starts_next_reset_at, NOW - 10 + DAY)

    def test_usage_asdict_json_serializable_for_state_file(self):
        usage = rot.UsageLedger(starts=[NOW - 5]).snapshot(NOW)
        doc = json.loads(json.dumps(asdict(usage)))
        self.assertEqual(doc["starts_timestamps_24h"], [NOW - 5])
        self.assertEqual(doc["starts_next_reset_at"], NOW - 5 + DAY)

    def test_candidate_row_exposes_timestamps_and_reset(self):
        usage = rot.UsageLedger(starts=[NOW - 7200, NOW - 60]).snapshot(NOW)
        acc = rot.AccountView(slug="acct-x", backend="colab-a", usage=usage)
        _picked, rows = rot.pick_account(NOW, rot.RotationConfig(), [acc], [])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["starts_24h"], 2)
        self.assertEqual(rows[0]["starts_timestamps_24h"], [NOW - 7200, NOW - 60])
        self.assertEqual(rows[0]["starts_next_reset_at"], NOW - 7200 + DAY)


if __name__ == "__main__":
    unittest.main()
