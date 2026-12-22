package trunkdocs

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestIndexerRunOnceDebounceStateAndMetrics(t *testing.T) {
	root := t.TempDir()
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	writeTestFile(t, root, "docs/adr/0001-a.md", adrDoc(1, "A", "accepted"))
	p := filepath.Join(root, "docs/adr/0001-a.md")
	if err := os.Chtimes(p, now.Add(-time.Minute), now.Add(-time.Minute)); err != nil {
		t.Fatal(err)
	}
	db := openDocsTestDB(t)
	ix := &Indexer{
		Root: root, Store: &SQLIndexStore{DB: db},
		LockPath: filepath.Join(t.TempDir(), "docs.lock"),
		Now:      func() time.Time { return now },
	}
	first, err := ix.RunOnce(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Results) != 1 || !first.Results[0].Written || first.Results[0].Debounced {
		t.Fatalf("first run = %+v", first)
	}
	if first.Results[0].IndexPath != "docs/adr/INDEX.md" {
		t.Fatalf("index path = %s", first.Results[0].IndexPath)
	}
	raw, err := os.ReadFile(filepath.Join(root, "docs/adr/INDEX.md"))
	if err != nil {
		t.Fatal(err)
	}
	if IndexHash(raw) != first.Results[0].Hash {
		t.Fatal("written file hash does not match result")
	}
	second, err := ix.RunOnce(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !second.Results[0].Debounced || second.Results[0].Written {
		t.Fatalf("second run must be debounced: %+v", second.Results[0])
	}
	st, ok, err := (&SQLIndexStore{DB: db}).LoadIndexState(context.Background(), "docs/adr/INDEX.md")
	if err != nil || !ok || st.Hash != first.Results[0].Hash {
		t.Fatalf("state = %+v ok=%v err=%v", st, ok, err)
	}
	var lagCount int
	if err := db.QueryRow(`SELECT COUNT(*) FROM metrics_samples WHERE subject='docs-indexer' AND metric='docs_index_lag_seconds'`).Scan(&lagCount); err != nil {
		t.Fatal(err)
	}
	if lagCount == 0 {
		t.Fatal("lag metric was not recorded")
	}
	if first.OverSLA {
		t.Fatalf("1m lag must be inside the 15m SLA: %+v", first)
	}
}

func TestIndexerLagOverSLAIsRecordedNotWaived(t *testing.T) {
	root := t.TempDir()
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	writeTestFile(t, root, "docs/investigations/2026-12-22-old.md", investigationDoc("old"))
	p := filepath.Join(root, "docs/investigations/2026-12-22-old.md")
	if err := os.Chtimes(p, now.Add(-20*time.Minute), now.Add(-20*time.Minute)); err != nil {
		t.Fatal(err)
	}
	db := openDocsTestDB(t)
	ix := &Indexer{Root: root, Store: &SQLIndexStore{DB: db},
		LockPath: filepath.Join(t.TempDir(), "docs.lock"),
		Now:      func() time.Time { return now }}
	run, err := ix.RunOnce(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !run.OverSLA {
		t.Fatalf("20m lag must be over the 15m SLA: %+v", run)
	}
	var over int
	if err := db.QueryRow(`SELECT COUNT(*) FROM metrics_samples WHERE metric='docs_index_lag_over_sla' AND value=1`).Scan(&over); err != nil {
		t.Fatal(err)
	}
	if over == 0 {
		t.Fatal("over-SLA metric was not recorded")
	}
}

func TestIndexerSingleWriterLock(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, root, "docs/rfcs/0001-r.md", []byte("---\nkind: rfc\nnumber: 1\ntitle: R\nstatus: draft\ncreated: 2026-12-22\n---\n"))
	db := openDocsTestDB(t)
	lock := filepath.Join(t.TempDir(), "docs.lock")
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ix := &Indexer{Root: root, Store: &SQLIndexStore{DB: db}, LockPath: lock}
			_, err := ix.RunOnce(context.Background())
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent indexer: %v", err)
		}
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM docs_index_state`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("index state rows = %d, want 1", n)
	}
}
