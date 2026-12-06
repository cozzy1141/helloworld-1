#!/usr/bin/env python3
"""keepalive 脚本与执行端策略文件的静态一致性测试。

不启动真实代理：proxy keepalive 只在 stub 的 pgrep（报未运行）+
setsid（只记录参数、不 exec 真进程）环境下运行，核对从
backends.json 动态推导的 --upstream 列表与空推导 abort 路径；
其余用例只读脚本/策略文件，核对 pgrep 模式、proxy_port
与 relay 后端映射（脚本 ↔ rotation_controller.DEFAULT_BACKENDS）。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import rotation_controller as rc  # noqa: E402

KEEPALIVE = ROOT / "harness" / "keepalive.sh"
PROXY_KEEPALIVE = ROOT / "harness" / "colab-proxy-keepalive.sh"
EXECUTOR_COLAB = ROOT / "harness" / "executor-colab.json"
RELAY_BACKENDS_DIR = ROOT / "harness" / "relay-backends"


def _stubbed_upstream_values(args: list[str]) -> list[str]:
    return [
        args[i + 1] for i, arg in enumerate(args) if arg == "--upstream" and i + 1 < len(args)
    ]


class KeepaliveScriptsTest(unittest.TestCase):
    def _run_proxy_keepalive_stubbed(self, backends_text: str | None):
        """在临时 HOME 下以 stub pgrep/setsid 跑 proxy keepalive。

        pgrep stub 恒报未运行（exit 1）；setsid stub 只把参数逐行写入
        STUB_CAPTURE 并退出，不 exec 任何真进程——故不会启动/重启代理，
        也不碰 19000。返回 (rc, setsid 参数列表或 None, keepalive.log, 输出)。
        """
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            home = root / "home"
            bridge = home / ".config" / "bridge"
            bridge.mkdir(parents=True)
            if backends_text is not None:
                (bridge / "backends.json").write_text(backends_text)
            stubbin = root / "bin"
            stubbin.mkdir()
            (stubbin / "pgrep").write_text("#!/bin/sh\nexit 1\n")
            (stubbin / "setsid").write_text(
                "#!/bin/sh\n"
                "for a in \"$@\"; do printf '%s\\n' \"$a\"; done > \"$STUB_CAPTURE\"\n"
            )
            for stub in (stubbin / "pgrep", stubbin / "setsid"):
                stub.chmod(0o755)
            capture = root / "capture.txt"
            env = dict(os.environ)
            env["HOME"] = str(home)
            env["PATH"] = str(stubbin) + os.pathsep + env.get("PATH", "")
            env["STUB_CAPTURE"] = str(capture)
            proc = subprocess.run(
                ["bash", str(PROXY_KEEPALIVE)],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=30,
                check=False,
            )
            args: list[str] | None = None
            if proc.returncode == 0:
                # 启动是后台子进程（setsid stub），等其写完捕获文件。
                deadline = time.time() + 5.0
                while time.time() < deadline:
                    if capture.exists():
                        lines = capture.read_text().splitlines()
                        if lines and lines[-1] == "--log-no-console":
                            args = lines
                            break
                    time.sleep(0.05)
                if args is None and capture.exists():
                    args = capture.read_text().splitlines()
            elif capture.exists():
                args = capture.read_text().splitlines()
            log_path = home / ".local" / "state" / "colab-lab" / "keepalive.log"
            log_text = log_path.read_text() if log_path.exists() else ""
            return proc.returncode, args, log_text, proc.stdout + proc.stderr

    def test_admin_pgrep_matches_module_entrypoint(self):
        """admin 已改为容器内 `python3 -m harness admin`：旧的
        `admin_app.py --port` 模式永远匹配不到，每分钟误报 down -> start
        并白白起一个 bind 失败的进程。"""
        text = KEEPALIVE.read_text()
        pgrep_lines = [
            line for line in text.splitlines() if "pgrep -f" in line and "admin" in line.lower()
        ]
        self.assertEqual(len(pgrep_lines), 1)
        self.assertNotIn("admin_app.py", pgrep_lines[0])
        m = re.search(r'pgrep -f "([^"]+)"', pgrep_lines[0])
        self.assertIsNotNone(m, "pgrep 应以双引号传完整模式")
        sample = (
            "python3 -m harness admin --host 127.0.0.1 --port 8790 "
            "--trust-proxy --secure-cookie --bridge-bin /usr/local/bin/bridge"
        )
        self.assertIsNotNone(re.search(m.group(1), sample))
        # 旧的直接脚本路径也不应再作为启动命令出现。
        self.assertNotIn("python3 harness/admin_app.py", text)

    def test_admin_health_check_is_http_first_and_container_first(self):
        """admin 保活以 HTTP 为准、容器优先：/api/session 200 就什么都不做；
        HTTP 不通且容器只是退出了，先 docker start 拉容器，宿主进程只兜底。"""
        text = KEEPALIVE.read_text()
        curl_at = text.index("curl -s -o /dev/null -w '%{http_code}'")
        pgrep_at = text.index("pgrep -f")
        self.assertLess(curl_at, pgrep_at)
        self.assertIn("docker start colab-colab-lab-1", text)
        self.assertIn("admin down -> start", text)
        self.assertIn("nohup python3 -m harness admin", text)
        self.assertIn("_container_took_over", text)

    def test_proxy_keepalive_derives_upstreams_from_backends_json(self):
        """2026-12-06 foldback：删除静态表，启动前从 backends.json 动态推导。

        fixture 含 a–i（缺 d），a/e/f 端口与旧静态表不同（旧 a=19002/e=19006/
        f=19007），并混入应被过滤的条目（无横杠的 colab、非 colab- 名、非 19
        端口）；三种形态（顶层 list / {"backends":[...]} / dict）下推导输出
        须逐条一致、按 name 排序，且不回显 fixture 里的无关字段。
        """
        text = PROXY_KEEPALIVE.read_text()
        self.assertNotRegex(text, r"--upstream\s+colab-")
        self.assertIn(".config/bridge/backends.json", text)
        self.assertIn("2026-12-06", text)

        logical = [
            ("colab-i", 19010),
            ("colab-a", 19012),
            ("colab-e", 19016),
            ("colab-b", 19003),
            ("colab-c", 19004),
            ("colab-f", 19017),
            ("colab-g", 19008),
            ("colab-h", 19009),
            ("colab", 19000),
            ("kaggle-a", 19020),
            ("colab-z", 18099),
        ]
        entries = [
            {
                "name": name,
                "url": f"http://127.0.0.1:{port}",
                "token_file": "~/.config/bridge/colab.token",
                "note": "must-not-leak-marker",
            }
            for name, port in logical
        ]
        expected = [
            "colab-a=127.0.0.1:19012",
            "colab-b=127.0.0.1:19003",
            "colab-c=127.0.0.1:19004",
            "colab-e=127.0.0.1:19016",
            "colab-f=127.0.0.1:19017",
            "colab-g=127.0.0.1:19008",
            "colab-h=127.0.0.1:19009",
            "colab-i=127.0.0.1:19010",
        ]
        shapes = {
            "list": entries,
            "backends": {"backends": entries},
            "dict": {
                entry["name"]: {
                    "url": entry["url"],
                    "token_file": entry["token_file"],
                    "note": entry["note"],
                }
                for entry in entries
            },
        }
        for shape, doc in shapes.items():
            with self.subTest(shape=shape):
                rc_done, args, log_text, output = self._run_proxy_keepalive_stubbed(
                    json.dumps(doc)
                )
                self.assertEqual(rc_done, 0, output)
                self.assertIsNotNone(args, "setsid stub 应捕获启动参数")
                self.assertEqual(_stubbed_upstream_values(args), expected)
                listen_at = args.index("--listen")
                self.assertEqual(args[listen_at + 1], "127.0.0.1:19000")
                self.assertNotIn("must-not-leak-marker", " ".join(args))
                self.assertNotIn("must-not-leak-marker", log_text)
                self.assertNotIn("must-not-leak-marker", output)
                self.assertIn("colab proxy down -> start", log_text)

    def test_proxy_keepalive_empty_derivation_aborts_without_starting(self):
        """推导为空时：exit 1、keepalive.log 一行 abort、不启动代理（无捕获）。"""
        for label, doc_text in [
            ("empty-list", "[]"),
            ("empty-backends", json.dumps({"backends": []})),
            ("empty-dict", "{}"),
            ("missing-file", None),
        ]:
            with self.subTest(shape=label):
                rc_done, args, log_text, output = self._run_proxy_keepalive_stubbed(doc_text)
                self.assertEqual(rc_done, 1, output)
                self.assertIsNone(args, "空推导绝不得以空 upstream 启动代理")
                lines = [line for line in log_text.splitlines() if line.strip()]
                self.assertEqual(len(lines), 1, log_text)
                self.assertIn("abort", lines[0])
                # 锁已随 exit 释放：再跑一次仍走 abort（rc=1）而非锁竞争 no-op（rc=0）。
                rc_again, args_again, _, _ = self._run_proxy_keepalive_stubbed(doc_text)
                self.assertEqual(rc_again, 1)
                self.assertIsNone(args_again)

    def test_keepalive_installs_relay_backend_policies(self):
        self.assertIn("relay-backends", KEEPALIVE.read_text())

    def test_executor_colab_has_proxy_port(self):
        doc = json.loads(EXECUTOR_COLAB.read_text())
        self.assertEqual(doc["proxy_port"], 19000)
        self.assertEqual(doc["listen"]["backend"], 19002)

    def test_relay_backend_files_match_rotation_mapping(self):
        # 6 个账号 = colab-a…f：a…d 是历史手工映射，e/f 给自动分配的账号用。
        expected = {backend: port for backend, port in rc.DEFAULT_BACKENDS.values()}
        expected.update({"colab-e": 19006, "colab-f": 19007})
        files = sorted(RELAY_BACKENDS_DIR.glob("colab-*.json"))
        self.assertEqual(len(files), 6)
        seen: dict[str, int] = {}
        for path in files:
            doc = json.loads(path.read_text())
            self.assertIn(doc["name"], expected)
            self.assertEqual(doc["listen"]["backend"], expected[doc["name"]])
            self.assertEqual(doc["listen"]["relay"], 18881)
            self.assertEqual(doc["token_file"], "~/.config/bridge/colab.token")
            self.assertEqual(doc["kind"], "colab")
            seen[doc["name"]] = doc["listen"]["backend"]
        self.assertEqual(seen, expected)


if __name__ == "__main__":
    unittest.main()
