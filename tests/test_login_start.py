#!/usr/bin/env python3
"""login_start：PKCE 对。只测纯函数，不碰网络。"""

from __future__ import annotations

import base64
import hashlib
import string
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

# 注意：login_start 在 import 时就拉起 google_auth_oauthlib 与
# mcp_server_colab_exec。测试里懒加载（setUp 再 import），否则全量
# discover 刚收集完、还没跑任何测试，sys.modules 里就已经有了这些模块。


class PkceTest(unittest.TestCase):
    def setUp(self):
        import login_start as ls

        self.ls = ls

    def test_pair_consistent(self):
        verifier, challenge = self.ls.pkce_pair()
        expect = (
            base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
            .decode()
            .rstrip("=")
        )
        self.assertEqual(challenge, expect)

    def test_charset_and_length(self):
        verifier, challenge = self.ls.pkce_pair()
        allowed = set(string.ascii_letters + string.digits + "-_")
        self.assertTrue(set(verifier) <= allowed)
        self.assertTrue(set(challenge) <= allowed)
        # 48 字节 -> 64 字符（去尾 =）；challenge 是 sha256 -> 43 字符
        self.assertEqual(len(verifier), 64)
        self.assertEqual(len(challenge), 43)
        self.assertNotIn("=", verifier)
        self.assertNotIn("=", challenge)

    def test_random_each_time(self):
        self.assertNotEqual(self.ls.pkce_pair()[0], self.ls.pkce_pair()[0])

    def test_redirect_uri(self):
        self.assertEqual(self.ls.REDIRECT_URI, "http://localhost:8765/")


if __name__ == "__main__":
    unittest.main(verbosity=2)
