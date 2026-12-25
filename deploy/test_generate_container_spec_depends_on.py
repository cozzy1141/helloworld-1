import sys, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
from generate_container_spec import runtime_definition, container_hash

class DependsOnCarried(unittest.TestCase):
    def test_healthy_condition_carried(self):
        svc = {"image": "x", "depends_on": {"mcp-relay": {"condition": "service_healthy"}}}
        d = runtime_definition(svc)
        self.assertEqual(d["depends_on"]["mcp-relay"]["condition"], "service_healthy")
    def test_list_form_carried(self):
        d = runtime_definition({"image": "x", "depends_on": ["cred-broker"]})
        self.assertEqual(d["depends_on"], ["cred-broker"])
    def test_skip_others_still_skipped(self):
        d = runtime_definition({"build": ".", "profiles": ["p"], "container_name": "c", "image": "x"})
        self.assertEqual(set(d), {"image"})
    def test_hash_changes_with_depends_on(self):
        a = container_hash(runtime_definition({"image": "x"}))
        b = container_hash(runtime_definition({"image": "x", "depends_on": ["cred-broker"]}))
        self.assertNotEqual(a, b)
if __name__ == "__main__":
    unittest.main()
