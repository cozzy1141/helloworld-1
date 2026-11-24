#!/usr/bin/env python3
"""本地 CPU 执行器：真子进程测试。全部离线，不碰 Colab。"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import cpu_runner  # noqa: E402


class CpuRunnerTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.work = cpu_runner.make_workdir(self.root / "work", "test")

    def tearDown(self):
        cpu_runner.cleanup_workdir(self.work)
        self._tmp.cleanup()

    def run_src(
        self,
        src: str,
        argv=None,
        *,
        timeout=5,
        artifact=True,
        limits=None,
        abort=None,
        on_spawn=None,
    ):
        out = self.work / "out.json" if artifact else None
        return cpu_runner.run_source(
            src,
            "source.py",
            argv or [],
            workdir=self.work,
            timeout=timeout,
            artifact_path=out,
            limits=limits,
            abort=abort,
            on_spawn=on_spawn,
        )

    def test_print_ok(self):
        r = self.run_src("print('hello-cpu')\n")
        self.assertEqual(r["exit_code"], 0)
        self.assertIn("hello-cpu", r["stdout"])
        self.assertFalse(r["timed_out"])
        self.assertGreaterEqual(r["duration_s"], 0)

    def test_sys_exit_code(self):
        r = self.run_src("import sys; sys.exit(3)\n")
        self.assertEqual(r["exit_code"], 3)

    def test_uncaught_exception(self):
        r = self.run_src("raise RuntimeError('boom')\n")
        self.assertEqual(r["exit_code"], 1)
        self.assertIn("RuntimeError: boom", r["stderr"])
        self.assertIn("Traceback", r["stderr"])

    def test_syntax_error(self):
        r = self.run_src("def broken(:\n")
        self.assertNotEqual(r["exit_code"], 0)
        self.assertIn("SyntaxError", r["stderr"])

    def test_timeout_kills_whole_process_group(self):
        src = (
            "import os, subprocess, sys, time\n"
            "child = subprocess.Popen([sys.executable, '-c', 'import time;time.sleep(30)'])\n"
            "open('pids.txt', 'w').write(f'{os.getpid()} {child.pid}')\n"
            "time.sleep(30)\n"
        )
        t0 = time.monotonic()
        r = self.run_src(src, timeout=1)
        wall = time.monotonic() - t0
        self.assertTrue(r["timed_out"])
        self.assertEqual(r["exit_code"], -9)
        self.assertLess(wall, 6, "超时必须真的杀掉进程组，而不是等 30 秒")
        pgid = int((self.work / "pids.txt").read_text().split()[0])
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            try:
                os.killpg(pgid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.05)
        else:
            self.fail("超时后进程组仍有残留")

    def test_artifact_json_roundtrip(self):
        src = (
            "import json, sys\n"
            "p = sys.argv[sys.argv.index('--out') + 1]\n"
            "open(p, 'w').write(json.dumps({'answer': 42}))\n"
            "print('wrote')\n"
        )
        r = self.run_src(src, ["--out", str(self.work / "out.json")])
        parsed = cpu_runner.extract_local(r, self.work / "out.json")
        self.assertEqual(parsed["rc"], 0)
        self.assertEqual(parsed["artifact"], {"answer": 42})
        self.assertIn("wrote", parsed["tail"])

    def test_artifact_over_cap_is_truncated(self):
        src = (
            "import sys\n"
            "p = sys.argv[sys.argv.index('--out') + 1]\n"
            "open(p, 'w').write('x' * (2 * 1024 * 1024 + 100))\n"
        )
        r = self.run_src(src, ["--out", str(self.work / "out.json")])
        parsed = cpu_runner.extract_local(r, self.work / "out.json")
        self.assertTrue(parsed["artifact"]["_truncated"])
        self.assertIn("_unparsed", parsed["artifact"])

    def test_artifact_symlink_rejected(self):
        target = self.root / "secret.json"
        target.write_text('{"secret": 1}')
        src = (
            "import os, sys\n"
            "p = sys.argv[sys.argv.index('--out') + 1]\n"
            f"os.symlink({str(target)!r}, p)\n"
        )
        self.run_src(src, ["--out", str(self.work / "out.json")])
        self.assertIsNone(cpu_runner.read_artifact(self.work / "out.json"))

    def test_stdout_cap_and_marker(self):
        src = f"print('x' * {cpu_runner.CPU_LOG_CAP_BYTES + 256})\n"
        r = self.run_src(src)
        self.assertTrue(r["truncated"])
        self.assertIn("…(truncated)", r["stdout"])
        self.assertLessEqual(len(r["stdout"].encode()), cpu_runner.CPU_LOG_CAP_BYTES + 100)

    def test_env_is_scrubbed_and_cwd_home_isolated(self):
        keys = ("COLAB_LAB_PASS", "ADMIN_PASS", "PYTHONPATH")
        saved = {k: os.environ.get(k) for k in keys}
        os.environ["COLAB_LAB_PASS"] = "secret-pass"
        os.environ["ADMIN_PASS"] = "admin-pass"
        os.environ["PYTHONPATH"] = "/tmp/evil"
        try:
            src = (
                "import json, os\n"
                "print(json.dumps({'env': dict(os.environ), 'cwd': os.getcwd(),\n"
                "                  'home': os.environ.get('HOME')}))\n"
            )
            r = self.run_src(src)
        finally:
            for key, value in saved.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
        data = json.loads(r["stdout"].splitlines()[0])
        env = data["env"]
        for key in ("COLAB_LAB_PASS", "ADMIN_PASS", "PYTHONPATH"):
            self.assertNotIn(key, env, f"{key} 不能泄漏给 CPU 子进程")
        self.assertEqual(Path(data["cwd"]).resolve(), self.work.resolve())
        self.assertEqual(Path(data["home"]).resolve(), self.work.resolve())
        self.assertEqual(env["COLAB_LAB_DEVICE"], "cpu")
        self.assertEqual(env["COLAB_LAB_OUT"], str(self.work / "out.json"))

    def test_isolated_mode_ignores_pythonpath_sitecustomize(self):
        evil = self.root / "evil"
        evil.mkdir()
        (evil / "sitecustomize.py").write_text("print('LEAKED-SITE')\n")
        old = os.environ.get("PYTHONPATH")
        os.environ["PYTHONPATH"] = str(evil)
        try:
            src = "import sitecustomize\n" "print(sitecustomize.__file__)\n"
            r = self.run_src(src)
        finally:
            if old is None:
                os.environ.pop("PYTHONPATH", None)
            else:
                os.environ["PYTHONPATH"] = old
        self.assertNotIn(
            "LEAKED-SITE", r["stdout"], "父进程 PYTHONPATH 里的 sitecustomize 不能被执行"
        )
        self.assertNotIn(str(evil), r["stdout"], "-I 必须忽略外部 PYTHONPATH")
        self.assertEqual(r["exit_code"], 0)

    def test_rlimit_fsize_stops_huge_write_without_crashing_harness(self):
        src = (
            "f = open('big.bin', 'wb')\n"
            "for _ in range(200):\n"
            "    f.write(b'x' * (1024 * 1024))\n"
            "    f.flush()\n"
        )
        r = self.run_src(src, limits={"fsize_bytes": 1024 * 1024, "mem_bytes": 1024**3})
        self.assertNotEqual(r["exit_code"], 0)
        self.assertLess((self.work / "big.bin").stat().st_size, 10 * 1024 * 1024)

    def test_rlimit_as_raises_memory_error(self):
        src = "x = bytearray(8 * 1024**3)\n"
        r = self.run_src(src, limits={"mem_bytes": 512 * 1024**2})
        self.assertNotEqual(r["exit_code"], 0)
        self.assertIn("MemoryError", r["stderr"])

    def test_abort_event_terminates_quickly(self):
        abort = threading.Event()
        src = "import time; print('started', flush=True); time.sleep(30)\n"
        timer = threading.Timer(0.25, abort.set)
        timer.start()
        try:
            t0 = time.monotonic()
            r = self.run_src(src, timeout=20, abort=abort)
            wall = time.monotonic() - t0
        finally:
            timer.cancel()
        self.assertTrue(r["aborted"])
        self.assertLess(wall, 6)
        self.assertIn("started", r["stdout"])

    def test_on_spawn_receives_process(self):
        seen = []
        self.run_src("print('x')\n", on_spawn=lambda p: seen.append(p.pid))
        self.assertEqual(len(seen), 1)
        self.assertGreater(seen[0], 0)

    def test_extract_local_invalid_json(self):
        path = self.work / "out.json"
        path.write_text("not json at all")
        parsed = cpu_runner.extract_local({"stdout": "tail", "stderr": "", "exit_code": 0}, path)
        self.assertEqual(parsed["rc"], 0)
        self.assertEqual(parsed["artifact"]["_unparsed"], "not json at all")
        self.assertEqual(parsed["tail"], "tail")

    def test_missing_artifact_is_none(self):
        r = self.run_src("print('no artifact')\n", artifact=True)
        parsed = cpu_runner.extract_local(r, self.work / "out.json")
        self.assertEqual(parsed["rc"], 0)
        self.assertIsNone(parsed["artifact"])

    def test_background_child_is_reaped_after_normal_exit(self):
        """主进程正常退出后，后台子孙也必须被收掉（它们仍在同一进程组）。"""
        src = (
            "import subprocess, sys\n"
            "p = subprocess.Popen([sys.executable, '-c', 'import time;time.sleep(30)'])\n"
            "print(p.pid, flush=True)\n"
        )
        r = self.run_src(src, artifact=False)
        self.assertEqual(r["exit_code"], 0)
        pid = int(r["stdout"].strip().splitlines()[-1])
        deadline = time.time() + 3
        while time.time() < deadline:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            time.sleep(0.05)
        self.fail("正常退出后后台子进程仍存活")

    def test_limits_apply_via_launcher(self):
        """rlimit 由启动器在 exec 前设置，不依赖 preexec_fn。"""
        r = self.run_src(
            "import resource\nprint(resource.getrlimit(resource.RLIMIT_NOFILE)[0])\n",
            limits={"nofile": 64, "mem_bytes": 512 * 1024**2},
            artifact=False,
        )
        self.assertEqual(r["exit_code"], 0)
        self.assertEqual(r["stdout"].strip(), "64")


if __name__ == "__main__":
    unittest.main(verbosity=2)
