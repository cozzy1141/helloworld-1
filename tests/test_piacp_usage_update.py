#!/usr/bin/env python3
"""Per-turn usage_update regression test for the patched pi-acp adapter.

Reproduces the ACP-USAGE-UPDATE-20261222 incident: on a large session the
adapter's get_session_stats RPC takes 1-7s, exceeding the old 1s timeout, and
the exception was swallowed, so clients saw one startup usage_update 0/128000
and nothing afterwards. The fixture delays get_session_stats beyond 1s and
emits per-turn assistant message.usage; the fixed adapter must emit one
usage_update per settled ACP turn from message.usage, with the model's real
contextWindow (128k / 1M, no hardcoded size), plus per-turn billing usage in
_meta.piAcp.usage. Shadow mode logs without emitting.
"""
from __future__ import annotations

import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))

from piacp_acp_client import NODE, run_acp_prompts  # noqa: E402

FIXTURES = REPO / "tests" / "fixtures"
USAGE = FIXTURES / "piacp-usage"
MOCK_PI = FIXTURES / "piacp_mock_pi.mjs"
DEFAULT_BUNDLE = REPO / "artifacts" / "piacp-bundle" / "pi-acp-pkg.cjs"
BUNDLE = Path(os.environ.get("PIACP_BUNDLE") or DEFAULT_BUNDLE)


@unittest.skipUnless(NODE, "node is required to drive the pi-acp bundle")
class PiAcpUsageUpdateTests(unittest.TestCase):
    def setUp(self) -> None:
        if not BUNDLE.exists():
            self.skipTest(f"bundle not found: {BUNDLE}")
        self.tmp = Path(tempfile.mkdtemp(prefix="piacp-usage-"))
        # Keep startup probes (pi --version / npm view) out of the timing path by
        # exposing only node on PATH; the mock pi command is passed by absolute path.
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        (self.bin / "node").symlink_to(NODE)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run(self, fixture: str, prompts: list[str], **extra_env: str):
        env = {
            "PIACP_MOCK_SCENARIO": str(USAGE / fixture),
            "PATH": str(self.bin),
            **extra_env,
        }
        return run_acp_prompts(
            BUNDLE,
            pi_command=MOCK_PI,
            cwd=self.tmp,
            prompts=prompts,
            extra_env=env,
            hard_timeout_s=20,
        )

    def test_usage_update_per_turn_128k(self) -> None:
        run = self._run("usage_3turns_128k.json", ["turn 1", "turn 2", "turn 3"])
        self.assertEqual([r.get("result", {}).get("stopReason") for r in run.responses],
                         ["end_turn", "end_turn", "end_turn"])
        updates = run.usage_updates
        self.assertGreaterEqual(len(updates), 3, f"expected >=3 usage_update, got {updates}")
        # Ignore any pre-turn startup entry (none expected with empty sessionStats)
        used = [u["used"] for u in updates]
        self.assertTrue(all(v > 0 for v in used), f"zero used leaked: {updates}")
        self.assertTrue(all(u["size"] == 128000 for u in updates), updates)
        self.assertIn([12000, 24000, 36000], [used[i:i + 3] for i in range(len(used) - 2)],
                      f"used must track per-turn context usage: {updates}")
        # Per-turn billing meta carried on usage_update and prompt response.
        turn1 = next(u for u in updates if u["used"] == 12000)
        meta = ((turn1.get("_meta") or {}).get("piAcp") or {})
        self.assertEqual(meta.get("usageSource"), "assistant_usage")
        self.assertEqual(meta["usage"]["input"], 2000)
        self.assertEqual(meta["usage"]["output"], 1000)
        self.assertEqual(meta["usage"]["cacheRead"], 9000)
        self.assertEqual(meta["usage"]["totalTokens"], 12000)
        self.assertEqual(meta["usage"]["llmCalls"], 1)
        for resp, expected_total in zip(run.responses, [12000, 24000, 36000]):
            rmeta = ((resp.get("result") or {}).get("_meta") or {}).get("piAcp") or {}
            self.assertIsNone(rmeta.get("usageError"), rmeta)
            self.assertEqual(rmeta["contextUsage"]["used"], expected_total)
            self.assertEqual(rmeta["contextUsage"]["size"], 128000)
            self.assertEqual(rmeta["usage"]["totalTokens"], expected_total)

    def test_usage_update_uses_model_context_window_1m(self) -> None:
        run = self._run("usage_2turns_1m.json", ["a", "b"])
        updates = run.usage_updates
        self.assertGreaterEqual(len(updates), 2, updates)
        self.assertEqual([u["used"] for u in updates if u["used"] > 0], [140000, 280000])
        self.assertTrue(all(u["size"] == 1000000 for u in updates), updates)

    def test_shadow_mode_logs_without_emitting_usage_update(self) -> None:
        run = self._run("usage_3turns_128k.json", ["shadow"], PI_ACP_USAGE_UPDATE_MODE="shadow")
        self.assertEqual(run.usage_updates, [], "shadow mode must not emit usage_update")
        self.assertIn("[pi-acp][usage-shadow]", run.stderr)
        self.assertIn('"used":12000', run.stderr)
        self.assertIn('"size":128000', run.stderr)

    def test_off_mode_legacy_path(self) -> None:
        run = self._run("usage_3turns_128k.json", ["legacy"], PI_ACP_USAGE_UPDATE_MODE="off")
        self.assertEqual(run.usage_updates, [],
                         "off mode with delayed stats must reproduce legacy timeout/no update")
        self.assertIn("timed out after 1000ms", run.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
