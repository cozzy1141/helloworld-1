package fsutil

import (
	"errors"
	"os"
)

func WriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	return errors.New("not implemented")
}
