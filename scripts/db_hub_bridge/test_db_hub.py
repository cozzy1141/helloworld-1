"""db-hub-bridge frozen red tests S1-S8. API: db_hub module (see task book)."""
import os, sqlite3, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import db_hub as H

class T(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(); self.db = os.path.join(self.d, "bridge.db")
        self.hub = H.Hub(self.db); self.hub.migrate()
        self.g = H.issue_grant("append"); self.gr = H.issue_grant("read")
    def ev(self): return [r[0] for r in sqlite3.connect(self.db).execute("select kind from evidence_events order by id")]
    # S1 happy
    def test_s1_migrate_five_tables_evidence(self):
        t = {r[0] for r in sqlite3.connect(self.db).execute("select name from sqlite_master where type='table'")}
        self.assertTrue({"keeper_tasks","envelopes","handles","blobs","evidence_events"} <= t)
        self.assertIn("db_hub_migrated", self.ev())
    def test_s1_append_batch_cursor_evidence(self):
        r = self.hub.append_batch(self.g, [{"table":"keeper_tasks","key":"k1","body":"{}"},
            {"table":"envelopes","key":"e1","body":"{}"}], cursor="c1")
        self.assertEqual(r["applied"], 2); self.assertTrue(r["cursor"])
        self.assertIn("data_append_ok", self.ev())
    def test_s1_dialect_mysql_rejected_pg_trigger_only(self):
        with self.assertRaises(H.DialectRejected): H.open_dialect("mysql")
        with self.assertRaises(H.DialectRejected): H.open_dialect("postgres")
        self.assertEqual(H.open_dialect("sqlite"), "sqlite")
    # S2 boundary/backpressure/metrics
    def test_s2_oversize_batch_429_no_loss_idempotent(self):
        big = [{"table":"handles","key":f"h{i}","body":"x"} for i in range(H.MAX_BATCH + 1)]
        with self.assertRaises(H.Backpressure) as cm: self.hub.append_batch(self.g, big, cursor="cb")
        self.assertEqual(cm.exception.status, 429); self.assertGreater(cm.exception.retry_after, 0)
        self.assertIn("data_backpressure_429", self.ev())
        r1 = self.hub.append_batch(self.g, [{"table":"handles","key":"h1","body":"x"}], cursor="c9")
        r2 = self.hub.append_batch(self.g, [{"table":"handles","key":"h1","body":"x"}], cursor="c9")
        self.assertEqual((r1["applied"], r2["applied"]), (1, 0))  # cursor idempotent, no dup
    def test_s2_metrics_six(self):
        self.hub.append_batch(self.g, [{"table":"blobs","key":"b1","body":"x"}], cursor="cm")
        m = self.hub.metrics()
        for k in ["append_total","append_latency","backpressure_429_total","queue_depth","sqlite_full_total","restore_total"]:
            self.assertIn(k, m)
        self.assertGreaterEqual(m["append_total"], 1)
    # S3 error: zero-read, op adjudication, fail-closed audit, redaction, SQLITE_FULL rollback
    def test_s3_executor_zero_read_and_op_deny(self):
        with self.assertRaises(H.Denied): self.hub.read(self.g, "keeper_tasks")  # append grant cannot read
        with self.assertRaises(H.Denied): self.hub.append_batch(self.gr, [{"table":"handles","key":"x","body":"y"}], cursor="cd")
        self.assertTrue(self.g.startswith("cbd_"))
    def test_s3_audit_fail_closed_no_rows(self):
        self.hub.fail_audit = True
        with self.assertRaises(H.AuditFailed):
            self.hub.append_batch(self.g, [{"table":"keeper_tasks","key":"ka","body":"{}"}], cursor="ca")
        n = sqlite3.connect(self.db).execute("select count(*) from keeper_tasks where key='ka'").fetchone()[0]
        self.assertEqual(n, 0)
    def test_s3_redaction_no_grant_plaintext(self):
        s = H.redact(f"grant={self.g} body=secret-row")
        self.assertNotIn(self.g, s); self.assertNotIn("cbd_", s.replace("cbd_***",""))
    def test_s3_sqlite_full_rollback(self):
        c = sqlite3.connect(self.db); c.execute("PRAGMA max_page_count=10"); c.commit(); c.close()
        # hub must surface explicit error, no half-write
        try:
            self.hub.append_batch(self.g, [{"table":"blobs","key":f"f{i}","body":"x"*200000} for i in range(5)], cursor="cf")
            self.fail("expected SqliteFull")
        except H.SqliteFull:
            pass
        self.assertGreaterEqual(self.hub.metrics()["sqlite_full_total"], 1)
    # S4 wiring: keeper renewal 0600, old grant invalid
    def test_s4_keeper_renewal_0600_old_invalid(self):
        p = os.path.join(self.d, "grant.txt")
        new = H.renew_grant_file(p, "append")
        self.assertEqual(oct(os.stat(p).st_mode)[-3:], "600")
        old = new; new2 = H.renew_grant_file(p, "append")
        with self.assertRaises(H.Denied): self.hub.append_batch(old, [{"table":"handles","key":"z","body":"1"}], cursor="cz")
        self.assertEqual(self.hub.append_batch(new2, [{"table":"handles","key":"z","body":"1"}], cursor="cz")["applied"], 1)
    # S5 regression: restore + replay
    def test_s5_restore_replay(self):
        self.hub.append_batch(self.g, [{"table":"keeper_tasks","key":"kr","body":"{}"}], cursor="cr")
        bak = os.path.join(self.d, "bak.db"); self.hub.backup(bak)
        os.remove(self.db)
        hub2 = H.restore(bak, self.db)
        self.assertIn("litestream_restore_ok", [r[0] for r in sqlite3.connect(self.db).execute("select kind from evidence_events")])
        self.assertGreaterEqual(hub2.metrics()["restore_total"], 1)
    # S6 behavior card text
    def test_s6_card_badge_counts(self):
        self.hub.append_batch(self.g, [{"table":"keeper_tasks","key":"k6","body":"{}"}], cursor="c6")
        card = self.hub.card()
        self.assertIn("已迁移", card); self.assertIn("keeper_tasks", card); self.assertIn("data_append_ok", card)
    # S7 lifecycle writers + blobcas gate
    def test_s7_writer_lifecycle_blobcas_gate(self):
        self.hub.register_writer("keeper"); self.hub.remove_writer("keeper")
        self.assertNotIn("keeper", self.hub.writers())
        self.assertIn("db_hub_migrated", self.ev())  # history retained
        with self.assertRaises(H.Denied): self.hub.enable_blobcas(retention_verified=False)
        self.assertTrue(self.hub.enable_blobcas(retention_verified=True))
    # S8 presentation
    def test_s8_presentation_empty_neutral_fault_red(self):
        hub = H.Hub(os.path.join(self.d, "empty.db")); hub.migrate()
        txt = hub.presentation()
        self.assertIn("暂无证据行", txt); self.assertNotIn("Error", txt)
        self.assertIn("SQLITE_FULL", hub.presentation(fault="SQLITE_FULL"))
if __name__ == "__main__": unittest.main()
