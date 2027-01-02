"""provider-fallback 段B 红测: change_kind=resilience 必需 集成/混沌/回归。
S1 主ok只探主; S3 全挂 blocked/provider_all_down; S5 subq/-1214 不入链;
分类 401/429/5xx/超时/空响应逐级切; envelope provider 字段。"""
import io, json, os, sys, tempfile, unittest, urllib.error
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import run_session as rs

def opener_factory(script):
    calls = []
    def opener(req, timeout=None):
        calls.append(req.full_url)
        kind = script.pop(0)
        if kind == "timeout":
            raise TimeoutError("t")
        if isinstance(kind, int):
            raise urllib.error.HTTPError(req.full_url, kind, "e", {}, io.BytesIO(b"{}"))
        body = json.dumps(kind).encode()
        class R:
            def read(self): return body
            def __enter__(self): return self
            def __exit__(self, *a): pass
        return R()
    return opener, calls

OK = {"choices": [{"message": {"content": "ok"}}]}

class TestChain(unittest.TestCase):
    def test_default_chain_no_subq_no_1214(self):
        chain = rs.parse_provider_chain(rs.DEFAULT_PROVIDER_CHAIN)
        self.assertEqual([c["provider"] for c in chain], ["gptload", "cpa", "local-subagent"])
        bad = rs.parse_provider_chain("subq/deepseek-v4.1-flash,gptload/deepseek-v4.1-flash-1214,gptload/deepseek-v4.1-flash")
        self.assertEqual([c["provider"] for c in bad], ["gptload"])

    def test_preflight_classify_and_fallback(self):
        env = {"SESSION_PI_API_KEY": "k1", "SESSION_PI_API_KEY_FALLBACK": "k2",
               "SESSION_CPA_BASE_URL": "https://cpa.example/v1"}
        for first, cls in [(401, "auth"), (429, "rate_limited"), (503, "upstream"),
                           ("timeout", "timeout"), ({"choices": []}, "empty_response")]:
            opener, _ = opener_factory([first, OK])
            res = rs.preflight_chain(rs.DEFAULT_PROVIDER_CHAIN, env, opener=opener)
            self.assertEqual(res["effective"], "cpa", cls)
            self.assertEqual(res["attempts"][0]["classification"], cls)
            self.assertEqual(res["attempts"][1]["classification"], "ok")
            self.assertTrue(res["fallback_reason"])

    def test_primary_ok_single_attempt(self):
        opener, calls = opener_factory([OK])
        res = rs.preflight_chain(rs.DEFAULT_PROVIDER_CHAIN,
                                 {"SESSION_PI_API_KEY": "k"}, opener=opener)
        self.assertEqual(res["effective"], "gptload")
        self.assertEqual(len(res["attempts"]), 1)

    def test_all_down_blocked_envelope(self):
        with tempfile.TemporaryDirectory() as d:
            book = ("phase: green\n写测必读 test-writing.md\n"
                    "happy boundary error wiring regression\n"
                    "then_hash: " + "a" * 64 + "\n任务\n")
            with open(os.path.join(d, "task.md"), "w") as f: f.write(book)
            opener, _ = opener_factory([503, 429])
            env = {"SESSION_PI_API_KEY": "k1", "SESSION_PI_API_KEY_FALLBACK": "k2",
                   "SESSION_CPA_BASE_URL": "https://cpa.example/v1"}
            out = rs.run(task_id="pf-1", mode="pi", task_ref="task.md", workspace=d,
                         out_dir=os.path.join(d, "out"), env=env, opener=opener,
                         phase="green")
            self.assertEqual(out["verdict"], "blocked")
            self.assertIn("provider_all_down", out["blocked_reason"])
            self.assertEqual(out["provider"]["primary"], "gptload")
            self.assertEqual(out["provider"]["effective"], "")
            self.assertEqual(out["provider"]["error_class"], "rate_limited")
            self.assertEqual(out["provider"]["attempts"][-1]["provider"], "local-subagent")

    def test_preflight_reasoning_only_ok_and_token_budget(self):
        bodies = []
        def opener(req, timeout=None):
            bodies.append(json.loads(req.data.decode()))
            body = json.dumps({"choices": [{"message": {
                "content": "", "reasoning_content": "thinking"}}]}).encode()
            class R:
                def read(self): return body
                def __enter__(self): return self
                def __exit__(self, *a): pass
            return R()
        res = rs.preflight_chain(rs.DEFAULT_PROVIDER_CHAIN,
                                 {"SESSION_PI_API_KEY": "k"}, opener=opener)
        self.assertEqual(res["effective"], "gptload")
        self.assertGreaterEqual(bodies[0]["max_tokens"], 256)

    def test_dispatch_payload_chain(self):
        p = rs.dispatch_payload("t-1", "docs/x.md", "pi", "", 30)
        self.assertIn("gptload/deepseek-v4.1-flash", p["inputs"]["provider_chain"])
        self.assertNotIn("subq", p["inputs"]["provider_chain"])
        self.assertNotIn("-1214", p["inputs"]["provider_chain"])

if __name__ == "__main__":
    unittest.main()
