import unittest
from queue_cancel_guard import QueueCancelGuard

class T(unittest.TestCase):
    def setUp(self):
        self.events=[]
        self.g=QueueCancelGuard(capacity=2, on_cancel=lambda tid,state:self.events.append((tid,state)))
        for t in ("a","b","c"): self.g.enqueue(t)

    def test_cancel_propagation_queued_and_running(self):
        self.assertEqual(self.g.admit(), ["a","b"])          # slots full, c queued
        r=self.g.cancel("c")                                   # queued: immediate
        self.assertEqual((r["state"],r["changed"]),("cancelled",True))
        r=self.g.cancel("a")                                   # running: propagate request
        self.assertEqual((r["state"],r["changed"]),("cancel_requested",True))
        self.assertTrue(self.g.cancel_requested("a"))          # worker poll sees it
        self.assertEqual(self.events,[("c","cancelled"),("a","cancel_requested")])
        self.g.worker_ack_cancel("a")
        self.assertEqual(self.g.state("a"),"cancelled")

    def test_repeat_cancel_idempotent(self):
        self.g.admit()
        r1=self.g.cancel("a"); n=len(self.events); slots=self.g.slots_used()
        for _ in range(3):
            r=self.g.cancel("a")
            self.assertEqual(r["state"],r1["state"]); self.assertFalse(r["changed"])
        self.g.worker_ack_cancel("a"); self.g.worker_ack_cancel("a")  # ack repeat too
        r=self.g.cancel("a"); self.assertEqual(r["state"],"cancelled"); self.assertFalse(r["changed"])
        self.assertEqual(len(self.events),n)                   # no duplicate notify
        self.assertEqual(self.g.slots_used(),slots-1)          # freed exactly once
        self.assertEqual(self.g.cancel("nope")["state"],"unknown")
        self.assertFalse(self.g.cancel("nope")["changed"])

    def test_cancelled_no_resurrect_no_slot(self):
        self.g.admit(); self.g.cancel("a"); self.g.worker_ack_cancel("a")
        self.assertEqual(self.g.admit(),["c"])                 # freed slot goes to c, not a
        self.assertFalse(self.g.enqueue("a"))                  # tombstone: re-enqueue refused
        self.assertFalse(self.g.claim("a"))
        self.assertFalse(self.g.heartbeat("a"))
        self.assertEqual(self.g.state("a"),"cancelled")
        self.assertEqual(self.g.slots_used(),2)                # b,c only
        self.assertEqual(self.g.queue_depth(),0)
        g2=QueueCancelGuard.from_dict(self.g.to_dict())        # restart: tombstone survives
        self.assertEqual(g2.state("a"),"cancelled")
        self.assertFalse(g2.enqueue("a")); self.assertEqual(g2.admit(),[])

    def test_cancel_done_is_noop(self):
        self.g.admit(); self.g.complete("a")
        r=self.g.cancel("a")
        self.assertEqual((r["state"],r["changed"]),("done",False))
        self.assertEqual(self.events,[])
if __name__=="__main__": unittest.main()
