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
bridge-reconciler-owner, bridge-relay: User/Group/HOME pinned) instead
of hard-coding absolute paths the way bridge-collect-dash does (that
one shells into a container and has no %h to pin).

Extended 2026-12-25 to the remaining %h user-scope templates with the
same disease (no User=, %h=/root if mis-installed as system units):
bridge-channel-health-probe (installer drives systemctl --user into
~/.config/systemd/user), bridge-dash (no installer in repo; docs drive
systemctl --user, WantedBy=default.target) and bridge-deploy-agent
(installer is explicitly a systemd *user* unit; it renders only the
repo path token, the %h state/db/env paths stay). Same pin, same
reasoning; per-unit install evidence is in each unit's scope comment.

Explicit exemption: bridge-path-selfcheck is a system unit by design
(deploy/path-selfcheck-timer.sh defaults SCOPE=system, installs into
/etc/systemd/system, requires root, root-owned 0600 env file) and its
installer renders the template's single %h token to the actual
checkout path at install time, so there is no %h left to expand to
/root and pinning User=collin would break reading the env file. The
exemption test below locks that rendering contract instead: exactly
one %h token in the template, installer replaces exactly that token,
system scope stays the default. Do not "fix" it by pinning identity.

Wired as Makefile target test-disk-unit-scope; also runnable directly:
python3 deploy/test_disk_unit_scope.py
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

# Non-disk %h user-scope templates pinned the same way (2026-12-25).
NON_DISK_PINNED_SERVICES = (
    "bridge-channel-health-probe.service",
    "bridge-dash.service",
    "bridge-deploy-agent.service",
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

    def test_non_disk_services_pin_identity_and_scope(self):
        # Same assertions as the disk class: identity pin is the fix,
        # documented scope stays user unit, no /root/ paths.
        for name in NON_DISK_PINNED_SERVICES:
            with self.subTest(unit=name):
                text = (SYSTEMD / name).read_text(encoding="utf-8")
                sections = parse_unit(text)
                self.assertEqual(values(sections, "Service", "User"),
                                 ["collin"], name)
                self.assertEqual(values(sections, "Service", "Group"),
                                 ["collin"], name)
                self.assertIn("HOME=/home/collin",
                              values(sections, "Service", "Environment"),
                              name)
                self.assertEqual(values(sections, "Install", "WantedBy"),
                                 ["default.target"], name)
                self.assertIn(SCOPE_MARKER, text, name)
                self.assertNotIn("/root/", text, name)
                # The pin only matters because %h is still in use; if a
                # future edit removes every %h, revisit instead of
                # silently keeping a now-meaningless identity pin.
                self.assertIn("%h", text, name)

    def test_non_disk_execstart_targets_exist_via_home_mapping(self):
        # channel-health-probe / deploy-agent: %h/bridge/deploy/... must
        # name a real file in this checkout (deploy-agent's installer
        # renders that token only for non-standard checkouts; the
        # standard %h expansion must land on the deployed script).
        for name in ("bridge-channel-health-probe.service",
                     "bridge-deploy-agent.service"):
            with self.subTest(unit=name):
                sections = parse_unit(
                    (SYSTEMD / name).read_text(encoding="utf-8"))
                execs = values(sections, "Service", "ExecStart")
                self.assertEqual(len(execs), 1, name)
                scripts = re.findall(r"%h/bridge/(deploy/[\w./-]+)",
                                     execs[0])
                self.assertEqual(len(scripts), 1, (name, execs[0]))
                self.assertTrue((ROOT / scripts[0]).is_file(),
                                (name, scripts[0]))
        # dash runs the installed binary, not a repo script: lock the
        # %h binary/state shape the pin protects.
        sections = parse_unit(
            (SYSTEMD / "bridge-dash.service").read_text(encoding="utf-8"))
        execs = values(sections, "Service", "ExecStart")
        self.assertEqual(len(execs), 1)
        self.assertTrue(execs[0].startswith("%h/.local/bin/bridge dash "),
                        execs[0])
        self.assertIn("%h/.local/state/bridge/dash-history.jsonl", execs[0])

    def test_channel_health_timer_points_at_its_service(self):
        timer = SYSTEMD / "bridge-channel-health-probe.timer"
        sections = parse_unit(timer.read_text(encoding="utf-8"))
        self.assertEqual(values(sections, "Timer", "Unit"),
                         ["bridge-channel-health-probe.service"])
        self.assertEqual(values(sections, "Install", "WantedBy"),
                         ["timers.target"])

    def test_path_selfcheck_rendering_exemption_locked(self):
        # Exemption, not an oversight: system unit by design, installer
        # renders the single %h token to the actual checkout, root-owned
        # env file. Pinning User=collin here would break the env read;
        # instead lock the rendering contract so the exemption cannot
        # silently rot (e.g. a second %h sneaking into the template, or
        # the installer dropping the render step).
        text = (SYSTEMD / "bridge-path-selfcheck.service").read_text(
            encoding="utf-8")
        sections = parse_unit(text)
        token = "%h/bridge/deploy/path-selfcheck.py"
        # Directive lines only: the template's own comments also mention
        # the %h token when documenting the rendering.
        directives = "\n".join(
            line for line in text.splitlines()
            if not line.lstrip().startswith("#"))
        self.assertEqual(directives.count("%h"), 1, directives)
        self.assertIn(token, values(sections, "Service", "ExecStart")[0])
        self.assertEqual(values(sections, "Service", "User"), [])
        self.assertEqual(values(sections, "Service", "EnvironmentFile"),
                         ["-/etc/bridge/path-selfcheck.env"])
        installer = (ROOT / "deploy/path-selfcheck-timer.sh").read_text(
            encoding="utf-8")
        self.assertIn("SCOPE=system", installer)
        self.assertIn("UNIT_DIR=/etc/systemd/system", installer)
        # render_service must keep replacing exactly that token with the
        # checkout path (and fail closed when the token is missing).
        self.assertIn('"%s" not in text' % token, installer)
        self.assertIn('text.replace("%s",' % token, installer)
        timer = parse_unit((SYSTEMD / "bridge-path-selfcheck.timer")
                           .read_text(encoding="utf-8"))
        self.assertEqual(values(timer, "Timer", "Unit"),
                         ["bridge-path-selfcheck.service"])
        self.assertEqual(values(timer, "Install", "WantedBy"),
                         ["timers.target"])

    def test_collect_dash_reference_pattern_unchanged(self):
        # PASS_TO_PASS: the same-batch reference unit already uses an
        # absolute path and no %h; this change must not churn it.
        text = (SYSTEMD / "bridge-collect-dash.service").read_text(
            encoding="utf-8")
        self.assertNotIn("%h", text)
        self.assertIn("/home/collin/.local/state/bridge/", text)


if __name__ == "__main__":
    unittest.main()
