#!/usr/bin/env python3
"""Contract tests for scripts/cred-direct-traffic-sample.py.

Pins the hand-off to scripts/cred-direct-traffic-evidence.py: raw cumulative
rx/tx counters in the documented three-line format, counter resets preserved
(so the evaluator can return UNKNOWN), missing interface = setup error, and a
really collected log evaluating as PASS.
"""
import contextlib
import importlib.util
import io
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "cred-direct-traffic-sample.py")
EVAL = os.path.join(HERE, "cred-direct-traffic-evidence.py")
TS_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$")


def load_tool():
    spec = importlib.util.spec_from_file_location("traffic_sample", TOOL)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def fake_net(root, rx=1000, tx=200):
    stats = os.path.join(root, "eth0", "statistics")
    os.makedirs(stats, exist_ok=True)
    with open(os.path.join(stats, "rx_bytes"), "w", encoding="ascii") as fh:
        fh.write(str(rx))
    with open(os.path.join(stats, "tx_bytes"), "w", encoding="ascii") as fh:
        fh.write(str(tx))
    return root


def run(args):
    return subprocess.run([sys.executable] + args, capture_output=True, text=True)


def case_format(tmp):
    root = fake_net(os.path.join(tmp, "format"))
    out = os.path.join(tmp, "format.log")
    proc = run([TOOL, "--sysfs-root", root, "--samples", "3", "--interval", "0.01",
                "--out", out])
    assert proc.returncode == 0, proc.stderr
    lines = [ln for ln in open(out, encoding="utf-8").read().splitlines()
             if ln and not ln.startswith("#")]
    assert len(lines) == 4 * 3, lines
    for i in range(0, len(lines), 3):
        assert TS_RE.match(lines[i]), lines[i]
        assert lines[i + 1] == "1000" and lines[i + 2] == "200", lines[i:i + 3]
    print("case %-28s samples=4 rc=0" % "format")


def case_evaluator(tmp):
    root = fake_net(os.path.join(tmp, "eval"), rx=500, tx=50)
    out = os.path.join(tmp, "eval.log")
    proc = run([TOOL, "--sysfs-root", root, "--samples", "10", "--interval", "0.01",
                "--out", out])
    assert proc.returncode == 0, proc.stderr
    verdict = run([EVAL, out])
    assert verdict.returncode == 0, (verdict.stdout, verdict.stderr)
    assert "STATUS=PASS" in verdict.stdout, verdict.stdout
    assert "samples=10" in verdict.stdout, verdict.stdout
    print("case %-28s STATUS=PASS rc=0" % "evaluator-pass")


def case_missing_iface(tmp):
    proc = run([TOOL, "--sysfs-root", os.path.join(tmp, "empty"), "--samples", "1",
                "--interval", "0"])
    assert proc.returncode == 2, (proc.returncode, proc.stdout, proc.stderr)
    assert "cannot read" in proc.stderr, proc.stderr
    assert "STATUS=PASS" not in proc.stdout
    print("case %-28s rc=2" % "missing-iface")


def case_reset_preserved(tmp):
    mod = load_tool()
    values = iter([100, 10, 90, 8, 200, 9])
    stamps = iter(["2026-12-23T00:00:00Z", "2026-12-23T00:01:00Z",
                   "2026-12-23T00:02:00Z"])
    out = io.StringIO()
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        rc = mod.collect("/fake", "eth0", 2, 0, out,
                         read=lambda path: next(values),
                         now=lambda: next(stamps),
                         sleep=lambda seconds: None)
    assert rc == 0, rc
    assert "counter reset" in err.getvalue(), err.getvalue()
    assert "90\n8\n" in out.getvalue(), out.getvalue()
    print("case %-28s reset-kept rc=0" % "counter-reset")


def case_arg_errors(tmp):
    for args, name in ((["--samples", "0"], "samples-zero"),
                       (["--interval", "-1"], "interval-negative"),
                       (["--out", os.path.join(tmp, "no", "such", "dir", "x.log")],
                        "unwritable-out")):
        proc = run([TOOL] + args)
        assert proc.returncode == 2, (name, proc.returncode, proc.stderr)
    print("case %-28s all rc=2" % "arg-errors")


def main():
    with tempfile.TemporaryDirectory(prefix="traffic-sample-test-") as tmp:
        case_format(tmp)
        case_evaluator(tmp)
        case_missing_iface(tmp)
        case_reset_preserved(tmp)
        case_arg_errors(tmp)
    print("TRAFFIC_SAMPLE_TEST_PASS cases=5")
    return 0


if __name__ == "__main__":
    sys.exit(main())
