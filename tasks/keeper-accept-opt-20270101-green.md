phase: green
# keeper-accept-opt-20270101 green段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表五类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios五类,diff_pct>=80,
mutation>=90,property,true_row_keywords} (R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 184a0e7cfef08586eb15e0f4907bdb05fc59cc7cbe31b3be49d6e212ab5e5b53
场景表:
| S1 | happy | 生产持久面kw命中+ancestry已部署祖先 | 探针判定 | PASS且来源标注=生产持久面 |
| S2 | boundary | dash-only命中/attempt<3/ACCEPT 2h内重复 | 判定+派发 | UNKNOWN候选不销账/不升级/去重 |
| S3 | error | 无spec行dash命中 | 探针判定 | 不PASS(堵假done洞) |
| S4 | wiring | 蓝行+auto_merge合并点 | keeper tick/合并 | 蓝行进accept清单不派owner; 登记ancestry+keywords幂等 |
| S5 | regression | ready行/状态迁移 | 派发+升级账 | ready仍派; 状态迁移重置升级计数 |

背景: 红段 run 53141433094 冻结测 scripts/session_actions/accept_opt/test_accept_opt.py
sha256 8ae79c5b753f2d319e218ba80eb4e173c229921f994bc01a4afcdfe9b4f63dd4, 失败 ModuleNotFoundError accept_opt。
冻结测未入仓, 下方逐字附上: 先原样落盘该文件并核 sha256 一致 (禁改一字),
再只创建 scripts/session_actions/accept_opt/accept_opt.py 实现四函数使测绿:
- judge_source(hits_prod, hits_dash, ancestry_ok, has_spec=True) -> dict verdict/source:
  prod命中+ancestry_ok -> PASS/生产持久面; 仅dash命中 -> UNKNOWN/dash候选; 无spec或ancestry不ok永不PASS
- accept_list(rows) 只收蓝行 (color/status 为 blue/蓝), ready 不收
- escalation_list(rows): 同 progress_key 连3轮 attempt>=3 且状态未迁移才收最后一行; attempt<3 不收; 状态变化重置
- register_probe(row, merge_sha, keywords): row.true_row_probe.ancestry=merge_sha, keywords strip/去重/与既有合并, 幂等
写完运行 python3 -m unittest discover -s scripts/session_actions/accept_opt -v 须全绿,
回复列文件清单+测试结果。不要改其他文件, 不要提交 __pycache__。

冻结测逐字内容 (落盘后 sha256 须=8ae79c5b753f2d319e218ba80eb4e173c229921f994bc01a4afcdfe9b4f63dd4):
```python
"""keeper-accept-opt-20270101 red tests (unittest).

change_kind=infra; required test types: integration / acceptance / regression.
Scenarios:
  S1 happy      : production-persistent keyword hit + deployed ancestry -> PASS/生产持久面.
  S2 boundary   : dash-only hit -> UNKNOWN/dash候选; attempt<3 not escalated.
  S3 error      : dash-only hit without spec row -> must not PASS.
  S4 wiring     : blue row enters accept list, ready row does not; probe
                  registration records ancestry + normalized merged keywords idempotently.
  S5 regression : ready rows still dispatch (not swallowed by accept list);
                  state migration resets escalation streak.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from accept_opt import (  # noqa: E402
    accept_list,
    escalation_list,
    judge_source,
    register_probe,
)


class TestJudgeSource(unittest.TestCase):
    """S1/S2/S3 probe verdict and source labeling."""

    def test_s1_prod_hit_with_ancestry_is_pass_from_prod_persistence(self):
        out = judge_source(
            hits_prod=["accept"],
            hits_dash=[],
            ancestry_ok=True,
        )
        self.assertEqual(out["verdict"], "PASS")
        self.assertEqual(out["source"], "生产持久面")

    def test_s2_dash_only_hit_is_unknown_candidate(self):
        out = judge_source(
            hits_prod=[],
            hits_dash=["accept"],
            ancestry_ok=True,
        )
        self.assertEqual(out["verdict"], "UNKNOWN")
        self.assertEqual(out["source"], "dash候选")

    def test_s3_dash_only_without_spec_is_not_pass(self):
        out = judge_source(
            hits_prod=[],
            hits_dash=["accept"],
            ancestry_ok=False,
            has_spec=False,
        )
        self.assertNotEqual(out["verdict"], "PASS")


class TestAcceptList(unittest.TestCase):
    """S4 wiring / S5 regression: only blue rows enter accept list."""

    def test_only_blue_row_is_accept_listed(self):
        rows = [
            {"id": "blue-1", "color": "blue", "status": "blue"},
            {"id": "ready-1", "color": "ready", "status": "ready"},
        ]
        accepted = accept_list(rows)
        accepted_ids = [
            r["id"] if isinstance(r, dict) else r for r in accepted
        ]
        self.assertIn("blue-1", accepted_ids)
        self.assertNotIn("ready-1", accepted_ids)
        self.assertEqual(len(accepted_ids), 1)

    def test_ready_row_remains_outside_accept_list_for_dispatch(self):
        rows = [
            {"id": "ready-2", "color": "ready", "status": "ready"},
        ]
        self.assertEqual(accept_list(rows), [])


class TestEscalationList(unittest.TestCase):
    """S2 boundary / S5 regression escalation accounting."""

    def test_attempt_at_least_3_for_three_rounds_is_escalated(self):
        rows = [
            {"id": f"r{i}", "progress_key": "pk-esc", "attempt": 3,
             "status": "running"}
            for i in range(1, 4)
        ]
        escalated = escalation_list(rows)
        ids = [r["id"] if isinstance(r, dict) else r for r in escalated]
        self.assertEqual(len(ids), 1)
        self.assertIn("r3", ids)

    def test_attempt_below_3_is_not_escalated(self):
        rows = [
            {"id": f"l{i}", "progress_key": "pk-low", "attempt": 2,
             "status": "running"}
            for i in range(1, 4)
        ]
        self.assertEqual(escalation_list(rows), [])

    def test_state_migration_resets_escalation_count(self):
        rows = [
            {"id": "m1", "progress_key": "pk-mig", "attempt": 3,
             "status": "running"},
            {"id": "m2", "progress_key": "pk-mig", "attempt": 3,
             "status": "running"},
            {"id": "m3", "progress_key": "pk-mig", "attempt": 3,
             "status": "merged"},
        ]
        self.assertEqual(escalation_list(rows), [])


class TestRegisterProbe(unittest.TestCase):
    """S4 wiring: ancestry registration and keyword merge are idempotent."""

    def test_register_probe_writes_ancestry_and_merges_keywords_idempotently(self):
        row = {
            "id": "probe-1",
            "true_row_probe": {"keywords": ["keep"]},
        }
        register_probe(row, "deadbeef", [" b ", "a", "b"])
        probe = row["true_row_probe"]
        self.assertEqual(probe["ancestry"], "deadbeef")
        self.assertEqual(sorted(probe["keywords"]), ["a", "b", "keep"])

        first = (probe["ancestry"], sorted(probe["keywords"]))
        register_probe(row, "deadbeef", [" b ", "a", "b"])
        second = (
            row["true_row_probe"]["ancestry"],
            sorted(row["true_row_probe"]["keywords"]),
        )
        self.assertEqual(first, second)
        self.assertEqual(len(row["true_row_probe"]["keywords"]), 3)


if __name__ == "__main__":
    unittest.main()
```
