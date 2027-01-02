package dbhub

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func keeperGrant() Grant { return Grant{Token: "cbd_testsecret", Ops: []string{"append", "read", "admin"}, Role: "keeper"} }
func openTmp(t *testing.T, opts Options) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "bridge.db"), opts)
	if err != nil { t.Fatal(err) }
	t.Cleanup(func() { s.Close() })
	return s
}
func batch(id string) Batch {
	return Batch{ID: id,
		Tasks: []Row{{ID: "t1", Payload: "{}"}}, Envelopes: []Row{{ID: "e1", Payload: "{}"}},
		Handles: []Row{{ID: "h1", Payload: "{}"}}, Blobs: []Row{{ID: "b1", Payload: "sha256:x"}},
		Evidence: []Row{{ID: "ev1", Payload: "data_append_ok"}}}
}

// S1 happy: migrate five tables + append same tx + evidence keywords + cursor
func TestAppendBatchFiveTables(t *testing.T) {
	s := openTmp(t, Options{})
	res, err := s.AppendBatch(context.Background(), keeperGrant(), batch("batch-1"))
	if err != nil { t.Fatal(err) }
	if res.Applied != 5 || res.Cursor <= 0 { t.Fatalf("res=%+v", res) }
	counts, err := s.Counts(keeperGrant())
	if err != nil { t.Fatal(err) }
	for _, tbl := range []string{"keeper_tasks", "envelopes", "handles", "blobs"} {
		if counts[tbl] != 1 { t.Fatalf("%s=%d counts=%v", tbl, counts[tbl], counts) }
	}
	if counts["evidence_events"] < 2 { t.Fatalf("evidence=%v want migrated+append_ok", counts) }
	kw, _ := s.EvidenceKeywords(keeperGrant())
	joined := strings.Join(kw, ",")
	if !strings.Contains(joined, "db_hub_migrated") || !strings.Contains(joined, "data_append_ok") {
		t.Fatalf("keywords=%s", joined)
	}
	// idempotent retry: same batch id not duplicated
	res2, err := s.AppendBatch(context.Background(), keeperGrant(), batch("batch-1"))
	if err != nil || !res2.Duplicate { t.Fatalf("retry res=%+v err=%v", res2, err) }
	counts, _ = s.Counts(keeperGrant())
	if counts["keeper_tasks"] != 1 { t.Fatalf("dup applied counts=%v", counts) }
}

// S2 boundary/backpressure: queue full -> 429, accepted batch not lost, retry succeeds
func TestBackpressure429NoLoss(t *testing.T) {
	release := make(chan struct{})
	var once sync.Once
	opts := Options{MaxQueue: 1, Audit: func(string) error {
		once.Do(func() { <-release })
		return nil
	}}
	s := openTmp(t, opts)
	done := make(chan error, 1)
	go func() { _, err := s.AppendBatch(context.Background(), keeperGrant(), batch("b1")); done <- err }()
	// wait until first holds queue: poll metrics queue depth
	for s.Metrics().QueueDepth == 0 { }
	_, err := s.AppendBatch(context.Background(), keeperGrant(), batch("b2"))
	if !errors.Is(err, ErrBackpressure) { t.Fatalf("want 429 err=%v", err) }
	close(release)
	if err := <-done; err != nil { t.Fatal(err) }
	if _, err := s.AppendBatch(context.Background(), keeperGrant(), batch("b2")); err != nil {
		t.Fatalf("retry after 429 lost: %v", err)
	}
	m := s.Metrics()
	if m.Backpressure429Total != 1 || m.AppendTotal < 2 { t.Fatalf("metrics=%+v", m) }
	kw, _ := s.EvidenceKeywords(keeperGrant())
	if !strings.Contains(strings.Join(kw, ","), "data_backpressure_429") { t.Fatalf("kw=%v", kw) }
}

