#!/usr/bin/env python3
"""executor_canary.py: fail-first judges, collectors and self-test CLI."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import executor_canary as ec  # noqa: E402


class JudgeTest(unittest.TestCase):
    def test_registration_fail_first(self):
        self.assertEqual(ec.judge_registration(None).status, ec.UNKNOWN)
        self.assertEqual(
            ec.judge_registration(ec.ServeEvidence(1, "", "colab", 1)).status, ec.FAIL
        )
        self.assertEqual(
            ec.judge_registration(ec.ServeEvidence(1, "wss://relay", "", 1)).status, ec.FAIL
        )
        self.assertEqual(
            ec.judge_registration(ec.ServeEvidence(1, "wss://relay", "colab", 0)).status,
            ec.FAIL,
        )
        self.assertEqual(
            ec.judge_registration(ec.ServeEvidence(1, "wss://relay", "colab", 1)).status,
            ec.PASS,
        )

    def test_registration_true_lane_identity(self):
        good = ec.ServeEvidence(1, "wss://relay/v1/tunnel/register", "colab", 1)
        self.assertEqual(
            ec.judge_registration(ec.ServeEvidence(1, "ws://relay", "colab", 1)).status,
            ec.FAIL,
        )
        self.assertEqual(
            ec.judge_registration(ec.ServeEvidence(1, "wss://127.0.0.1/x", "colab", 1)).status,
            ec.FAIL,
        )
        self.assertEqual(ec.judge_registration(good, expected_names={"other"}).status, ec.FAIL)
        self.assertEqual(
            ec.judge_registration(good, expected_tunnels={"wss://relay/other"}).status,
            ec.FAIL,
        )
        self.assertEqual(
            ec.judge_registration(
                good,
                expected_names={"colab"},
                expected_tunnels={"wss://relay/v1/tunnel/register/"},
            ).status,
            ec.PASS,
        )

    def test_executor_policy_fail_first(self):
        good = {
            "name": "colab",
            "tunnel": "wss://colab.uglycat.cc/v1/tunnel/register",
            "listen": {"relay": 18881, "backend": 19002},
            "roots": ["/work"],
            "sessions": {"max": 5},
            "max_concurrent": 5,
        }
        self.assertEqual(ec.judge_executor_policies([]).status, ec.FAIL)
        self.assertEqual(ec.judge_executor_policies([], ["bad.json: ValueError"]).status, ec.FAIL)
        self.assertEqual(ec.judge_executor_policies([good]).status, ec.PASS)
        self.assertEqual(
            ec.judge_executor_policies([{**good, "tunnel": "ws://127.0.0.1/x"}]).status,
            ec.FAIL,
        )
        self.assertEqual(
            ec.judge_executor_policies([{**good, "listen": {"relay": 0}}]).status,
            ec.FAIL,
        )
        self.assertEqual(ec.judge_executor_policies([good, dict(good)]).status, ec.FAIL)

    def test_shadow_pass_is_not_lane(self):
        shadow = ec.Check("registration", ec.FAIL, "no -connect")
        real = ec.Check("registration", ec.PASS, "ok")
        self.assertEqual(
            ec.require_true_lane(ec.Check("spawn", ec.PASS, "spawned"), shadow).status,
            ec.UNKNOWN,
        )
        self.assertEqual(
            ec.require_true_lane(ec.Check("spawn", ec.FAIL, "broken"), shadow).status,
            ec.FAIL,
        )
        self.assertEqual(
            ec.require_true_lane(ec.Check("spawn", ec.PASS, "spawned"), real).status,
            ec.PASS,
        )

    def test_spawn_fail_first(self):
        zombie = ec.ProcInfo(2, 1, "Z", ("node", "acp"))
        live = ec.ProcInfo(3, 1, "S", ("node", "acp"))
        self.assertEqual(ec.judge_spawn([]).status, ec.UNKNOWN)
        self.assertEqual(ec.judge_spawn([zombie]).status, ec.FAIL)
        self.assertEqual(ec.judge_spawn([zombie, live]).status, ec.PASS)

    def test_external_fail_first(self):
        self.assertEqual(ec.judge_external({"abc": [2, 3]}, None).status, ec.FAIL)
        self.assertEqual(ec.judge_external({}, None).status, ec.FAIL)
        self.assertEqual(ec.judge_external({"": [2]}, None).status, ec.FAIL)
        self.assertEqual(ec.judge_external({"abc": [2]}, None).status, ec.UNKNOWN)
        self.assertEqual(
            ec.judge_external({"abc": [2]}, [{"external_id": ""}]).status, ec.FAIL
        )
        self.assertEqual(
            ec.judge_external(
                {"abc": [2]},
                [{"lane_id": "other", "external_id": "def"}],
                lane_id="lane-a",
            ).status,
            ec.FAIL,
        )
        self.assertEqual(
            ec.judge_external(
                {"abc": [2]},
                [{"lane_id": "lane-a", "external_id": "def"}],
                lane_id="lane-a",
            ).status,
            ec.PASS,
        )

    def test_transcript_fail_first(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            placeholder = base / "p.jsonl"
            placeholder.write_text(json.dumps({"type": "heartbeat", "k": "placeholder"}) + "\n")
            good = base / "g.jsonl"
            good.write_text(json.dumps({"type": "session/update", "text": "hello"}) + "\n")
            self.assertEqual(
                ec.judge_transcript_growth(
                    {str(placeholder): 0}, {str(placeholder): placeholder.stat().st_size}
                ).status,
                ec.FAIL,
            )
            self.assertEqual(
                ec.judge_transcript_growth(
                    {str(good): 0}, {str(good): good.stat().st_size}
                ).status,
                ec.PASS,
            )
            self.assertEqual(ec.judge_transcript_growth(None, None).status, ec.UNKNOWN)

    def test_reclaim_fail_first(self):
        terminal_bad = [{"id": "l1", "status": "lost"}]
        terminal_good = [
            {"id": "l1", "status": "lost", "reclaimed_at": 1, "reclaim_reason": "ttl"}
        ]
        self.assertEqual(ec.judge_reclaim(1, 0, []).status, ec.FAIL)
        self.assertEqual(ec.judge_reclaim(0, 1, []).status, ec.FAIL)
        self.assertEqual(ec.judge_reclaim(0, 0, terminal_bad).status, ec.FAIL)
        self.assertEqual(ec.judge_reclaim(0, 0, []).status, ec.UNKNOWN)
        self.assertEqual(ec.judge_reclaim(0, 0, terminal_good).status, ec.PASS)


class CollectorTest(unittest.TestCase):
    def test_scan_procs_finds_self(self):
        procs = ec.scan_procs()
        self.assertIn(os.getpid(), procs)
        self.assertEqual(procs[os.getpid()].ppid, os.getppid())

    def test_find_serve_and_descendants(self):
        procs = {
            1: ec.ProcInfo(1, 0, "S", ("/usr/local/bin/bridge", "serve", "-connect", "wss://r", "-name", "colab")),
            2: ec.ProcInfo(2, 1, "S", ("/bin/sh", "-c", "acp-env /tmp/.acp-env/acp-abc.env x")),
            3: ec.ProcInfo(3, 2, "S", ("node", "pi-acp")),
        }
        serve = ec.find_serve(procs)
        self.assertIsNotNone(serve)
        self.assertEqual(serve.pid, 1)
        self.assertEqual([p.pid for p in ec.descendants(procs, 1)], [2, 3])

    def test_established_remote_sockets_unreadable_is_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(ec.established_remote_sockets(123, tmp))

    def test_acp_env_ids_names_only(self):
        procs = [
            ec.ProcInfo(2, 1, "S", ("/bin/sh", "-c", "acp-env /tmp/x/acp-abc.env /work/a")),
            ec.ProcInfo(3, 1, "S", ("/bin/sh", "-c", "acp-env /tmp/x/acp-def.env /work/b")),
            ec.ProcInfo(4, 1, "S", ("rg", "acp-remote.env.example", "cmd/acp-remote/main.go")),
        ]
        self.assertEqual(ec.acp_env_ids(procs), {"abc": [2], "def": [3]})

    def test_env_file_names(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "acp-a.env").write_text("secret")
            (base / "other.txt").write_text("x")
            (base / "acp-dir.env").mkdir()
            self.assertEqual(ec.env_file_names(base), ["acp-a.env"])

    def test_load_dispatch_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "ledger.jsonl"
            path.write_text(
                json.dumps({"external_id": "abc"})
                + "\n"
                + json.dumps({"data": {"external_id": "def"}})
                + "\n"
                + "not-json\n"
            )
            self.assertEqual(
                ec.load_dispatch_ledger(path),
                [{"external_id": "abc"}, {"data": {"external_id": "def"}}],
            )
            self.assertIsNone(ec.load_dispatch_ledger(Path(tmp) / "missing"))

    def test_load_executor_policies(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "colab.json").write_text(
                json.dumps(
                    {
                        "name": "colab",
                        "tunnel": "wss://colab.uglycat.cc/v1/tunnel/register",
                        "listen": {"relay": 18881, "backend": 19002},
                    }
                )
            )
            (base / "broken.json").write_text("not-json")
            docs, errors = ec.load_executor_policies(base)
            self.assertEqual([doc["name"] for doc in docs], ["colab"])
            self.assertEqual(errors, ["broken.json: JSONDecodeError"])

    def test_load_terminal_leases(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            path.write_text(
                json.dumps(
                    {
                        "leases": [
                            {"id": "a", "status": "active"},
                            {"id": "b", "status": "lost", "reclaimed_at": 1, "reclaim_reason": "ttl"},
                            {"id": "c", "status": "stopped"},
                        ]
                    }
                )
            )
            rows = ec.load_terminal_leases(path)
            self.assertEqual([row["id"] for row in rows or []], ["b", "c"])
            self.assertIsNone(ec.load_terminal_leases(Path(tmp) / "missing"))


class Gate0Test(unittest.TestCase):
    def test_gate0_good_temp_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            subprocess.run(["git", "init", "-q", str(repo)], check=True)
            subprocess.run(
                ["git", "-C", str(repo), "remote", "add", "origin",
                 "https://code.stickland.top/v1/cred/v1/git/git/github/o/r.git"],
                check=True,
            )
            subprocess.run(
                ["git", "-C", str(repo), "config",
                 "url.https://code.stickland.top/.insteadOf", "https://github.com/"],
                check=True,
            )
            checks = ec.judge_gate0(ec.collect_gate0(str(repo), min_free_gb=0))
            self.assertTrue(all(check.status == ec.PASS for check in checks), checks)

    def test_gate0_blocks_control_host(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            subprocess.run(["git", "init", "-q", str(repo)], check=True)
            ev = ec.Gate0Evidence(
                hostname="same-host",
                control_host="same-host",
                repo=str(repo),
                repo_is_git=True,
                origin="https://code.stickland.top/x",
                insteadof="url.https://code.stickland.top/.insteadof https://github.com/",
                free_bytes=1 << 40,
                min_free_bytes=1,
            )
            checks = ec.judge_gate0(ev)
            self.assertEqual(checks[0].name, "gate0.host")
            self.assertEqual(checks[0].status, ec.FAIL)


class CliTest(unittest.TestCase):
    def test_self_test_cli(self):
        proc = subprocess.run(
            [sys.executable, str(ROOT / "harness" / "executor_canary.py"), "--self-test"],
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("SELFTEST=PASS", proc.stdout)


if __name__ == "__main__":
    unittest.main()
