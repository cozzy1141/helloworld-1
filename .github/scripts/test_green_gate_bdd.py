#!/usr/bin/env python3
"""green-gate BDD trace-matrix 门测 (actions-bdd-machine).

change_kind=infra 必需集成/验收/回归. S1 happy 全绑 pass+矩阵落盘;
S2 boundary 0场景/部分绑 fail; S8 presentation 无场景文件 absent 不拦.
"""
import importlib.util, json, tempfile, unittest
from pathlib import Path
spec = importlib.util.spec_from_file_location(
    "gg", Path(__file__).with_name("green_gate_ci.py"))
gg = importlib.util.module_from_spec(spec); spec.loader.exec_module(gg)

SCEN = [
    {"id": "S1", "kind": "happy", "given": "g", "when": "w",
     "then": "done coverage=100", "red_cards": 0},
    {"id": "S6", "kind": "behavior", "given": "g", "when": "w",
     "then": "visible verdict", "red_cards": 0},
    {"id": "S7", "kind": "lifecycle", "given": "g", "when": "w",
     "then": "removed blocked", "red_cards": 0},
    {"id": "S8", "kind": "presentation", "given": "g", "when": "w",
     "then": "neutral empty", "red_cards": 0},
]


def write_scen(root, row="row-1", scen=None, trace=None):
    scen = SCEN if scen is None else scen
    trace = ({s["id"]: ["test_" + s["id"].lower()] for s in scen}
             if trace is None else trace)
    p = Path(root) / "scenarios" / f"{row}.scenarios.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"row_id": row, "author": "bdd-author",
                             "change_kind": "infra", "scenarios": scen,
                             "trace": trace}))
    return p


class BddGate(unittest.TestCase):
    def test_then_hash_keeper_vector(self):
        scen = [{"id": f"S{i}", "kind": k, "given": "g", "when": "w",
                 "then": f"t{i}"} for i, k in enumerate(
                     ["happy", "boundary", "error", "wiring", "regression",
                      "behavior", "lifecycle", "presentation"], 1)]
        self.assertEqual(
            gg.then_hash(scen),
            "0419091d1a2c267684052b465220a2dd630a5e059b6883d7c152979430bd4048")

    def test_full_trace_pass_and_matrix_written(self):
        with tempfile.TemporaryDirectory() as d:
            write_scen(d)
            g = gg.bdd_gate(row_id="row-1", root=d)
            self.assertEqual(g["status"], "pass", g)
            self.assertEqual(g["scenario_count"], 4)
            self.assertEqual(g["trace_coverage"], 100.0)
            self.assertTrue(g["then_hash"])
            matrix = json.loads((Path(d) / "trace-matrix.json").read_text())
            self.assertEqual(len(matrix["matrix"]), 4)
            self.assertTrue(all(m["bound"] for m in matrix["matrix"]))
            self.assertEqual(matrix["matrix"][0]["then"],
                             "done coverage=100")

    def test_partial_trace_fail(self):
        with tempfile.TemporaryDirectory() as d:
            write_scen(d, trace={"S1": ["t1"]})
            g = gg.bdd_gate(row_id="row-1", root=d)
            self.assertEqual(g["status"], "fail", g)
            self.assertEqual(g["trace_coverage"], 25.0)
            self.assertTrue(g["failures"])

    def test_zero_scenarios_fail(self):
        with tempfile.TemporaryDirectory() as d:
            write_scen(d, scen=[], trace={})
            g = gg.bdd_gate(row_id="row-1", root=d)
            self.assertEqual(g["status"], "fail", g)
            self.assertEqual(g["scenario_count"], 0)

    def test_no_scenario_file_absent_not_fail(self):
        with tempfile.TemporaryDirectory() as d:
            g = gg.bdd_gate(row_id="no-such-row", root=d)
            self.assertEqual(g["status"], "absent", g)
            self.assertEqual(g["failures"], [])

    def test_envelope_wiring_in_source(self):
        src = Path(__file__).with_name("green_gate_ci.py").read_text()
        for field in ('"scenario_count"', '"trace_coverage"',
                      '"then_hash"', "bdd_gate("):
            self.assertIn(field, src)


    def test_examples_expand_trace_units(self):
        scen = [dict(s) for s in SCEN]
        scen[0]["examples"] = [{"a": 1}, {"a": 2}, {"a": 3}]
        with tempfile.TemporaryDirectory() as d:
            write_scen(d, scen=scen,
                       trace={"S1": ["t1"], "S6": ["t6"],
                              "S7": ["t7"], "S8": ["t8"]})
            g = gg.bdd_gate(row_id="row-1", root=d)
            self.assertEqual(g["status"], "fail", g)
            self.assertEqual(g["scenario_count"], 4)
            self.assertEqual(g["trace_total"], 6)
            self.assertEqual(g["trace_bound"], 4)
            matrix = json.loads((Path(d) / "trace-matrix.json").read_text())
            self.assertEqual(len(matrix["matrix"]), 6)
            write_scen(d, scen=scen,
                       trace={"S1": ["t1a", "t1b", "t1c"], "S6": ["t6"],
                              "S7": ["t7"], "S8": ["t8"]})
            g2 = gg.bdd_gate(row_id="row-1", root=d)
            self.assertEqual(g2["status"], "pass", g2)
            self.assertEqual(g2["trace_coverage"], 100.0)

    def test_workflow_uploads_trace_matrix_artifact(self):
        wf = (Path(__file__).parent.parent / "workflows"
              / "green-gate.yml").read_text()
        self.assertIn("trace-matrix", wf)
        self.assertIn("trace-matrix.json", wf)

if __name__ == "__main__":
    unittest.main()