// S2 boundary: oversize batch rejected, nothing written
func TestOversizeBatchRejected(t *testing.T) {
	s := openTmp(t, Options{MaxBatchRows: 2})
	if _, err := s.AppendBatch(context.Background(), keeperGrant(), batch("big")); err == nil {
		t.Fatal("oversize accepted")
	}
	counts, _ := s.Counts(keeperGrant())
	if counts["keeper_tasks"] != 0 { t.Fatalf("partial write %v", counts) }
}

// S3 error: executor zero-read, per-op deny, audit fail-closed, redaction, SQLITE_FULL rollback
func TestExecutorZeroReadAndOpDeny(t *testing.T) {
	s := openTmp(t, Options{})
	exec := Grant{Token: "cbd_execsecret", Ops: []string{"append", "read", "admin"}, Role: "executor"}
	if _, err := s.Counts(exec); !errors.Is(err, ErrDenied) { t.Fatalf("executor read err=%v", err) }
	ro := Grant{Token: "cbd_ro", Ops: []string{"read"}, Role: "keeper"}
	_, err := s.AppendBatch(context.Background(), ro, batch("x"))
	if !errors.Is(err, ErrDenied) { t.Fatalf("op deny err=%v", err) }
	if strings.Contains(err.Error(), "cbd_") { t.Fatalf("token leaked in error: %v", err) }
	bad := Grant{Token: "plain", Ops: []string{"append"}, Role: "keeper"}
	if _, err := s.AppendBatch(context.Background(), bad, batch("y")); !errors.Is(err, ErrDenied) {
		t.Fatalf("non-cbd grant err=%v", err)
	}
}
func TestAuditFailClosedRollback(t *testing.T) {
	s := openTmp(t, Options{Audit: func(string) error { return errors.New("audit down") }})
	if _, err := s.AppendBatch(context.Background(), keeperGrant(), batch("a1")); !errors.Is(err, ErrAudit) {
		t.Fatalf("err=%v", err)
	}
	counts, _ := s.Counts(keeperGrant())
	if counts["keeper_tasks"] != 0 || counts["envelopes"] != 0 { t.Fatalf("half write %v", counts) }
}
func TestSQLiteFullRollbackNoHalfWrite(t *testing.T) {
	s := openTmp(t, Options{Failpoint: func(stage string) error {
		if stage == "before_commit" { return ErrFull }
		return nil
	}})
	if _, err := s.AppendBatch(context.Background(), keeperGrant(), batch("f1")); !errors.Is(err, ErrFull) {
		t.Fatalf("err=%v", err)
	}
	counts, _ := s.Counts(keeperGrant())
	if counts["keeper_tasks"] != 0 { t.Fatalf("half write %v", counts) }
	if s.Metrics().SQLiteFullTotal != 1 { t.Fatalf("metrics=%+v", s.Metrics()) }
}

// S5 regression: mysql dialect rejected, sqlite ok, restore marker
func TestDialectAndRestore(t *testing.T) {
	if _, err := DialectFor("mysql"); err == nil { t.Fatal("mysql accepted") }
	if _, err := DialectFor("sqlite"); err != nil { t.Fatal(err) }
	s := openTmp(t, Options{})
	if err := s.MarkRestored(keeperGrant()); err != nil { t.Fatal(err) }
	kw, _ := s.EvidenceKeywords(keeperGrant())
	if !strings.Contains(strings.Join(kw, ","), "litestream_restore_ok") { t.Fatalf("kw=%v", kw) }
	if s.Metrics().RestoreTotal != 1 { t.Fatalf("metrics=%+v", s.Metrics()) }
}

// S4 wiring smoke is via cmd caller (green); property: random batch ids idempotent
func TestPropertyIdempotent(t *testing.T) {
	s := openTmp(t, Options{})
	for i := 0; i < 20; i++ {
		id := string(rune('a'+i)) + "-batch"
		if _, err := s.AppendBatch(context.Background(), keeperGrant(), batch(id)); err != nil { t.Fatal(err) }
		r, err := s.AppendBatch(context.Background(), keeperGrant(), batch(id))
		if err != nil || !r.Duplicate { t.Fatalf("i=%d r=%+v err=%v", i, r, err) }
	}
}
