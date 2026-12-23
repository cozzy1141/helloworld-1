#!/usr/bin/env python3
"""Tests for deploy/claude-transcript-sync.py (no network / no real executor).

Covers the incremental + zstd + metering surface:
  * multi-frame zstd assembly and half-frame discard;
  * offset resume planning (inode/size guards);
  * persisted per-lane offset state;
  * rsync --stats parsing with unit suffixes;
  * an end-to-end tar pull: full first round, append-only second round,
    and resume after a deliberately truncated transfer.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import shlex
import sys
import tempfile
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_SCRIPT = _HERE / "claude-transcript-sync.py"

_FAKE_SSH = r'''#!/usr/bin/env python3
import json, os, subprocess, sys, threading
args = sys.argv[1:]
host, rest = args[0], args[1:]
remote = " ".join(rest)
p = subprocess.Popen(["/bin/sh", "-c", remote],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE)
counts = {"in": 0, "out": 0}
cap = {"hit": False}
def feed():
    while True:
        b = sys.stdin.buffer.read(65536)
        if not b: break
        counts["in"] += len(b)
        p.stdin.write(b); p.stdin.flush()
    p.stdin.close()
def drain():
    limit = int(os.environ.get("FAKE_SSH_MAXOUT") or 0)
    capped = limit and "tail -c" in remote
    while True:
        b = p.stdout.read(65536)
        if not b: break
        if capped and counts["out"] + len(b) > limit:
            b = b[:limit - counts["out"]]
        counts["out"] += len(b)
        sys.stdout.buffer.write(b); sys.stdout.buffer.flush()
        if capped and counts["out"] >= limit:
            cap["hit"] = True
            p.kill(); break
t1 = threading.Thread(target=feed); t2 = threading.Thread(target=drain)
t1.start(); t2.start(); t1.join(); t2.join(); rc = p.wait()
if cap["hit"]:
    rc = 1
with open(os.environ["FAKE_SSH_COUNTER"], "a") as f:
    f.write(json.dumps({"cmd": remote[:160], "in": counts["in"],
                        "out": counts["out"]}) + "\n")
sys.exit(rc)
'''


def load_module():
    spec = importlib.util.spec_from_file_location("transcript_sync", _SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="ts-test-")
        self.base = self.tmp.name
        self.m = load_module()
        self.m.STATE = os.path.join(self.base, "state")
        self.m.LOG = os.path.join(self.m.STATE, "sync.log")
        os.makedirs(self.m.STATE)
        self.m._OFFSETS = None
        self.m._OFFSETS_DIRTY = False
        self.m._METER.clear()
        self.m._CAPS.clear()
        self.m._RSYNC_ZSTD.clear()

    def tearDown(self):
        self.tmp.cleanup()


class Pure(Base):
    def test_zstd_frames_and_truncated_frame(self):
        payload = b"hello\n" * 5000
        frames = b"".join(self.m.zstd_compress(payload[i:i + 7777])
                          for i in range(0, len(payload), 7777))
        out = []
        wire, raw, complete = self.m.zstd_frames_decompress(
            io.BytesIO(frames), out.append)
        self.assertTrue(complete)
        self.assertEqual(b"".join(out), payload)
        self.assertEqual(raw, len(payload))
        self.assertEqual(wire, len(frames))

        # 第二帧故意截半：第一帧保留，半帧必须丢弃
        f1 = self.m.zstd_compress(payload[:10000])
        f2 = self.m.zstd_compress(payload[10000:20000])
        out = []
        _, raw2, complete2 = self.m.zstd_frames_decompress(
            io.BytesIO(f1 + f2[:2]), out.append)
        self.assertFalse(complete2)
        self.assertEqual(b"".join(out), payload[:raw2])
        self.assertEqual(raw2, 10000)

    def test_stream_roundtrip(self):
        payload = os.urandom(300000)
        comp = io.BytesIO()
        raw, wire = self.m.zstd_stream_compress(io.BytesIO(payload), comp)
        self.assertEqual(raw, len(payload))
        dec = io.BytesIO()
        wire2, raw2 = self.m.zstd_stream_decompress(
            io.BytesIO(comp.getvalue()), dec)
        self.assertEqual(raw2, len(payload))
        self.assertEqual(wire, wire2)
        self.assertEqual(dec.getvalue(), payload)

    def test_plan_pull_offset(self):
        st = {"offset": 100, "size": 200, "mtime": 10, "ino": "1:2"}
        self.assertEqual(self.m.plan_pull_offset(st, 100, 200, 10, "1:2"),
                         (100, "resume"))
        self.assertEqual(self.m.plan_pull_offset(None, 0, 200, 10, "1:2")[0], 0)
        self.assertEqual(self.m.plan_pull_offset(st, 100, 200, 10, "1:3")[0], 0)
        self.assertEqual(self.m.plan_pull_offset(st, 100, 90, 10, "1:2")[0], 0)
        # local prefix already landed but state was not saved: resume there
        self.assertEqual(self.m.plan_pull_offset(st, 150, 200, 10, "1:2")[0],
                         150)

    def test_plan_push_offset(self):
        st = {"offset": 100, "size": 200, "mtime": 10, "ino": "1:2"}
        self.assertEqual(self.m.plan_push_offset(st, 200, 100, "1:2"),
                         (100, "resume-remote"))
        self.assertEqual(self.m.plan_push_offset(st, 200, 120, "1:2"),
                         (120, "resume-remote"))
        self.assertIsNone(self.m.plan_push_offset(st, 200, 250, "1:2")[0])
        self.assertIsNone(self.m.plan_push_offset(st, 200, 100, "1:3")[0])

    def test_offset_state_persists(self):
        self.m.offset_set("k", 12, 34, 56, "7:8")
        self.m.save_offsets()
        self.m._OFFSETS = None
        self.assertEqual(self.m.offset_get("k")["offset"], 12)
        self.assertEqual(self.m.offset_get("k")["ino"], "7:8")

    def test_rsync_stat_with_unit_suffix(self):
        text = ("Total file size: 1,229,600 bytes\n"
                "Total transferred file size: 1,229,600 bytes\n"
                "Literal data: 69,600 bytes\n"
                "Total bytes received: 179\n")
        self.assertEqual(self.m._rsync_stat(
            text, "total transferred file size"), 1229600)
        self.assertEqual(self.m._rsync_stat(text, "literal data"), 69600)
        self.assertEqual(self.m._rsync_stat(
            text, "total bytes received"), 179)


class TarEndToEnd(Base):
    def setUp(self):
        super().setUp()
        self.bin = os.path.join(self.base, "bin")
        os.makedirs(self.bin)
        self.fake_ssh = os.path.join(self.bin, "ssh")
        with open(self.fake_ssh, "w") as f:
            f.write(_FAKE_SSH)
        os.chmod(self.fake_ssh, 0o755)
        self.counter = os.path.join(self.base, "counter.jsonl")
        os.environ["FAKE_SSH_COUNTER"] = self.counter
        self.remote_root = os.path.join(self.base, "remote", ".claude",
                                        "projects")
        self.local_root = os.path.join(self.base, "local", ".claude",
                                       "projects")
        self.project = "-work-e2e"
        self.local_project = "-home-collin-e2e"
        os.makedirs(os.path.join(self.remote_root, self.project))
        os.makedirs(self.local_root)
        self.remote_file = os.path.join(self.remote_root, self.project,
                                        "session.jsonl")
        self.line = (json.dumps({"type": "user", "message": "x" * 200}) +
                     "\n").encode()
        with open(self.remote_file, "wb") as f:
            for _ in range(4000):
                f.write(self.line)
        self.m.LOCAL_ROOT = self.local_root
        self.m.ssh_base = lambda: [self.fake_ssh]
        self.m._ACTIVE = {"host": "fake", "port": 22}
        self.m.same_inode = lambda pid, path: False

        def local_nsenter(pid, script, *args, **kwargs):
            parts = ["/bin/sh", "-c", shlex.quote(script), "sh"]
            parts += [shlex.quote(a) for a in args]
            return " ".join(parts)
        self.m.nsenter_cmd = local_nsenter
        self.local_file = os.path.join(self.local_root, self.local_project,
                                       "session.jsonl")

    def pull(self):
        return self.m.tar_pull(os.getpid(), self.remote_root, self.project,
                               self.local_project)

    def test_full_then_incremental_then_resume(self):
        self.assertTrue(self.pull())
        self.assertEqual(Path(self.local_file).read_bytes(),
                         Path(self.remote_file).read_bytes())
        lane = self.local_project
        raw_before = self.m._METER[lane]["raw_in"]
        with open(self.remote_file, "ab") as f:
            for _ in range(300):
                f.write(self.line)
        appended = 300 * len(self.line)
        self.assertTrue(self.pull())
        raw_delta = self.m._METER[lane]["raw_in"] - raw_before
        self.assertEqual(raw_delta, appended)  # 只传新增，不重传全量
        self.assertGreater(self.m._METER[lane]["zstd_bytes"], 0)
        self.assertEqual(Path(self.local_file).read_bytes(),
                         Path(self.remote_file).read_bytes())

        # deliberately cut the wire mid-delta, then resume
        with open(self.remote_file, "ab") as f:
            for _ in range(2000):
                f.write(self.line)
        remote_size = os.path.getsize(self.remote_file)
        os.environ["FAKE_SSH_MAXOUT"] = "100"
        try:
            self.assertFalse(self.pull())
        finally:
            del os.environ["FAKE_SSH_MAXOUT"]
        mid = os.path.getsize(self.local_file)
        self.assertGreater(mid, remote_size - 2000 * len(self.line))
        self.assertLess(mid, remote_size)
        raw_before = self.m._METER[lane]["raw_in"]
        self.assertTrue(self.pull())
        self.assertEqual(self.m._METER[lane]["raw_in"] - raw_before,
                         remote_size - mid)  # 断线后只补剩余
        self.assertEqual(Path(self.local_file).read_bytes(),
                         Path(self.remote_file).read_bytes())

    def test_push_incremental(self):
        local_file = os.path.join(self.base, "local", "push.jsonl")
        with open(local_file, "wb") as f:
            for _ in range(1000):
                f.write(self.line)
        remote_dir = "push-lane"
        self.assertTrue(self.m.tar_push(
            os.getpid(), self.remote_root, remote_dir, local_file,
            os.getuid(), os.getgid()))
        remote_file = os.path.join(self.remote_root, remote_dir,
                                   "push.jsonl")
        self.assertEqual(Path(remote_file).read_bytes(),
                         Path(local_file).read_bytes())
        raw_before = self.m._METER[remote_dir]["raw_out"]
        with open(local_file, "ab") as f:
            for _ in range(300):
                f.write(self.line)
        appended = 300 * len(self.line)
        self.assertTrue(self.m.tar_push(
            os.getpid(), self.remote_root, remote_dir, local_file,
            os.getuid(), os.getgid()))
        self.assertEqual(self.m._METER[remote_dir]["raw_out"] - raw_before,
                         appended)  # 只推新增
        self.assertEqual(Path(remote_file).read_bytes(),
                         Path(local_file).read_bytes())


if __name__ == "__main__":
    unittest.main(verbosity=2)
