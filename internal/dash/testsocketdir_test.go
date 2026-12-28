package dash

import (
	"testing"

	"github.com/stickland1101/bridge/internal/testsock"
)

// testSocketDir lives in an untagged file: creds_broker_test.go (no build
// tag) uses it, while long_tmpdir_test.go is linux-only. testsock.Dir is
// already GOOS-aware.
func testSocketDir(t *testing.T, pattern string) string {
	t.Helper()
	return testsock.Dir(t, pattern)
}
