// Package fsutil is the single home for atomic file replacement
// (decouple-2: formerly ~64 hand-rolled tmp+rename copies).
package fsutil

import (
	"errors"
	"os"
	"path/filepath"
)

// WriteFileAtomic writes data to path atomically: parent dirs are created
// (0700), data goes to a temp file in the same directory, is chmod'ed to
// perm, fsync'ed, then renamed over path. On any error the temp file is
// removed and the previous content of path is left untouched.
func WriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	if path == "" {
		return errors.New("fsutil: empty path")
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmpName, err := writeTemp(dir, data, perm)
	if err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return os.Chmod(path, perm)
}

// writeTemp creates, fills, chmods and fsyncs a temp file in dir,
// removing it on any failure.
func writeTemp(dir string, data []byte, perm os.FileMode) (string, error) {
	tmp, err := os.CreateTemp(dir, ".fsutil-*.tmp")
	if err != nil {
		return "", err
	}
	name := tmp.Name()
	for _, step := range []func() error{
		func() error { return tmp.Chmod(perm) },
		func() error { _, err := tmp.Write(data); return err },
		tmp.Sync,
		tmp.Close,
	} {
		if err := step(); err != nil {
			_ = tmp.Close()
			_ = os.Remove(name)
			return "", err
		}
	}
	return name, nil
}
