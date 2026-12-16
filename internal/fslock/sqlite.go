package fslock

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// ErrSQLiteWriterBusy means a direct writer already owns a shared lock or
// the socket service owns the exclusive writer lock for this database.
var ErrSQLiteWriterBusy = errors.New("sqlite writer ownership conflict")

// SQLiteWriter is a cooperative lock shared by bridgedb and credevents.
// Hold it until all SQLite connections have closed. Never unlink the lock
// file: another process may already have the inode open. Database writers
// must use the same canonical path (no hard-link or bind-mount aliases).
func SQLiteWriter(path string, exclusive bool) (canonical string, lock *os.File, err error) {
	canonical, err = filepath.EvalSymlinks(path)
	if errors.Is(err, os.ErrNotExist) {
		// The DB may not exist yet, but the caller has created its directory.
		// A dangling symlink is not a not-yet-created ordinary DB path.
		if _, lerr := os.Lstat(path); !errors.Is(lerr, os.ErrNotExist) {
			return "", nil, fmt.Errorf("resolve sqlite writer path %s: %w", path, err)
		}
		dir, dirErr := filepath.EvalSymlinks(filepath.Dir(path))
		if dirErr != nil {
			return "", nil, dirErr
		}
		canonical = filepath.Join(dir, filepath.Base(path))
	} else if err != nil {
		return "", nil, err
	}
	f, err := os.OpenFile(canonical+".writer.lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return "", nil, err
	}
	ok, err := TryLock(f, exclusive)
	if err != nil || !ok {
		_ = f.Close()
		if err == nil {
			err = ErrSQLiteWriterBusy
		}
		return "", nil, fmt.Errorf("%s: %w", canonical, err)
	}
	return canonical, f, nil
}
