"""caller 接线冒烟 (trunk-gate-11 attempt6): main 真调 trunk_drills_gate,
ci-envelope 含 trunk_gate_11 且 wiring.caller_refs 嵌套 (validator R5 口径).
AST 静态接线断言, 不执行 green_gate_ci.main (go 差分由 Actions 本体跑)."""
import ast, pathlib, unittest
ROOT = pathlib.Path(__file__).resolve().parents[2]
SRC = (ROOT / ".github/scripts/green_gate_ci.py").read_text()
TREE = ast.parse(SRC)

def _main():
    fns = {n.name: n for n in TREE.body if isinstance(n, ast.FunctionDef)}
    return fns.get("main_inner") or fns["main"]

def _env_keys():
    for n in ast.walk(_main()):
        if isinstance(n, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == "env" for t in n.targets) \
                and isinstance(n.value, ast.Dict):
            return {k.value for k in n.value.keys if isinstance(k, ast.Constant)}
    return set()

class Wiring(unittest.TestCase):
    def test_main_calls_trunk_drills_gate(self):
        # main -> extra_gates -> trunk_drills_gate (间接接线)
        calls = {n.func.id for n in ast.walk(_main())
                 if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
        self.assertIn("extra_gates", calls)
        eg = next(n for n in TREE.body if isinstance(n, ast.FunctionDef)
                  and n.name == "extra_gates")
        eg_calls = {n.func.id for n in ast.walk(eg)
                    if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
        self.assertIn("trunk_drills_gate", eg_calls)

    def test_ci_envelope_has_trunk_gate_11_and_wiring_caller_refs(self):
        keys = _env_keys()
        self.assertIn("trunk_gate_11", keys)
        self.assertIn("wiring", keys)  # R5: validator 查 env.wiring.caller_refs
        self.assertIn("caller_refs", SRC)
        self.assertIn(".github/scripts/green_gate_ci.py", SRC)
        self.assertIn("trunk_drills_gate()", SRC)
        self.assertIn(".github/workflows/trunk-gate.yml", SRC)

    def test_td_rc_gates_overall_ok(self):
        seg = ast.get_source_segment(SRC, _main())
        self.assertIn('bool(td["rc"])', seg)  # td rc非0入failures门控ok

    def test_trunk_gate_workflow_caller(self):
        yml = (ROOT / ".github/workflows/trunk-gate.yml").read_text()
        self.assertIn("scripts/trunk-gate-11/runner.py all", yml)

if __name__ == "__main__":
    unittest.main()
