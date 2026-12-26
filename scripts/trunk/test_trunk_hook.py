import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
class Hook(unittest.TestCase):
    def run_hook(self, args, env_extra):
        env = dict(os.environ); env.update(env_extra)
        env.pop("TRUNK_CALLER_REAL", None)
        return subprocess.run([sys.executable, os.path.join(HERE, "trunk_hook.py")] + args,
                              env=env, capture_output=True, text=True)
    def test_default_off_holds_no_write(self):
        with tempfile.TemporaryDirectory() as d:
            pq, tt = os.path.join(d, "pq.json"), os.path.join(d, "tt.json")
            json.dump({"queue": []}, open(pq, "w")); json.dump({"tasks": []}, open(tt, "w"))
            before = open(tt).read()
            r = self.run_hook(["train", "--push-queue", pq, "--task-table", tt], {})
            self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
            self.assertEqual(open(tt).read(), before)
    def test_deploy_default_off(self):
        with tempfile.TemporaryDirectory() as d:
            pq, tt, sg = [os.path.join(d, x) for x in ("pq.json", "tt.json", "sg.json")]
            json.dump({"queue": []}, open(pq, "w")); json.dump({"tasks": []}, open(tt, "w"))
            json.dump({}, open(sg, "w"))
            r = self.run_hook(["deploy", "--deployed-sha", "0727150", "--signals", sg,
                               "--push-queue", pq, "--task-table", tt], {})
            self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
if __name__ == "__main__":
    unittest.main()
