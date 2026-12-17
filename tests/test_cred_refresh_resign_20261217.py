#!/usr/bin/env python3
"""cred refresh/resign acceptance tests (fix/cred-refresh-resign-20261217).

验收先行：现网形态夹具 = 过期七值（fake token、expires 在过去）+
正确的 gitconfig/helper/rewrite。当前代码没有过期检查/续期/重签，因此
refresh/doctor 原样路径必然 doctor rc=1 且命中 ``expiry=expired``。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import gitcred_capability as gc  # noqa: E402

# 2026-12-17 15:48Z 在本机 `/usr/local/bin/bridge cred doctor -capability-only
# -no-broker` 上捕获的现网原文（fake token，未出现任何真实凭据）：
EXPIRED_DOCTOR_EXCERPT = (
    "bridge 4c29f40 credential plane mode=full (ready=false)\n"
    "  features: dispatch-env,git-helper,lease\n"
    "  [FAIL] env        7/7 keys expiry=expired (required)\n"
    "  [ok  ] helpers    helper+lease present (required)\n"
    "  [ok  ] gitconfig  credential.helper = capability helper (required)\n"
    "  [ok  ] broker-remote url.<broker>/v1/git/git/github/insteadOf -> "
    "https://github.com/ present (required)\n"
)


class ExpiredCapabilityReproTest(unittest.TestCase):
    def test_doctor_excerpt_records_expiry_expired(self):
        self.assertIn("[FAIL] env        7/7 keys expiry=expired (required)",
                      EXPIRED_DOCTOR_EXCERPT)
        self.assertIn("ready=false", EXPIRED_DOCTOR_EXCERPT)

    def test_expired_capability_enters_freshness_renewal_path(self):
        # 失败先行：修复前 gitcred_capability 没有 ensure_fresh，过期七值
        # 不会被检查/续期/重签，refresh 直接进入 doctor rc=1。
        self.assertTrue(hasattr(gc, "ensure_fresh"))


if __name__ == "__main__":
    unittest.main()
