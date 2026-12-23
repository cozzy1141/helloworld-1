package fslock

import (
	"context"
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

func TestSQLiteWriterTimeoutRetriesUntilRelease(t *testing.T) {
	db := filepath.Join(t.TempDir(), "bridge.db")
	_, holder, err := SQLiteWriter(db, true)
	if err != nil {
		t.Fatal(err)
	}
	released := make(chan struct{})
	go func() {
		time.Sleep(80 * time.Millisecond)
		_ = Unlock(holder)
		_ = holder.Close()
		close(released)
	}()
	start := time.Now()
	_, lock, err := SQLiteWriterTimeout(db, false, 2*time.Second)
	if err != nil {
		t.Fatalf("writer did not take over released lock: %v", err)
	}
	if elapsed := time.Since(start); elapsed < 50*time.Millisecond {
		t.Fatalf("writer returned without backing off: %v", elapsed)
	}
	_ = Unlock(lock)
	_ = lock.Close()
	<-released
}

func TestSQLiteWriterTimeoutExpiresAsBusy(t *testing.T) {
	db := filepath.Join(t.TempDir(), "bridge.db")
	_, holder, err := SQLiteWriter(db, true)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = Unlock(holder)
		_ = holder.Close()
	}()
	start := time.Now()
	_, _, err = SQLiteWriterTimeout(db, false, 60*time.Millisecond)
	if !errors.Is(err, ErrSQLiteWriterBusy) {
		t.Fatalf("err=%v want ErrSQLiteWriterBusy", err)
	}
	if elapsed := time.Since(start); elapsed < 50*time.Millisecond {
		t.Fatalf("writer did not wait for bounded timeout: %v", elapsed)
	}
}

func lockPair(t *testing.T) (a, b *os.File) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "ctx.lock")
	var err error
	a, err = os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	b, err = os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close(); b.Close() })
	return a, b
}

func TestLockContextCancel(t *testing.T) {
	a, b := lockPair(t)
	if err := Lock(a, true); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	start := time.Now()
	if err := LockContext(ctx, b, true); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err=%v want deadline", err)
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("取消等了 %s", d)
	}
	Unlock(a)
}

func TestLockContextAcquiresAfterRelease(t *testing.T) {
	a, b := lockPair(t)
	if err := Lock(a, true); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- LockContext(ctx, b, true) }()
	time.Sleep(50 * time.Millisecond)
	Unlock(a)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	Unlock(b)
}
