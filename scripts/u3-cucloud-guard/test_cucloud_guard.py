import unittest
from cucloud_guard import check_cleanup_plan, PROTECTED

class T(unittest.TestCase):
    def test_protected_prefix_refused(self):
        for p in PROTECTED:
            ok, why = check_cleanup_plan([p])
            self.assertFalse(ok, p)
    def test_child_of_prefix_refused(self):
        ok, _ = check_cleanup_plan(["/home/hatch/workspace/cucloud/wineprefix64/drive_c"])
        self.assertFalse(ok)
    def test_parent_of_prefix_refused(self):
        ok, _ = check_cleanup_plan(["/home/hatch/workspace/cucloud"])
        self.assertFalse(ok)
    def test_dotdot_escape_refused(self):
        ok, _ = check_cleanup_plan(["/tmp/../home/hatch/workspace/cucloud/prefix-wow64"])
        self.assertFalse(ok)
    def test_safe_path_allowed(self):
        ok, _ = check_cleanup_plan(["/tmp/scratch-build", "/home/hatch/workspace/cucloud/apt-old.log"])
        self.assertTrue(ok)
    def test_empty_refused(self):
        self.assertFalse(check_cleanup_plan([])[0])
        self.assertFalse(check_cleanup_plan([""])[0])
        self.assertFalse(check_cleanup_plan(["relative/path"])[0])
if __name__ == "__main__":
    unittest.main()
