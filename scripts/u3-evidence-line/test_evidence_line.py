import io, os, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from evidence_line import write_evidence_line

class T(unittest.TestCase):
    def test_success_no_alert(self):
        with tempfile.TemporaryDirectory() as d:
            p=os.path.join(d,"evidence.line"); state={}; out=io.StringIO()
            ok=write_evidence_line(p,"__EXECUTOR_UNITS__ claude",state,alert=lambda m: out.write(m+"\n"))
            self.assertTrue(ok); self.assertTrue(state["evidence_line_ok"])
            self.assertEqual(out.getvalue(),"")
            self.assertEqual(open(p).read(),"__EXECUTOR_UNITS__ claude\n")
    def test_write_failure_alerts_stdout_and_state(self):
        with tempfile.TemporaryDirectory() as d:
            p=os.path.join(d,"evidence.line"); os.mkdir(p)  # path is a dir -> OSError
            state={}; out=io.StringIO()
            ok=write_evidence_line(p,"x",state,alert=lambda m: out.write(m+"\n"))
            self.assertFalse(ok); self.assertFalse(state["evidence_line_ok"])
            self.assertIn("__EVIDENCE_LINE_WRITE_FAILED__",out.getvalue())
            self.assertIn(p,out.getvalue())
    def test_alert_sink_failure_never_raises(self):
        with tempfile.TemporaryDirectory() as d:
            p=os.path.join(d,"evidence.line"); os.mkdir(p); state={}
            def boom(m): raise RuntimeError("sink dead")
            ok=write_evidence_line(p,"x",state,alert=boom)  # must not raise
            self.assertFalse(ok); self.assertFalse(state["evidence_line_ok"])
    def test_missing_parent_dir_alerts(self):
        state={}; out=io.StringIO()
        ok=write_evidence_line("/nonexistent-dir-u3/evidence.line","x",state,alert=lambda m: out.write(m+"\n"))
        self.assertFalse(ok); self.assertIn("__EVIDENCE_LINE_WRITE_FAILED__",out.getvalue())
if __name__=="__main__": unittest.main(verbosity=2)
