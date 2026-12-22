package trunkdocs

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"sync"
	"testing"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func openDocsTestDB(t *testing.T) *sql.DB {
	t.Helper()
	store, err := bridgedb.Open(context.Background(), bridgedb.Options{
		Path:       filepath.Join(t.TempDir(), "bridge.db"),
		Role:       "docs-indexer-test",
		NoRegister: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store.SQL()
}

func TestNumberReserveClaimCollision(t *testing.T) {
	db := openDocsTestDB(t)
	ctx := context.Background()
	s := &SQLNumberStore{DB: db}
	a := "docs/adr/0001-a.md"
	b := "docs/adr/0002-b.md"

	n1, err := s.Reserve(ctx, KindADR, a)
	if err != nil || n1 != 1 {
		t.Fatalf("reserve a = %d, %v", n1, err)
	}
	again, err := s.Reserve(ctx, KindADR, a)
	if err != nil || again != n1 {
		t.Fatalf("reserve a must be idempotent: %d, %v", again, err)
	}
	n2, err := s.Reserve(ctx, KindADR, b)
	if err != nil || n2 != 2 {
		t.Fatalf("reserve b = %d, %v", n2, err)
	}
	if err := s.Claim(ctx, KindADR, n1, b); !errors.Is(err, ErrNumberTaken) {
		t.Fatalf("claiming a's number for b = %v, want ErrNumberTaken", err)
	}
	if err := s.Claim(ctx, KindADR, n2, b); err != nil {
		t.Fatalf("claim own number: %v", err)
	}
	if err := s.Claim(ctx, KindADR, 3, b); !errors.Is(err, ErrNumberTaken) {
		t.Fatalf("b claiming a second number = %v, want ErrNumberTaken", err)
	}
	if err := s.Claim(ctx, KindADR, n1, a); err != nil {
		t.Fatalf("claim a's own number: %v", err)
	}
	if _, err := s.Reserve(ctx, KindRFC, a); err == nil {
		t.Fatal("adr path must not reserve an rfc number")
	}
	if _, err := s.Reserve(ctx, KindInvestigation, ""); err == nil {
		t.Fatal("investigations are not numbered")
	}
}

func TestNumberReserveConcurrentIsUnique(t *testing.T) {
	db := openDocsTestDB(t)
	ctx := context.Background()
	s := &SQLNumberStore{DB: db}
	const n = 12
	var wg sync.WaitGroup
	got := make(chan int, n)
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			v, err := s.Reserve(ctx, KindRFC, "")
			if err != nil {
				errs <- err
				return
			}
			got <- v
		}()
	}
	wg.Wait()
	close(got)
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent reserve: %v", err)
	}
	seen := map[int]bool{}
	for v := range got {
		if seen[v] {
			t.Fatalf("duplicate number %d", v)
		}
		seen[v] = true
	}
	if len(seen) != n {
		t.Fatalf("got %d unique numbers, want %d", len(seen), n)
	}
}
