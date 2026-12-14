#!/usr/bin/env python3
"""控制台租约列表（2026-12-14）：默认当前在场 / 排序 / 计数 / 负数截止渲染。

两层证据：
1. 卡片数据层：admin_pools.build_card 暴露 ``created`` 供 UI 按创建时间倒序
   （没有 created 的旧记录回退 started），不改变租约业务字段语义。
2. 渲染行为层：Node 抽取 admin_ui.html 里真实排序/过滤/计数/余量函数跑断言
   （见 tests/ui_harness_lease_list.mjs）；无浏览器、无网络。
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_pools as ap  # noqa: E402

UI_HTML = ROOT / "harness" / "admin_ui.html"
HARNESS = Path(__file__).resolve().parent / "ui_harness_lease_list.mjs"


class CardCreatedFieldTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.paths = ap.PoolPaths(
            kaggle_state_file=str(self.dir / "kaggle-lease-state.json"),
            kaggle_budget_file=str(self.dir / "kaggle-budget.json"),
            kaggle_accounts_file=str(self.dir / "kaggle-accounts.json"),
            sentinel_marker_file=str(self.dir / "sentinel.json"),
        )

    def tearDown(self):
        self._tmp.cleanup()

    def card(self, rec):
        return ap.build_card("kaggle", rec, {}, {"day": "", "accounts": {}}, self.paths, 1000)

    def test_created_exposed_for_desc_sort(self):
        card = self.card({"id": "L1", "account": "a", "status": "active",
                          "created": 123, "started": 456, "expires_at": 9999})
        self.assertEqual(card["created"], 123)
        self.assertEqual(card["started"], 456)

    def test_created_falls_back_to_started(self):
        card = self.card({"id": "L2", "account": "a", "status": "lost", "started": 789})
        self.assertEqual(card["created"], 789)

    def test_terminal_status_preserved_for_ui_folding(self):
        lost = self.card({"id": "L3", "account": "a", "status": "lost", "created": 1})
        stopped = self.card({"id": "L4", "account": "a", "status": "stopped", "created": 2})
        active = self.card({"id": "L5", "account": "a", "status": "active", "created": 3})
        self.assertEqual([lost["status"], stopped["status"], active["status"]],
                         ["lost", "stopped", "active"])


class LeaseListUiBehaviourTest(unittest.TestCase):
    def test_ui_static_markers(self):
        src = UI_HTML.read_text()
        for needle in ("poolColumnHtml", "data-hist", "leaseCountText",
                       "leaseIsTerminal", "leaseRemainingLabel", "已过期",
                       "当前没有在场租约"):
            self.assertIn(needle, src, f"admin_ui.html 缺少租约列表约定: {needle}")

    def test_node_harness(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node 不可用，跳过 JS 行为证据（静态断言已覆盖）")
        proc = subprocess.run([node, str(HARNESS)], capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("LEASE_LIST_HARNESS_OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()
