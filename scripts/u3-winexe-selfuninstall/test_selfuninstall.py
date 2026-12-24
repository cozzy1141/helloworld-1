import unittest
from selfuninstall import *

class Trigger(unittest.TestCase):
    def test_cases(self):
        t=1000
        cases=[
         ([(NETWORK,t),(NETWORK,t+3600),(NETWORK,t+7200)],False),
         ([(SERVER_ERROR,t)]*1+[(SERVER_ERROR,t+3600),(SERVER_ERROR,t+7200)],False),
         ([(AUTH_EXPIRED,t),(AUTH_EXPIRED,t+3600),(AUTH_EXPIRED,t+7200)],False),
         ([(DEREGISTERED,t)],False),
         ([(DEREGISTERED,t),(DEREGISTERED,t+1),(DEREGISTERED,t+2)],False),
         ([(DEREGISTERED,t),(DEREGISTERED,t+300),(DEREGISTERED,t+660)],True),
         ([(DEREGISTERED,t),(DEREGISTERED,t+300),(OK,t+360),(DEREGISTERED,t+720)],False),
        ]
        for sigs,want in cases:
            self.assertEqual(should_uninstall(sigs),want,sigs)
class Plan(unittest.TestCase):
    def test_order_scope(self):
        self.assertEqual(cleanup_plan(False),[STOP_RECONNECT,REMOVE_AUTOSTART,REMOVE_CREDENTIALS,SCHEDULE_SELF_DELETE,WRITE_MARKER])
        self.assertNotIn(PURGE_DATA,cleanup_plan(False))
        self.assertEqual(cleanup_plan(True)[-3],PURGE_DATA)
class Fake:
    def __init__(s,fail=None): s.done=set();s.calls=[];s.alerts=[];s.fail=fail
    def do(s,step):
        s.calls.append(step)
        if step==s.fail: raise RuntimeError("boom")
        s.done.add(step)
    def is_done(s,step): return step in s.done
    def alert(s,m): s.alerts.append(m)
class RunT(unittest.TestCase):
    def test_idempotent(self):
        f=Fake(); run(f); n=len(f.calls); run(f); self.assertEqual(len(f.calls),n)
    def test_failure_alerts_stops_retry(self):
        f=Fake(fail=REMOVE_CREDENTIALS)
        with self.assertRaises(RuntimeError): run(f)
        self.assertEqual(len(f.alerts),1)
        self.assertNotIn(SCHEDULE_SELF_DELETE,f.calls); self.assertNotIn(WRITE_MARKER,f.calls)
        f.fail=None; run(f); self.assertIn(WRITE_MARKER,f.done)
if __name__=="__main__": unittest.main()
