package actionsdispatch

// Regression tests for the DELETE second-delete-200 root cause (PR#4
// e138a0af): Store's mutex was per-instance while dash constructs a new
// Store per request and the async dispatch goroutine mutates through its
// own instance, so an in-flight load-modify-save could resurrect a deleted
// account. These tests are red before the shared-lock fix, green after.
// Target placement: internal/actionsdispatch/actionsdispatch_delete_race_zq_test.go

import (
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func zqStoreAcct(branch string) Account {
	return Account{Name: "cozzy1141", Owner: "cozzy1141", Repo: "helloworld-1",
		AgentBranch: branch, TokenRef: "cred://github/cozzy1141", Concurrency: 0, Enabled: true}
}

// Second delete is ErrNotFound (handler maps it to 404); survivors keep
// order; re-adding the triple mints a fresh id.
func TestZQStoreDeleteSecondTimeNotFound(t *testing.T) {
	path := filepath.Join(t.TempDir(), "accounts.json")
	s := NewStore(path)
	var ids []string
	for _, branch := range []string{"feature-a", "feature-b", "feature-c"} {
		a, err := s.Add(zqStoreAcct(branch))
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, a.ID)
	}
	if err := s.Delete(ids[1]); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(ids[1]); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second delete err=%v want ErrNotFound", err)
	}
	if err := NewStore(path).Delete(ids[1]); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second delete via new instance err=%v want ErrNotFound", err)
	}
	if err := s.Delete("never-existed"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("delete unknown err=%v want ErrNotFound", err)
	}
	list, err := NewStore(path).List()
	if err != nil || len(list) != 2 || list[0].ID != ids[0] || list[1].ID != ids[2] {
		t.Fatalf("survivors=%+v err=%v want [%s %s]", list, err, ids[0], ids[2])
	}
	if _, err := s.Update(ids[1], Patch{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("update deleted err=%v want ErrNotFound", err)
	}
	readded, err := s.Add(zqStoreAcct("feature-b"))
	if err != nil {
		t.Fatal(err)
	}
	if readded.ID == "" || readded.ID == ids[1] {
		t.Fatalf("re-added id=%q want fresh", readded.ID)
	}
}

// Inflight accounts refuse deletion with ErrValidation and stay listed;
// once inflight drains the same delete succeeds exactly once.
func TestZQStoreDeleteInflightRefused(t *testing.T) {
	path := filepath.Join(t.TempDir(), "accounts.json")
	s := NewStore(path)
	a, err := s.Add(zqStoreAcct("feature-a"))
	if err != nil {
		t.Fatal(err)
	}
	s.mutate(a.ID, func(ac *Account) { ac.Inflight = 2 })
	if err := s.Delete(a.ID); !errors.Is(err, ErrValidation) {
		t.Fatalf("delete inflight err=%v want ErrValidation", err)
	}
	if list, _ := s.List(); len(list) != 1 || list[0].Inflight != 2 {
		t.Fatalf("after refused delete list=%+v", list)
	}
	s.mutate(a.ID, func(ac *Account) { ac.Inflight = 0 })
	if err := s.Delete(a.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(a.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("delete after drain second time err=%v want ErrNotFound", err)
	}
}

// The resurrection race, deterministically: a mutate (dispatch goroutine
// projection update) has loaded the list and is about to save while a
// Delete through a different Store instance runs. With a shared per-path
// lock the delete serializes after the mutate and the account stays
// deleted; with per-instance locks the mutate save resurrects it and the
// next delete returns success (HTTP 200) instead of ErrNotFound (404).
func TestZQStoreConcurrentMutateDoesNotResurrectDeleted(t *testing.T) {
	path := filepath.Join(t.TempDir(), "accounts.json")
	s1 := NewStore(path)
	a, err := s1.Add(zqStoreAcct("feature-a"))
	if err != nil {
		t.Fatal(err)
	}
	entered := make(chan struct{})
	release := make(chan struct{})
	mutateDone := make(chan struct{})
	go func() {
		defer close(mutateDone)
		s1.mutate(a.ID, func(ac *Account) {
			close(entered)
			<-release
			ac.Health = "degraded"
		})
	}()
	<-entered // mutate has loaded, not yet saved

	deleteDone := make(chan error, 1)
	go func() { deleteDone <- NewStore(path).Delete(a.ID) }()
	// Give the delete every chance to interleave (pre-fix it completes
	// here; post-fix it blocks on the shared lock until release).
	var deleteErr error
	deleteFinished := false
	select {
	case deleteErr = <-deleteDone:
		deleteFinished = true
	case <-time.After(500 * time.Millisecond):
	}
	close(release)
	<-mutateDone
	if !deleteFinished {
		select {
		case deleteErr = <-deleteDone:
		case <-time.After(5 * time.Second):
			t.Fatal("delete never completed (lock not released?)")
		}
	}
	if deleteErr != nil {
		t.Fatalf("concurrent delete err=%v", deleteErr)
	}

	list, err := NewStore(path).List()
	if err != nil || len(list) != 0 {
		t.Fatalf("account resurrected after delete: list=%+v err=%v", list, err)
	}
	if err := NewStore(path).Delete(a.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("delete after race err=%v want ErrNotFound (HTTP 404)", err)
	}
}

// Concurrent duplicate adds through different instances: exactly one wins.
func TestZQStoreConcurrentAddDuplicateExactlyOne(t *testing.T) {
	for iter := 0; iter < 20; iter++ {
		path := filepath.Join(t.TempDir(), fmt.Sprintf("accounts-%d.json", iter))
		start := make(chan struct{})
		errs := make(chan error, 2)
		var wg sync.WaitGroup
		for i := 0; i < 2; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, err := NewStore(path).Add(zqStoreAcct("feature-a"))
				errs <- err
			}()
		}
		close(start)
		wg.Wait()
		close(errs)
		var ok, dup int
		for err := range errs {
			switch {
			case err == nil:
				ok++
			case errors.Is(err, ErrDuplicate):
				dup++
			default:
				t.Fatalf("iter %d unexpected add err=%v", iter, err)
			}
		}
		if ok != 1 || dup != 1 {
			t.Fatalf("iter %d ok=%d dup=%d want exactly 1/1", iter, ok, dup)
		}
		if list, _ := NewStore(path).List(); len(list) != 1 {
			t.Fatalf("iter %d list len=%d want 1", iter, len(list))
		}
	}
}
