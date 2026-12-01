#!/usr/bin/env python3
"""keepalive 脚本与执行端策略文件的静态一致性测试。

不启动任何进程：只读脚本/策略文件，核对 pgrep 模式、上游列表、proxy_port
与 relay 后端映射三方一致（脚本 ↔ rotation_controller.DEFAULT_BACKENDS）。
"""

from __future__ import annotations

import json
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import rotation_controller as rc  # noqa: E402

KEEPALIVE = ROOT / "harness" / "keepalive.sh"
PROXY_KEEPALIVE = ROOT / "harness" / "colab-proxy-keepalive.sh"
EXECUTOR_COLAB = ROOT / "harness" / "executor-colab.json"
RELAY_BACKENDS_DIR = ROOT / "harness" / "relay-backends"


def _upstreams(script: Path) -> dict[str, int]:
    out: dict[str, int] = {}
    text = script.read_text()
    for m in re.finditer(r"--upstream\s+([A-Za-z0-9_.-]+)=127\.0\.0\.1:(\d+)", text):
        out[m.group(1)] = int(m.group(2))
    return out


class KeepaliveScriptsTest(unittest.TestCase):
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

    def test_proxy_keepalive_covers_all_upstreams(self):
        # 6 个账号：a…d 历史手工映射，e/f 给自动分配的账号（否则代理拨不到）。
        expected = {backend: port for backend, port in rc.DEFAULT_BACKENDS.values()}
        expected.update({"colab-e": 19006, "colab-f": 19007})
        self.assertEqual(_upstreams(PROXY_KEEPALIVE), expected)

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
