package fslock

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestExclusiveLockIsPerHandle(t *testing.T) {
	p := filepath.Join(t.TempDir(), "x.lock")
	a, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()

	if err := Lock(a, true); err != nil {
		t.Fatal(err)
	}
	if ok, err := TryLock(b, true); err != nil || ok {
		t.Fatalf("second exclusive lock ok=%v err=%v", ok, err)
	}
	if ok, err := TryLock(b, false); err != nil || ok {
		t.Fatalf("shared lock while exclusive held ok=%v err=%v", ok, err)
	}
	if err := a.Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		ok, err := TryLock(b, true)
		if err != nil {
			t.Fatal(err)
		}
		if ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("lock was not released after closing the holder")
		}
		time.Sleep(10 * time.Millisecond)
	}
	_ = Unlock(b)
}

func TestLockTimeout(t *testing.T) {
	p := filepath.Join(t.TempDir(), "y.lock")
	a, _ := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	defer a.Close()
	b, _ := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	defer b.Close()
	if err := Lock(a, true); err != nil {
		t.Fatal(err)
	}
	err := LockTimeout(b, true, 30*time.Millisecond)
	if !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("LockTimeout err=%v want deadline", err)
	}
}
