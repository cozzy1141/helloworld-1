package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestOpenStoresEmptyMeansUnconfigured(t *testing.T) {
	ts, fs, err := openStores("", "", "", "http://127.0.0.1/files")
	if err != nil {
		t.Fatalf("openStores(empty): %v", err)
	}
	if ts != nil {
		t.Errorf("task store = %T, want nil", ts)
	}
	if fs != nil {
		t.Errorf("file store = %T, want nil", fs)
	}
}

func TestOpenStoresBuildsBoth(t *testing.T) {
	taskDir := t.TempDir()
	fileDir := t.TempDir()
	ts, fs, err := openStores(taskDir, fileDir, "test-signing-key-0123456789abcdef", "http://127.0.0.1/files")
	if err != nil {
		t.Fatalf("openStores: %v", err)
	}
	if ts == nil {
		t.Error("task store = nil, want non-nil")
	}
	if fs == nil {
		t.Fatal("file store = nil, want non-nil")
	}
	if got := fs.Root(); got != fileDir {
		t.Errorf("file store root = %q, want %q", got, fileDir)
	}
}

func TestOpenStoresEphemeralKeyWhenUnset(t *testing.T) {
	_, fs, err := openStores("", t.TempDir(), "", "http://127.0.0.1/files")
	if err != nil {
		t.Fatalf("openStores: %v", err)
	}
	if fs == nil {
		t.Fatal("file store = nil, want non-nil with ephemeral key")
	}
}

func TestOpenStoresBadDirErrors(t *testing.T) {
	blocker := filepath.Join(t.TempDir(), "blocker")
	if err := os.WriteFile(blocker, []byte("x"), 0o644); err != nil {
		t.Fatalf("write blocker: %v", err)
	}
	if _, _, err := openStores("", filepath.Join(blocker, "sub"), "k", "http://127.0.0.1/files"); err == nil {
		t.Error("openStores(file under a file) = nil error, want error")
	}
}
