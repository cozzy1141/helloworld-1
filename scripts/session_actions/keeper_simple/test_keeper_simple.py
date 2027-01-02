"""keeper-simple-20270102 red tests (unittest, frozen Then).

change_kind=infra; required test types: integration / acceptance / regression.
Scenarios pointer: scenarios/keeper-simple-20270102.scenarios.json

  S1 happy       : mapped owner routes SEND, owner containing "(main)" routes
                   FORWARD(reason=main) into REPORT; keeper does not classify.
  S2 boundary    : no sends/forwards/blocks still renders a neutral REPORT.
  S3 error       : unmapped owner routes FORWARD(reason=unmapped), never guesses
                   a chat_id; REPORT keeps owner+reason.
  S4 wiring      : --batch structured blocks (ACCEPT/ESCALATE/REDCARD/
                   BDD-BLOCK/RECONCILE) pass through REPORT verbatim in order.
  S5 regression  : keeper one-line text is preserved verbatim and SEND block
                   header remains "===SEND".
  S6 behavior    : keeper exposes only SEND and REPORT action-block headers.
  S7 lifecycle   : empty-table REPORT leaves no residual lines from prior call.
  S8 presentation: empty state stays neutral and contains no "Error" text.

Frozen contract used by green/blue:
  pkg_route(owner, mapped) -> mapping/tuple with action "send"|"forward" and
    reason "main"|"unmapped" ("send" is only for owners present in mapped).
  report_block(line, sends, forwards, blocks) -> str containing:
    - a REPORT action header (===REPORT),
    - the keeper line verbatim,
    - one fixed send-failure placeholder line (contains "发送失败"),
    - each send package verbatim (packages start with "===SEND"),
    - each forward as a FORWARD line carrying owner + reason,
    - every structured block verbatim and in input order.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from keeper_simple import pkg_route, report_block  # noqa: E402

KEEPER_LINE = "keeper 2027-01-02 16:36 counts ready=18/蓝10/blocked5/红3"
SEND_PACKAGE = "===SEND 71218240\npayload: keeper-simple"
STRUCTURED_BLOCKS = [
    "ACCEPT ready=18 蓝=10 blocked=5 红=3",
    "ESCALATE owner=main-20270102 reason=main",
    "REDCARD none",
    "BDD-BLOCK trace=0/0 scenario_count=8",
    "RECONCILE drift=0",
]


def _route_parts(result):
    """Accept the frozen action/reason pair as mapping, tuple or list."""
    if isinstance(result, dict):
        action = result.get("action", result.get("route"))
        reason = result.get("reason", "")
    elif isinstance(result, (tuple, list)) and len(result) == 2:
        action, reason = result
    else:
        raise AssertionError(
            "pkg_route must return action/reason mapping or 2-tuple, got %r"
            % (result,)
        )
    return action, reason


def _forward_matches(text, owner, reason):
    for line in text.splitlines():
        if "FORWARD" in line and owner in line and reason in line:
            return True
    return False


def _placeholder_lines(text):
    return [line for line in text.splitlines() if "发送失败" in line]


class TestPkgRoute(unittest.TestCase):
    """S1/S2/S3 routing semantics without guessing chat ids."""

    def test_s1_mapped_owner_routes_to_send(self):
        mapped = {
            "71218240": "chat-71218240",
            "blue-owner": "chat-blue",
        }
        action, _reason = _route_parts(pkg_route("71218240", mapped))
        self.assertEqual(action, "send")

    def test_s1_owner_containing_main_routes_forward_reason_main(self):
        mapped = {"71218240": "chat-71218240"}
        action, reason = _route_parts(
            pkg_route("main-20270102 (main)", mapped)
        )
        self.assertEqual(action, "forward")
        self.assertEqual(reason, "main")

    def test_s2_main_substring_boundary_and_plain_main(self):
        mapped = {"71218240": "chat-71218240"}
        action, reason = _route_parts(pkg_route("x(main)y", mapped))
        self.assertEqual(action, "forward")
        self.assertEqual(reason, "main")

        action, reason = _route_parts(pkg_route("main", mapped))
        self.assertEqual(action, "forward")
        self.assertEqual(reason, "unmapped")

    def test_s3_unmapped_owner_forwards_unmapped_without_guessing_chat_id(self):
        mapped = {"71218240": "chat-secret-777"}
        result = pkg_route("stranger-owner", mapped)
        action, reason = _route_parts(result)
        self.assertEqual(action, "forward")
        self.assertEqual(reason, "unmapped")
        self.assertNotIn("chat-secret-777", repr(result))


class TestReportBlock(unittest.TestCase):
    """S1/S2/S4/S5/S6/S7/S8 report rendering contract."""

    def test_s1_report_contains_line_placeholder_forward_and_blocks(self):
        forwards = [
            {"owner": "main-20270102 (main)", "reason": "main"},
        ]
        out = report_block(
            KEEPER_LINE,
            [SEND_PACKAGE],
            forwards,
            list(STRUCTURED_BLOCKS),
        )
        self.assertIn(KEEPER_LINE, out)
        self.assertIn("===REPORT", out)
        self.assertTrue(_placeholder_lines(out), out)
        self.assertTrue(
            _forward_matches(out, "main-20270102 (main)", "main"), out
        )
        self.assertIn(SEND_PACKAGE, out)
        for block in STRUCTURED_BLOCKS:
            self.assertIn(block, out)

        empty = report_block("neutral line", [], [], [])
        self.assertEqual(
            set(_placeholder_lines(out)),
            set(_placeholder_lines(empty)),
            "send-failure placeholder line must be fixed across reports",
        )

    def test_s2_empty_inputs_still_render_neutral_report(self):
        out = report_block("keeper neutral", [], [], [])
        self.assertIn("keeper neutral", out)
        self.assertIn("REPORT", out)
        self.assertNotIn("Error", out)
        self.assertTrue(_placeholder_lines(out), out)

    def test_s3_unmapped_forward_renders_owner_and_reason_without_chat_guess(self):
        out = report_block(
            KEEPER_LINE,
            [],
            [{"owner": "stranger-owner", "reason": "unmapped"}],
            [],
        )
        self.assertTrue(
            _forward_matches(out, "stranger-owner", "unmapped"), out
        )
        self.assertNotIn("chat-secret-777", out)

    def test_s4_batch_structured_blocks_are_verbatim_and_ordered(self):
        out = report_block(
            KEEPER_LINE,
            [],
            [],
            list(STRUCTURED_BLOCKS),
        )
        positions = [out.index(block) for block in STRUCTURED_BLOCKS]
        self.assertEqual(positions, sorted(positions))
        for block in STRUCTURED_BLOCKS:
            self.assertIn(block, out)

    def test_s5_keeper_line_verbatim_and_send_header_unchanged(self):
        out = report_block(
            KEEPER_LINE,
            [SEND_PACKAGE],
            [{"owner": "main-20270102 (main)", "reason": "main"}],
            [],
        )
        lines = out.splitlines()
        self.assertIn(KEEPER_LINE, lines)
        self.assertEqual(out.count(KEEPER_LINE), 1)
        send_lines = [line for line in lines if line.startswith("===SEND")]
        self.assertTrue(send_lines, out)
        self.assertTrue(
            any(line.startswith("===SEND 71218240") for line in send_lines),
            out,
        )
        self.assertIn(SEND_PACKAGE, out)

    def test_s6_only_send_and_report_action_block_headers(self):
        out = report_block(
            KEEPER_LINE,
            [SEND_PACKAGE],
            [{"owner": "main-20270102 (main)", "reason": "main"}],
            list(STRUCTURED_BLOCKS),
        )
        action_headers = [
            line.split()[0]
            for line in out.splitlines()
            if line.startswith("===")
        ]
        self.assertIn("===REPORT", action_headers)
        for header in action_headers:
            self.assertIn(header, ("===SEND", "===REPORT"), out)
        self.assertFalse(
            any(line.startswith("===FORWARD") for line in out.splitlines()),
            out,
        )

    def test_s7_empty_table_report_has_no_residual_lines(self):
        report_block(
            KEEPER_LINE,
            [SEND_PACKAGE],
            [{"owner": "ghost-main (main)", "reason": "main"}],
            ["BDD-BLOCK residual-sentinel"],
        )
        empty_first = report_block("empty keeper line", [], [], [])
        empty_second = report_block("empty keeper line", [], [], [])
        self.assertEqual(empty_first, empty_second)
        self.assertIn("empty keeper line", empty_first)
        for leaked in (
            "71218240",
            "ghost-main",
            "residual-sentinel",
            "===SEND",
            "FORWARD",
        ):
            self.assertNotIn(leaked, empty_first)
        self.assertTrue(
            all(line.strip() for line in empty_first.splitlines()),
            empty_first,
        )

    def test_s8_empty_state_is_neutral_without_error_text(self):
        out = report_block("keeper 空态", [], [], [])
        self.assertIn("REPORT", out)
        self.assertIn("keeper 空态", out)
        self.assertNotIn("Error", out)
        self.assertNotIn("Traceback", out)
        self.assertNotIn("Exception", out)


if __name__ == "__main__":
    unittest.main()
