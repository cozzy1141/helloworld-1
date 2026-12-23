package bridgedb

import (
	"errors"
	"strings"
)

// IsSQLiteBusy reports whether err is transient SQLite lock contention.
// SQLITE_BUSY (5) and SQLITE_LOCKED (6), including extended result codes, are
// retryable; modernc's typed *sqlite.Error exposes the numeric code, while the
// message fallback keeps classification working for wrapped/string errors.
func IsSQLiteBusy(err error) bool {
	if err == nil {
		return false
	}
	var coded interface{ Code() int }
	if errors.As(err, &coded) {
		switch coded.Code() & 0xff {
		case 5, 6:
			return true
		}
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "database is locked") ||
		strings.Contains(msg, "sqlite_busy") ||
		strings.Contains(msg, "database table is locked") ||
		strings.Contains(msg, "sqlite_locked")
}
