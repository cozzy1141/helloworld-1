#!/usr/bin/env python3
"""Zombie-close watchdog wiring guard (fail-first).

Problem: `bridge sched close-zombies` (internal/sched/zombieclose.go:
in_progress stalled >=6h + dual-snapshot transcript non-growth + no live
connection -> cancelled via codeg HTTP API, fail-closed) existed only as
a manual CLI. Nothing scheduled it, so PLAN-DB zombie sessions piled up
until a human remembered to run it.

Fix pinned by this test:
- deploy/systemd/bridge-zombieclose.service + .timer (user unit,
  identity pinned User=/Group=/HOME like the disk-retention unit so a
  system-unit misinstall still runs as collin, never root/%h=/root);
- deploy/cron/bridge-zombieclose.cron twin (absolute /home/collin
  paths, same flock, exactly one scheduler enabled);
- two-stage dry-run -> apply: the ACTIVE ExecStart/cron line is
  dry-run; apply needs the explicit ack (-apply-ack flag or
  BRIDGE_ZOMBIE_CLOSE_APPLY_ACK env, mirroring the disk-retention
  apply-ack gate). Missing/unknown ack downgrades to dry-run
  fail-closed in the CLI, never to apply;
- every run appends one audit JSONL run record (ts/mode/apply_gate/
  candidates/closed/skipped+reasons/rc) under ~/.local/state/bridge/
  (BRIDGE_ZOMBIE_CLOSE_AUDIT_PATH overrides);
- Makefile target test-zombieclose-wiring runs this guard.

Timer period: hourly. The stalled threshold is 6h, so an hourly pass
adds <=1h detection latency (small vs 6h); each pass is bounded by the
CLI's 10min context timeout (30s dual-snapshot window per eligible
candidate, serial), so hourly passes cannot stack, and flock -n makes
a timer+cron double-enable skip instead of double-run.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SYSTEMD = ROOT / "deploy/systemd"
CRON = ROOT / "deploy/cron"
SERVICE = SYSTEMD / "bridge-zombieclose.service"
TIMER = SYSTEMD / "bridge-zombieclose.timer"
CRON_FILE = CRON / "bridge-zombieclose.cron"

ACK = "keeper-reviewed-zombie-dryrun"
ACK_ENV = "BRIDGE_ZOMBIE_CLOSE_APPLY_ACK"
AUDIT_ENV = "BRIDGE_ZOMBIE_CLOSE_AUDIT_PATH"
LOCK = "/tmp/bridge-zombieclose.lock"
SCOPE_MARKER = "install scope: user unit"


def parse_unit(text):
    """{section: [(key, value), ...]} ignoring comments/blanks.

    Same parser shape as deploy/test_disk_unit_scope.py; continuation
    lines (trailing backslash) fold into the value. Commented lines are
    returned separately by commented_lines() for the apply-line checks.
    """
    sections = {}
    current = None
    pending = None
    for raw in text.splitlines():
        line = raw.rstrip()
        if pending is not None:
            line = pending + " " + line.strip()
            pending = None
        if line.endswith("\\"):
            pending = line[:-1].rstrip()
            continue
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        m = re.match(r"^\[(.+)\]$", stripped)
        if m:
            current = m.group(1)
            sections.setdefault(current, [])
            continue
        if "=" in stripped and current is not None:
            key, value = stripped.split("=", 1)
            sections[current].append((key.strip(), value.strip()))
    return sections


def values(sections, section, key):
    return [v for k, v in sections.get(section, []) if k == key]


def commented_lines(text):
    return [ln.strip().lstrip("#").strip()
            for ln in text.splitlines() if ln.strip().startswith("#")]


class ZombieCloseWiringTest(unittest.TestCase):
    def test_service_pins_identity_and_scope(self):
        self.assertTrue(SERVICE.is_file(), SERVICE.name)
        text = SERVICE.read_text(encoding="utf-8")
        sections = parse_unit(text)
        self.assertEqual(values(sections, "Service", "Type"), ["oneshot"])
        # Identity pin: system-unit misinstall must not run as root.
        self.assertEqual(values(sections, "Service", "User"), ["collin"])
        self.assertEqual(values(sections, "Service", "Group"), ["collin"])
        self.assertIn("HOME=/home/collin",
                      values(sections, "Service", "Environment"))
        self.assertEqual(values(sections, "Install", "WantedBy"),
                         ["default.target"])
        self.assertIn(SCOPE_MARKER, text)
        self.assertNotIn("/root/", text)

    def test_service_active_line_is_dry_run_apply_line_is_gated(self):
        text = SERVICE.read_text(encoding="utf-8")
        sections = parse_unit(text)
        execs = values(sections, "Service", "ExecStart")
        self.assertEqual(len(execs), 1, execs)
        active = execs[0]
        # Default stage: dry-run. No -apply anywhere in the active line.
        self.assertNotIn("-apply", active)
        self.assertIn("%h/.local/bin/bridge sched close-zombies", active)
        self.assertIn("flock -n " + LOCK, active)
        # Apply stage exists only as a commented line carrying both
        # -apply and the explicit ack; swapping lines is the enable act.
        apply_lines = [ln for ln in commented_lines(text)
                       if ln.startswith("ExecStart=") and "-apply" in ln]
        self.assertEqual(len(apply_lines), 1, apply_lines)
        self.assertIn("-apply-ack " + ACK, apply_lines[0])
        self.assertIn("%h/.local/bin/bridge sched close-zombies",
                      apply_lines[0])
        self.assertIn("flock -n " + LOCK, apply_lines[0])
        # Rollback + ack-env alternative documented in the unit itself.
        self.assertIn(ACK_ENV, text)
        self.assertIn("disable --now bridge-zombieclose.timer", text)
        # Audit run record location documented (state dir default).
        self.assertIn(".local/state/bridge/zombie-closeout.jsonl", text)
        self.assertIn(AUDIT_ENV, text)

    def test_timer_hourly_points_at_service(self):
        self.assertTrue(TIMER.is_file(), TIMER.name)
        text = TIMER.read_text(encoding="utf-8")
        sections = parse_unit(text)
        self.assertEqual(values(sections, "Timer", "Unit"),
                         ["bridge-zombieclose.service"])
        self.assertEqual(values(sections, "Install", "WantedBy"),
                         ["timers.target"])
        # Hourly: <=1h latency vs the 6h stalled threshold; a pass is
        # bounded by the CLI 10min timeout so passes cannot stack.
        self.assertEqual(values(sections, "Timer", "OnCalendar"),
                         ["hourly"])
        self.assertEqual(values(sections, "Timer", "Persistent"),
                         ["true"])
        self.assertIn("6h", text)

    def test_cron_twin_absolute_paths_dry_run_default(self):
        self.assertTrue(CRON_FILE.is_file(), CRON_FILE.name)
        text = CRON_FILE.read_text(encoding="utf-8")
        self.assertIn("SHELL=/bin/sh", text)
        self.assertIn('MAILTO=""', text)
        self.assertNotIn("%h", text)
        self.assertNotIn("/root/", text)
        active = [ln for ln in text.splitlines()
                  if ln.strip() and not ln.strip().startswith("#")
                  and "=" not in ln.split()[0]]
        self.assertEqual(len(active), 1, active)
        line = active[0]
        fields = line.split()
        # Hourly at minute 17 (off the :00 pile-up), user collin.
        self.assertEqual(fields[:6], ["17", "*", "*", "*", "*", "collin"])
        self.assertIn("/home/collin/.local/bin/bridge sched close-zombies",
                      line)
        self.assertIn("flock -n " + LOCK, line)
        self.assertIn(">> /home/collin/.local/state/bridge/"
                      "zombie-close.log 2>&1", line)
        # Default stage dry-run in cron too.
        self.assertNotIn("-apply", line)
        apply_lines = [ln for ln in commented_lines(text)
                       if "close-zombies" in ln and "-apply" in ln]
        self.assertEqual(len(apply_lines), 1, apply_lines)
        self.assertIn("-apply-ack " + ACK, apply_lines[0])
        self.assertIn("/home/collin/.local/bin/bridge", apply_lines[0])
        # Exactly-one-scheduler + rollback documented.
        self.assertIn("bridge-zombieclose.timer", text)
        self.assertIn(ACK_ENV, text)

    def test_cli_ack_gate_and_audit_env_exist_in_code(self):
        cli = (ROOT / "cmd/bridge/sched_zombieclose.go").read_text(
            encoding="utf-8")
        # The ack the wiring carries must be the ack the CLI checks,
        # via flag or env; missing/unknown ack stays dry-run.
        self.assertIn(ACK, cli)
        self.assertIn(ACK_ENV, cli)
        self.assertIn("apply-ack", cli)
        self.assertIn(AUDIT_ENV, cli)
        report = (ROOT / "internal/sched/zombieclose.go").read_text(
            encoding="utf-8")
        for field in ('json:"mode', 'json:"apply_gate',
                      'json:"skipped"', 'json:"skipped_reasons',
                      'json:"rc'):
            self.assertIn(field, report, field)

    def test_makefile_target_and_phony(self):
        mk = (ROOT / "Makefile").read_text(encoding="utf-8")
        self.assertIn("test-zombieclose-wiring:", mk)
        self.assertIn("python3 deploy/test_zombieclose_wiring.py", mk)
        phony = mk.split("\n\n", 1)[0] if ".PHONY" in mk else ""
        # .PHONY block spans several continuation lines; search the
        # whole declaration region before the first target.
        decl = mk[:mk.index("\nall:")]
        self.assertIn("test-zombieclose-wiring", decl)
        self.assertTrue(phony or decl)

    def test_disk_reference_pattern_unchanged(self):
        # PASS_TO_PASS: the identity-pin reference unit keeps its pin.
        text = (SYSTEMD / "bridge-disk-retention.service").read_text(
            encoding="utf-8")
        sections = parse_unit(text)
        self.assertEqual(values(sections, "Service", "User"), ["collin"])
        self.assertIn("HOME=/home/collin",
                      values(sections, "Service", "Environment"))


if __name__ == "__main__":
    unittest.main()
