#!/usr/bin/python3
"""Unit tests for deploy/disk-watermark-governor.py (stdlib unittest)."""
import importlib.util
import json
import os
import shutil
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location(
    "disk_watermark_governor",
    os.path.join(HERE, "disk-watermark-governor.py"))
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


def transcript(path, kind="turn_end"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"v": 1, "sessionId": "conv-gov"}) + "\n")
        fh.write(json.dumps({"k": kind, "n": 1}) + "\n")


def age(path, days):
    ts = time.time() - days * 86400
    os.utime(path, (ts, ts))


class GovernorTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="disk-governor-test-")
        self.tr = os.path.join(self.tmp, "transcripts")
        self.pi = os.path.join(self.tmp, "pi")
        os.makedirs(self.tr)
        os.makedirs(self.pi)
        self.state = os.path.join(self.tmp, "state", "governor.json")
        self.lane_root = os.path.join(self.tmp, "lane-inbox")
        self.idx = os.path.join(self.tmp, "state", "archive-index.jsonl")
        self.old_env = {k: os.environ.get(k) for k in (
            MOD.ENV_DISABLED, MOD.ENV_RUN_BELOW, MOD.ENV_ALERT_BELOW,
            MOD.ENV_COOLDOWN, MOD.ENV_ALERT_COOLDOWN, MOD.ENV_STATE,
            MOD.ENV_LANE_ROOT, MOD.ENV_TMP_ARTIFACTS_ROOT,
            # Literal names: the core env vars must be hermetic in tests
            # even before/without the governor exposing constants for them.
            "BRIDGE_DISK_GOVERNOR_CORE_ROOTS",
            "BRIDGE_DISK_GOVERNOR_CORE_ALERT_BYTES")}
        for k in self.old_env:
            os.environ.pop(k, None)
        # Hermetic core scan: point the default scan at an empty dir so a
        # real core in $HOME:/tmp on the test host cannot leak alerts into
        # the watermark tests. Core tests override via CLI or env.
        self.empty_core_root = os.path.join(self.tmp, "empty-core-root")
        os.makedirs(self.empty_core_root)
        os.environ["BRIDGE_DISK_GOVERNOR_CORE_ROOTS"] = self.empty_core_root

    def tearDown(self):
        for k, v in self.old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_main(self, *extra):
        lines = []
        rc = MOD.main([
            "--state", self.state,
            "--lane-inbox-root", self.lane_root,
            "--transcripts-root", self.tr,
            "--pi-root", self.pi,
            "--archive-index", self.idx,
            "--archive-settle-seconds", "0",
        ] + list(extra), out=lines.append)
        return rc, "\n".join(lines)

    # --- core-dump alert helpers ---
    def make_core_root(self):
        root = os.path.join(self.tmp, "core-root")
        os.makedirs(root, exist_ok=True)
        return root

    @staticmethod
    def sparse(path, size):
        with open(path, "wb") as fh:
            fh.truncate(size)
        return path

    def lane_events(self):
        lane_dir = os.path.join(self.lane_root, MOD.LANE_ID)
        if not os.path.isdir(lane_dir):
            return []
        events = []
        for name in os.listdir(lane_dir):
            if not name.endswith(".json"):
                continue
            with open(os.path.join(lane_dir, name), "r",
                      encoding="utf-8") as fh:
                events.append(json.load(fh))
        events.sort(key=lambda ev: ev["seq"])
        return events

    def read_state(self):
        with open(self.state, "r", encoding="utf-8") as fh:
            return json.load(fh)

    def read_status(self):
        return self.read_state()["last_status"]

    def test_defaults_and_threshold_validation(self):
        cfg = MOD.resolve_config(env={})
        self.assertEqual(cfg["run_below_gib"], 9.5)
        self.assertEqual(cfg["alert_below_gib"], 8.5)
        self.assertEqual(cfg["cooldown_seconds"], 3600)
        cfg = MOD.resolve_config("8", "9", env={})
        self.assertEqual((cfg["run_below_gib"], cfg["alert_below_gib"]),
                         (9.5, 8.5))
        self.assertTrue(cfg["warnings"])

    def test_below_run_delegates_archive_once_then_cooldown(self):
        old = os.path.join(self.tr, "agent", "conv-old.jsonl")
        transcript(old)
        age(old, 20)
        rc, text = self.run_main(
            "--disk-free-gib", "9.0", "--cooldown-seconds", "3600",
            "--alert-cooldown-seconds", "3600")
        self.assertEqual(rc, 0, text)
        self.assertIn("level=run", text)
        self.assertIn("retention triggered=true ran=false "
                      "skipped=delegated-to-disk-retention rc=none", text)
        # Single-writer convergence: governor never archives/deletes directly.
        self.assertTrue(os.path.exists(old))
        self.assertFalse(os.path.exists(old + ".gz"))
        self.assertFalse(os.path.exists(self.idx))
        self.assertIn("alert triggered=false", text)
        self.assertFalse(os.path.exists(self.lane_root))
        with open(self.state, "r", encoding="utf-8") as fh:
            state1 = json.load(fh)
        self.assertEqual(state1["last_status"]["level"], "run")
        self.assertFalse(state1["last_status"]["retention_ran"])
        self.assertEqual(state1["last_status"]["retention_skipped_reason"],
                         "delegated-to-disk-retention")
        # second immediate run: cooldown, still no child, no alert
        recent = os.path.join(self.tr, "agent", "conv-old2.jsonl")
        transcript(recent)
        age(recent, 20)
        rc, text = self.run_main("--disk-free-gib", "9.0",
                                 "--cooldown-seconds", "3600")
        self.assertEqual(rc, 0, text)
        self.assertIn("skipped=cooldown", text)
        self.assertTrue(os.path.exists(recent))
        self.assertTrue(os.path.exists(old))

    def test_below_alert_writes_lane_inbox_and_throttles(self):
        old = os.path.join(self.tr, "agent", "conv-crit.jsonl")
        transcript(old)
        age(old, 20)
        rc, text = self.run_main(
            "--disk-free-gib", "8.0", "--cooldown-seconds", "3600",
            "--alert-cooldown-seconds", "3600")
        self.assertEqual(rc, 0, text)
        self.assertIn("level=critical", text)
        self.assertIn("alert triggered=true written=true", text)
        self.assertTrue(os.path.exists(old))
        lane_dir = os.path.join(self.lane_root, MOD.LANE_ID)
        events = [n for n in os.listdir(lane_dir) if n.endswith(".json")]
        self.assertEqual(len(events), 1)
        self.assertRegex(events[0], r"^1-blocked-\d{8}T\d{6}Z\.json$")
        with open(os.path.join(lane_dir, events[0]), "r",
                  encoding="utf-8") as fh:
            ev = json.load(fh)
        self.assertEqual(ev["v"], 1)
        self.assertEqual(ev["lane_id"], MOD.LANE_ID)
        self.assertEqual(ev["external_id"], "disk-watermark-governor")
        self.assertEqual(ev["seq"], 1)
        self.assertEqual(ev["kind"], "blocked")
        self.assertEqual(ev["marker"], "DISK-WATERMARK-CRITICAL-ALERT")
        self.assertLess(ev["free_gib"], 8.5)
        # immediate second run: archive cooldown + alert cooldown, still one event
        rc, text = self.run_main("--disk-free-gib", "8.0")
        self.assertEqual(rc, 0, text)
        self.assertIn("skipped=cooldown", text)
        self.assertIn("written=false skipped=cooldown", text)
        events = [n for n in os.listdir(lane_dir) if n.endswith(".json")]
        self.assertEqual(len(events), 1)

    def test_alert_falls_back_to_status_file_when_lane_root_unwritable(self):
        blocker = os.path.join(self.tmp, "not-a-dir")
        with open(blocker, "w", encoding="utf-8") as fh:
            fh.write("x")
        rc, text = self.run_main("--disk-free-gib", "8.0",
                                 "--lane-inbox-root", blocker,
                                 "--dry-run")
        self.assertEqual(rc, 0, text)
        self.assertIn("alert triggered=true written=false", text)
        # dry-run writes nothing at all
        self.assertFalse(os.path.exists(self.state))
        rc, text = self.run_main("--disk-free-gib", "8.0",
                                 "--lane-inbox-root", blocker)
        self.assertEqual(rc, 0, text)
        self.assertIn("alert_fallback=true", text)
        with open(self.state, "r", encoding="utf-8") as fh:
            st = json.load(fh)["last_status"]
        self.assertTrue(st["alert_fallback"])
        self.assertEqual(st["alert_channel"], "status-file")
        self.assertTrue(st["alert_error"])

    def test_above_threshold_and_unknown_do_nothing(self):
        old = os.path.join(self.tr, "agent", "conv-ok.jsonl")
        transcript(old)
        age(old, 20)
        rc, text = self.run_main("--disk-free-gib", "9.6")
        self.assertEqual(rc, 0, text)
        self.assertIn("level=ok", text)
        self.assertTrue(os.path.exists(old))
        self.assertFalse(os.path.exists(self.lane_root))
        rc, text = self.run_main("--disk-path",
                                 os.path.join(self.tmp, "missing-path"))
        self.assertEqual(rc, 0, text)
        self.assertIn("level=unknown", text)
        self.assertTrue(os.path.exists(old))
        self.assertFalse(os.path.exists(self.lane_root))
        self.assertTrue(os.path.exists(self.state))


    def test_below_run_delegates_tmp_binaries_without_deleting(self):
        tmp_root = os.path.join(self.tmp, "host-tmp")
        os.makedirs(tmp_root)
        deploy_state = os.path.join(self.tmp, "bridge-deploy-state.json")

        def put(name, age_days):
            path = os.path.join(tmp_root, name)
            with open(path, "wb") as fh:
                fh.write(b"bin")
            ts = time.time() - age_days * 86400
            os.utime(path, (ts, ts))
            return path

        protected_old = put("acp-remote-aaaaaaa", 40)
        candidate = put("acp-remote-bbbbbbb", 30)
        keep1 = put("acp-remote-ccccccc", 20)
        keep2 = put("acp-remote-ddddddd", 10)
        unknown = put("acp-remote-NOTHEX1", 99)
        with open(deploy_state, "w", encoding="utf-8") as fh:
            json.dump({"newbin": protected_old}, fh)
        rc, text = self.run_main(
            "--disk-free-gib", "9.0",
            "--cooldown-seconds", "3600", "--alert-cooldown-seconds", "3600",
            "--tmp-artifacts-root", tmp_root,
            "--tmp-artifacts-min-age-hours", "24",
            "--tmp-artifacts-keep", "2",
            "--tmp-artifacts-deploy-state", deploy_state)
        self.assertEqual(rc, 0, text)
        self.assertIn("tmp-artifacts triggered=true ran=false "
                      "skipped=delegated-to-disk-retention rc=none", text)
        # Alert/delegated only: nothing under /tmp is deleted here.
        self.assertTrue(os.path.exists(protected_old))
        self.assertTrue(os.path.exists(candidate))
        self.assertTrue(os.path.exists(keep1))
        self.assertTrue(os.path.exists(keep2))
        self.assertTrue(os.path.exists(unknown))
        with open(self.state, "r", encoding="utf-8") as fh:
            st = json.load(fh)["last_status"]
        self.assertFalse(st["tmp_retention_ran"])
        self.assertIsNone(st["tmp_retention_rc"])
        self.assertEqual(st["tmp_retention_skipped_reason"],
                         "delegated-to-disk-retention")

        # Cooldown skips both delegated branches.
        candidate2 = put("acp-remote-eeeeeee", 31)
        rc, text = self.run_main(
            "--disk-free-gib", "9.0", "--cooldown-seconds", "3600",
            "--tmp-artifacts-root", tmp_root,
            "--tmp-artifacts-min-age-hours", "24",
            "--tmp-artifacts-keep", "2",
            "--tmp-artifacts-deploy-state", deploy_state)
        self.assertEqual(rc, 0, text)
        self.assertIn("tmp-artifacts triggered=true ran=false skipped=cooldown",
                      text)
        self.assertTrue(os.path.exists(candidate2))

    def test_tmp_root_missing_is_inert_and_returns_0(self):
        rc, text = self.run_main(
            "--disk-free-gib", "9.0", "--cooldown-seconds", "3600",
            "--tmp-artifacts-root",
            os.path.join(self.tmp, "missing-tmp-root"))
        self.assertEqual(rc, 0, text)
        self.assertIn("tmp-artifacts triggered=true ran=false "
                      "skipped=delegated-to-disk-retention rc=none", text)
        self.assertTrue(os.path.exists(self.state))

    def test_recovery_done_event_closes_critical(self):
        rc, text = self.run_main("--disk-free-gib", "8.0",
                                 "--alert-cooldown-seconds", "3600")
        self.assertEqual(rc, 0, text)
        lane_dir = os.path.join(self.lane_root, MOD.LANE_ID)
        self.assertEqual(len([n for n in os.listdir(lane_dir)
                              if n.endswith(".json")]), 1)
        # Disk recovers above the alert watermark: a done/close event must be
        # written so the consumer can clear the stale critical automatically.
        rc, text = self.run_main("--disk-free-gib", "9.0")
        self.assertEqual(rc, 0, text)
        self.assertIn("recovery written=true", text)
        events = sorted(n for n in os.listdir(lane_dir) if n.endswith(".json"))
        self.assertEqual(len(events), 2, events)
        self.assertRegex(events[1], r"^2-done-\d{8}T\d{6}Z\.json$")
        with open(os.path.join(lane_dir, events[1]), "r",
                  encoding="utf-8") as fh:
            ev = json.load(fh)
        self.assertEqual(ev["kind"], "done")
        self.assertEqual(ev["marker"], MOD.RECOVERY_MARKER)
        self.assertEqual(ev["external_id"], "disk-watermark-governor")
        # No second recovery event once the episode is closed.
        rc, text = self.run_main("--disk-free-gib", "9.0")
        self.assertEqual(rc, 0, text)
        self.assertEqual(len([n for n in os.listdir(lane_dir)
                              if n.endswith(".json")]), 2)

    def test_status_file_records_recovery_when_lane_unwritable(self):
        blocker = os.path.join(self.tmp, "not-a-dir")
        with open(blocker, "w", encoding="utf-8") as fh:
            fh.write("x")
        rc, text = self.run_main("--disk-free-gib", "8.0",
                                 "--lane-inbox-root", blocker)
        self.assertEqual(rc, 0, text)
        with open(self.state, "r", encoding="utf-8") as fh:
            st = json.load(fh)["last_status"]
        self.assertEqual(st["external_id"], "disk-watermark-governor")
        self.assertTrue(st["alert_fallback"])
        self.assertEqual(st["alert_event_kind"], "blocked")
        rc, text = self.run_main("--disk-free-gib", "99",
                                 "--lane-inbox-root", blocker)
        self.assertEqual(rc, 0, text)
        with open(self.state, "r", encoding="utf-8") as fh:
            st = json.load(fh)["last_status"]
        self.assertEqual(st["alert_event_kind"], "done")
        self.assertTrue(st["alert_recovery_fallback"])
        self.assertFalse(st["alert_fallback"])

    def test_core_config_defaults_env_and_cli(self):
        cfg = MOD.resolve_config(env={"HOME": "/home/example"})
        self.assertEqual(cfg["core_roots"], ["/home/example", "/tmp"])
        self.assertEqual(cfg["core_alert_bytes"], 104857600)
        # env overrides defaults; CLI overrides env
        env = {"HOME": "/home/example",
               "BRIDGE_DISK_GOVERNOR_CORE_ROOTS": "/env-a:/env-b",
               "BRIDGE_DISK_GOVERNOR_CORE_ALERT_BYTES": "2048"}
        cfg = MOD.resolve_config(env=env)
        self.assertEqual(cfg["core_roots"], ["/env-a", "/env-b"])
        self.assertEqual(cfg["core_alert_bytes"], 2048)
        cfg = MOD.resolve_config(env=env, core_roots_raw="/cli",
                                 core_alert_bytes_raw="4096")
        self.assertEqual(cfg["core_roots"], ["/cli"])
        self.assertEqual(cfg["core_alert_bytes"], 4096)
        # empty value falls back to the default roots (never silently
        # disables the scan), invalid bytes fall back with a warning
        cfg = MOD.resolve_config(env={"HOME": "/home/example"},
                                 core_roots_raw="",
                                 core_alert_bytes_raw="bogus")
        self.assertEqual(cfg["core_roots"], ["/home/example", "/tmp"])
        self.assertEqual(cfg["core_alert_bytes"], 104857600)
        self.assertTrue(any("core_alert_bytes" in w
                            for w in cfg["warnings"]))

    def test_core_dump_alerts_above_watermark_cooldown_and_recovery(self):
        root = self.make_core_root()
        big = self.sparse(os.path.join(root, "core.1234"),
                          342 * 1024 * 1024)
        small = self.sparse(os.path.join(root, "core"), 1 * 1024 * 1024)
        os.symlink(big, os.path.join(root, "core.9999"))
        os.makedirs(os.path.join(root, "core.9"))
        os.mkfifo(os.path.join(root, "core.fifo"))
        sub = os.path.join(root, "sub")
        os.makedirs(sub)
        self.sparse(os.path.join(sub, "core.777"), 400 * 1024 * 1024)
        before = os.lstat(big)
        # Disk healthy (20 GiB, above both watermarks), default 100 MiB
        # core threshold: the core alert must fire independently.
        args = ("--disk-free-gib", "20", "--core-roots", root)
        rc, text = self.run_main(*args)
        self.assertEqual(rc, 0, text)
        self.assertIn("level=ok", text)
        self.assertIn("alert triggered=false", text)
        self.assertIn("core triggered=true written=true", text)
        evs = self.lane_events()
        self.assertEqual(len(evs), 1, evs)
        self.assertEqual(evs[0]["lane_id"], MOD.LANE_ID)
        self.assertEqual(evs[0]["external_id"], "disk-core-dump")
        self.assertEqual(evs[0]["kind"], "blocked")
        self.assertIn("DISK-CORE-DUMP-ALERT", evs[0]["marker"])
        # Only the over-threshold regular file: small core, symlink to the
        # big file, core.9 directory, fifo and the nested core are excluded.
        self.assertEqual([f["path"] for f in evs[0]["core_files"]], [big])
        self.assertEqual(evs[0]["core_files"][0]["size"], 342 * 1024 * 1024)
        self.assertEqual(evs[0]["core_files"][0]["mtime"], before.st_mtime)
        # Read-only: size/mtime untouched, nothing deleted.
        after = os.lstat(big)
        self.assertEqual((after.st_size, after.st_mtime),
                         (before.st_size, before.st_mtime))
        self.assertTrue(os.path.exists(small))
        self.assertTrue(os.path.islink(os.path.join(root, "core.9999")))
        state = self.read_state()
        self.assertTrue(state["core_alert_open"])
        self.assertIn("core_last_alert_at", state)
        st = state["last_status"]
        self.assertEqual([f["path"] for f in st["core_files"]], [big])
        self.assertEqual(st["core_file_count"], 1)
        self.assertTrue(st["core_alert_triggered"])
        self.assertTrue(st["core_alert_written"])
        self.assertTrue(st["core_alert_open"])
        self.assertEqual(st["core_scan_error"], "")
        self.assertEqual(st["core_alert_bytes"], 104857600)
        self.assertEqual(st["core_roots"], [root])
        # Cooldown: immediate second run writes no second event.
        rc, text = self.run_main(*args)
        self.assertEqual(rc, 0, text)
        self.assertIn("core triggered=true written=false skipped=cooldown",
                      text)
        self.assertEqual(len(self.lane_events()), 1)
        # Core gone -> exactly one done recovery event, episode closed.
        os.unlink(big)
        rc, text = self.run_main(*args)
        self.assertEqual(rc, 0, text)
        self.assertIn("core triggered=false", text)
        self.assertIn("core-recovery written=true", text)
        evs = self.lane_events()
        self.assertEqual(len(evs), 2, evs)
        self.assertEqual(evs[1]["external_id"], "disk-core-dump")
        self.assertEqual(evs[1]["kind"], "done")
        self.assertFalse(self.read_state()["core_alert_open"])
        self.assertEqual(self.read_status()["core_files"], [])
        rc, text = self.run_main(*args)
        self.assertEqual(rc, 0, text)
        self.assertEqual(len(self.lane_events()), 2)

    def test_core_env_threshold_boundary_and_dot_core_name(self):
        root = self.make_core_root()
        f = self.sparse(os.path.join(root, "app.core"), 1048576)
        os.environ["BRIDGE_DISK_GOVERNOR_CORE_ROOTS"] = root
        os.environ["BRIDGE_DISK_GOVERNOR_CORE_ALERT_BYTES"] = "1048576"
        # Exactly at the threshold is not over it.
        rc, text = self.run_main("--disk-free-gib", "20")
        self.assertEqual(rc, 0, text)
        self.assertIn("core triggered=false", text)
        self.assertEqual(self.read_status()["core_files"], [])
        self.assertEqual(self.lane_events(), [])
        # One byte over (via CLI threshold) triggers for *.core names.
        self.sparse(f, 1048577)
        rc, text = self.run_main("--disk-free-gib", "20",
                                 "--core-alert-bytes", "1048576")
        self.assertEqual(rc, 0, text)
        self.assertIn("core triggered=true written=true", text)
        evs = self.lane_events()
        self.assertEqual(len(evs), 1)
        self.assertEqual(evs[0]["core_files"][0]["path"], f)

    def test_core_files_top_n_sorted_with_total_count(self):
        root = self.make_core_root()
        for i in range(12):
            self.sparse(os.path.join(root, "core.%d" % i),
                        (i + 2) * 1024 * 1024)
        rc, text = self.run_main("--disk-free-gib", "20",
                                 "--core-roots", root,
                                 "--core-alert-bytes", "1048576")
        self.assertEqual(rc, 0, text)
        st = self.read_status()
        self.assertEqual(st["core_file_count"], 12)
        self.assertEqual(len(st["core_files"]), 10)
        sizes = [f["size"] for f in st["core_files"]]
        self.assertEqual(sizes, sorted(sizes, reverse=True))
        self.assertEqual(sizes[0], 13 * 1024 * 1024)

    def test_core_scan_error_rc0_and_blocks_recovery(self):
        root = self.make_core_root()
        big = self.sparse(os.path.join(root, "core"), 2 * 1024 * 1024)
        args = ("--disk-free-gib", "20", "--core-roots", root,
                "--core-alert-bytes", "1048576")
        rc, text = self.run_main(*args)
        self.assertEqual(rc, 0, text)
        self.assertEqual(len(self.lane_events()), 1)
        # Root vanishes: disappearance is unproven (UNKNOWN, not zero), so
        # no done event and the episode stays open; rc stays 0.
        os.unlink(big)
        os.rmdir(root)
        rc, text = self.run_main(*args)
        self.assertEqual(rc, 0, text)
        self.assertIn("core triggered=false", text)
        self.assertIn(root, self.read_status()["core_scan_error"])
        self.assertTrue(self.read_state()["core_alert_open"])
        self.assertEqual(len(self.lane_events()), 1)
        # Root back and empty: now recovery is proven and closes.
        os.makedirs(root)
        rc, text = self.run_main(*args)
        self.assertEqual(rc, 0, text)
        self.assertIn("core-recovery written=true", text)
        self.assertEqual(len(self.lane_events()), 2)
        self.assertFalse(self.read_state()["core_alert_open"])

    def test_core_missing_root_only_scan_error(self):
        missing = os.path.join(self.tmp, "no-such-core-root")
        rc, text = self.run_main("--disk-free-gib", "20",
                                 "--core-roots", missing)
        self.assertEqual(rc, 0, text)
        self.assertIn("core triggered=false", text)
        st = self.read_status()
        self.assertIn(missing, st["core_scan_error"])
        self.assertEqual(st["core_files"], [])
        self.assertEqual(self.lane_events(), [])

    def test_core_dry_run_and_disabled_zero_writes(self):
        root = self.make_core_root()
        big = self.sparse(os.path.join(root, "core.42"), 2 * 1024 * 1024)
        args = ("--disk-free-gib", "20", "--core-roots", root,
                "--core-alert-bytes", "1048576")
        rc, text = self.run_main(*(args + ("--dry-run",)))
        self.assertEqual(rc, 0, text)
        self.assertIn("core triggered=true written=false skipped=dry-run",
                      text)
        self.assertFalse(os.path.exists(self.state))
        self.assertFalse(os.path.exists(self.lane_root))
        # Real run opens the episode; then dry-run/disabled must not write
        # state or events in either direction (alert or recovery).
        rc, text = self.run_main(*args)
        self.assertEqual(rc, 0, text)
        self.assertEqual(len(self.lane_events()), 1)
        with open(self.state, "rb") as fh:
            state_bytes = fh.read()
        os.unlink(big)
        rc, text = self.run_main(*(args + ("--dry-run",)))
        self.assertEqual(rc, 0, text)
        self.assertIn("core-recovery written=false", text)
        with open(self.state, "rb") as fh:
            self.assertEqual(fh.read(), state_bytes)
        self.assertEqual(len(self.lane_events()), 1)
        self.assertTrue(self.read_state()["core_alert_open"])
        rc, text = self.run_main(*(args + ("--disabled",)))
        self.assertEqual(rc, 0, text)
        self.assertIn("disabled=true", text)
        with open(self.state, "rb") as fh:
            self.assertEqual(fh.read(), state_bytes)
        self.assertEqual(len(self.lane_events()), 1)

    def test_core_alerts_when_disk_unknown(self):
        root = self.make_core_root()
        self.sparse(os.path.join(root, "core.7"), 2 * 1024 * 1024)
        rc, text = self.run_main(
            "--disk-path", os.path.join(self.tmp, "missing-path"),
            "--core-roots", root, "--core-alert-bytes", "1048576")
        self.assertEqual(rc, 0, text)
        self.assertIn("level=unknown", text)
        self.assertIn("core triggered=true written=true", text)
        evs = self.lane_events()
        self.assertEqual(len(evs), 1)
        self.assertEqual(evs[0]["external_id"], "disk-core-dump")

    def test_core_and_watermark_episodes_close_independently(self):
        root = self.make_core_root()
        big = self.sparse(os.path.join(root, "core.1"), 2 * 1024 * 1024)
        core_args = ("--core-roots", root, "--core-alert-bytes", "1048576")
        rc, text = self.run_main("--disk-free-gib", "8.0", *core_args)
        self.assertEqual(rc, 0, text)
        evs = self.lane_events()
        self.assertEqual({ev["external_id"] for ev in evs},
                         {"disk-watermark-governor", "disk-core-dump"})
        self.assertEqual([ev["kind"] for ev in evs], ["blocked", "blocked"])
        # Disk recovers, core remains: only the watermark episode closes.
        rc, text = self.run_main("--disk-free-gib", "20", *core_args)
        self.assertEqual(rc, 0, text)
        evs = self.lane_events()
        self.assertEqual(len(evs), 3, evs)
        self.assertEqual((evs[2]["external_id"], evs[2]["kind"]),
                         ("disk-watermark-governor", "done"))
        self.assertTrue(self.read_state()["core_alert_open"])
        # Core cleared: only the core episode closes.
        os.unlink(big)
        rc, text = self.run_main("--disk-free-gib", "20", *core_args)
        self.assertEqual(rc, 0, text)
        evs = self.lane_events()
        self.assertEqual(len(evs), 4, evs)
        self.assertEqual((evs[3]["external_id"], evs[3]["kind"]),
                         ("disk-core-dump", "done"))

    def test_escape_switch_zero_writes(self):
        os.environ[MOD.ENV_DISABLED] = "true"
        old = os.path.join(self.tr, "agent", "conv-esc.jsonl")
        transcript(old)
        age(old, 20)
        rc, text = self.run_main("--disk-free-gib", "7.0", "--archive-index",
                                 self.idx)
        self.assertEqual(rc, 0)
        self.assertIn("disabled=true", text)
        self.assertTrue(os.path.exists(old))
        self.assertFalse(os.path.exists(self.state))
        self.assertFalse(os.path.exists(self.lane_root))
        self.assertFalse(os.path.exists(self.idx))


if __name__ == "__main__":
    unittest.main(verbosity=2)
