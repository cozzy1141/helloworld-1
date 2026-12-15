package credtools

import (
	"path/filepath"
	"strings"
	"testing"
)

// TestAcquireWatchLockRefusesSecondWatcher is the cred-lease watch
// single-instance guard: a duplicate `watch` for the same lease (double
// container start, manual second invocation) must fail before bootstrap —
// not delete the first watcher's env/token files and not burn MaxRenews
// with rival renewals. After release a new watcher may claim the lock.
func TestAcquireWatchLockRefusesSecondWatcher(t *testing.T) {
	lock := filepath.Join(t.TempDir(), "env.watch.lock")
	release, err := acquireWatchLock(lock, "lease-1/lane-1")
	if err != nil {
		t.Fatalf("first acquire: %v", err)
	}
	if _, err := acquireWatchLock(lock, "lease-1/lane-1"); err == nil {
		release()
		t.Fatal("second concurrent watcher acquired the lock; duplicate renewals would burn MaxRenews")
	} else if !strings.Contains(err.Error(), "another cred-lease watcher") {
		t.Fatalf("second acquire error = %v, want clear duplicate-watcher message", err)
	}
	release()
	release2, err := acquireWatchLock(lock, "lease-1/lane-1")
	if err != nil {
		t.Fatalf("acquire after release: %v", err)
	}
	release2()
}

func TestWatchLockPath(t *testing.T) {
	if got := watchLockPath("/a/env", "/a/token", "/a/spec"); got != "/a/env.watch.lock" {
		t.Fatalf("envOut preferred: got %s", got)
	}
	if got := watchLockPath("", "/a/token", "/a/spec"); got != "/a/token.watch.lock" {
		t.Fatalf("tokenOut fallback: got %s", got)
	}
	if got := watchLockPath("", "", "/a/spec"); got != "/a/spec.watch.lock" {
		t.Fatalf("spec fallback: got %s", got)
	}
	if got := watchLockPath("", "", ""); got != "" {
		t.Fatalf("all empty: got %s, want empty (no-op lock)", got)
	}
}
