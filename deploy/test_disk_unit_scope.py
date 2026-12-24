#!/usr/bin/env python3
"""Disk/retention systemd unit scope guard (fail-first, 2026-12-24).

Problem: the disk/retention services use the %h specifier (script path,
heartbeat, --root) but carried no User=/Group=. Installed as user units
(the documented scope: WantedBy=default.target, installers drive
``systemctl --user``) %h resolves to the owner's home and everything
works. Installed as system units (retention-converge.sh disables both
scopes, so system copies exist in the wild) the same template runs as
root, %h expands to /root, the script/heartbeat/root paths point into
/root, and the tools' expanduser("~/.local/...") state defaults follow.

Fix pinned by this test: every disk/retention service template carries
User=collin + Group=collin + Environment=HOME=/home/collin plus an
explicit install-scope comment. Per systemd.exec(5) User= is valid in
both scopes when it names the user manager's own user, so the user-unit
install path (and the disk-retention installer's %h heartbeat check and
the wiring test's %h remap) keep working unchanged, while a system-unit
install now runs as collin with %h=/home/collin instead of /root.
This mirrors the resident system units (bridge-laneq-owner/sink,
bridge-reconciler-owner, bridge-relay: User/Group/HOME pinned) and
keeps %h like the other user-scope templates (channel-health-probe,
dash, deploy-agent) instead of hard-coding absolute paths the way
bridge-collect-dash does (that one shells into a container and has no
%h to pin).

Not wired into Makefile/merge-gate yet (that file is outside this
change's scope); run directly: python3 deploy/test_disk_unit_scope.py
Suggested wiring: a test-disk-unit-scope Makefile target next to
test-disk-retention-wiring, added to the same aggregate list.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SYSTEMD = ROOT / "deploy/systemd"

# Disk/retention class: the only services this guard governs.
DISK_SERVICES = (
    "bridge-disk-memory-governance.service",
    "bridge-disk-retention.service",
    "bridge-disk-watermark-governor.service",
    "bridge-image-retention.service",
    "bridge-session-archive-retention.service",
    "bridge-session-backups-retention.service",
    "bridge-transcript-retention.service",
)

SCOPE_MARKER = "install scope: user unit"


def parse_unit(text):
    """Return {section: [(key, value), ...]} ignoring comments/blanks.

    Continuation lines (trailing backslash) are folded into the value.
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


class DiskUnitScopeTest(unittest.TestCase):
    def test_disk_services_pin_identity_and_scope(self):
        for name in DISK_SERVICES:
            with self.subTest(unit=name):
                text = (SYSTEMD / name).read_text(encoding="utf-8")
                sections = parse_unit(text)
                # Identity pin: the actual fix. Without it a system-unit
                # install expands %h to /root.
                self.assertEqual(values(sections, "Service", "User"),
                                 ["collin"], name)
                self.assertEqual(values(sections, "Service", "Group"),
                                 ["collin"], name)
                self.assertIn("HOME=/home/collin",
                              values(sections, "Service", "Environment"),
                              name)
                # Documented scope stays user unit; the pin only makes a
                # system install harmless, it does not re-scope the unit.
                self.assertEqual(values(sections, "Install", "WantedBy"),
                                 ["default.target"], name)
                self.assertIn(SCOPE_MARKER, text, name)
                # No path may hard-code root's home.
                self.assertNotIn("/root/", text, name)

    def test_disk_execstart_scripts_exist_via_home_mapping(self):
        # %h/bridge/... must name a real script in this checkout, so the
        # pinned %h=/home/collin expansion lands on the deployed tool.
        for name in DISK_SERVICES:
            with self.subTest(unit=name):
                sections = parse_unit(
                    (SYSTEMD / name).read_text(encoding="utf-8"))
                execs = values(sections, "Service", "ExecStart")
                self.assertEqual(len(execs), 1, name)
                scripts = re.findall(r"%h/bridge/(deploy/[\w.-]+\.py)",
                                     execs[0])
                self.assertEqual(len(scripts), 1, (name, execs[0]))
                self.assertTrue((ROOT / scripts[0]).is_file(),
                                (name, scripts[0]))

    def test_disk_timers_point_at_their_service(self):
        for name in DISK_SERVICES:
            timer = SYSTEMD / name.replace(".service", ".timer")
            with self.subTest(timer=timer.name):
                self.assertTrue(timer.is_file(), timer.name)
                sections = parse_unit(timer.read_text(encoding="utf-8"))
                self.assertEqual(values(sections, "Timer", "Unit"),
                                 [name], timer.name)
                self.assertEqual(values(sections, "Install", "WantedBy"),
                                 ["timers.target"], timer.name)

    def test_collect_dash_reference_pattern_unchanged(self):
        # PASS_TO_PASS: the same-batch reference unit already uses an
        # absolute path and no %h; this change must not churn it.
        text = (SYSTEMD / "bridge-collect-dash.service").read_text(
            encoding="utf-8")
        self.assertNotIn("%h", text)
        self.assertIn("/home/collin/.local/state/bridge/", text)


if __name__ == "__main__":
    unittest.main()
