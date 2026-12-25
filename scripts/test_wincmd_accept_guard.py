import copy, unittest
from wincmd_accept_guard import evaluate

GOOD = {
  "window_start": "2026-12-25T12:00:00+08:00",
  "deployed_at": "2026-12-25T11:00:00+08:00",
  "command": {"line_count": 1, "crlf_present": False, "execution_policy": "Bypass", "error_action": "Stop"},
  "tls12": {"ps_version": "5.1", "set_before_first_request": True, "protocol": "Tls12", "github_download_ok": True},
  "sha256": {"sidecar_token": "a"*64, "format_validated": True, "bad_token_drill_rejected": True, "exe_sha_match": True},
  "exit_code": {"success_last_exit_code": 0, "failure_drill_threw": True, "shell_not_closed": True},
  "install": {"exe_present": True, "registered": True},
}

class T(unittest.TestCase):
    def ev(self, mut=None):
        e = copy.deepcopy(GOOD)
        if mut: mut(e)
        return evaluate(e)
    def test_good(self): self.assertEqual(self.ev(), [])
    def test_empty(self): self.assertTrue(evaluate({}))
    def test_not_object(self): self.assertTrue(evaluate([]))
    def test_window_before_deploy(self):
        self.assertTrue(self.ev(lambda e: e.update(window_start="2026-12-25T10:00:00+08:00")))
    def test_multiline(self):
        self.assertTrue(self.ev(lambda e: e["command"].update(line_count=2)))
    def test_crlf(self):
        self.assertTrue(self.ev(lambda e: e["command"].update(crlf_present=True)))
    def test_tls12_late(self):
        self.assertTrue(self.ev(lambda e: e["tls12"].update(set_before_first_request=False)))
    def test_download_failed(self):
        self.assertTrue(self.ev(lambda e: e["tls12"].update(github_download_ok=False)))
    def test_sha_not_64hex(self):
        self.assertTrue(self.ev(lambda e: e["sha256"].update(sidecar_token="xyz")))
    def test_sha_not_validated(self):
        self.assertTrue(self.ev(lambda e: e["sha256"].update(format_validated=False)))
    def test_bad_token_not_rejected(self):
        self.assertTrue(self.ev(lambda e: e["sha256"].update(bad_token_drill_rejected=False)))
    def test_failure_no_throw(self):
        self.assertTrue(self.ev(lambda e: e["exit_code"].update(failure_drill_threw=False)))
    def test_shell_closed(self):
        self.assertTrue(self.ev(lambda e: e["exit_code"].update(shell_not_closed=False)))
    def test_not_installed(self):
        self.assertTrue(self.ev(lambda e: e["install"].update(exe_present=False)))

if __name__ == "__main__":
    unittest.main()
