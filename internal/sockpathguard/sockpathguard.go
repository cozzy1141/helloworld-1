// Package sockpathguard ports the Python reference guard
// (u3-32-20261225-0303/sockpath_guard.py) for long-TMPDIR unix sockets.
//
// Linux sockaddr_un.sun_path is 108 bytes including the trailing NUL, so a
// usable socket path is at most 107 bytes. Deep lease/workspace dirs make
// bind fail ("invalid argument" / AF_UNIX path too long). Guard leaves short
// paths unchanged and maps an over-long desired path deterministically to
// <shortBase>/br-<sha256(desired)[:16]>.sock, so the same desired path
// always yields the same socket path (restart-stable) and distinct desired
// paths do not collide. Length is counted in bytes (UTF-8), not runes.
//
// Call sites: apply at every net.Listen("unix", path) / dial site, log the
// original->guarded mapping once, and unlink a stale guarded file before
// bind exactly as with normal sockets. Windows named pipes are unaffected.
package sockpathguard

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
)

// SunPathMax is the usable byte length of sockaddr_un.sun_path
// (108 bytes including the trailing NUL).
const SunPathMax = 107

// maxShortBaseBytes mirrors the reference: a short base longer than this
// (TMPDIR itself too long) is replaced by /tmp, keeping the guarded path
// within SunPathMax (80 + 1 + len("br-") + 16 + len(".sock") = 105).
const maxShortBaseBytes = 80

// Guard returns desired unchanged when it fits in sun_path, otherwise a
// deterministic short socket path under shortBase (os.TempDir() when empty,
// /tmp when that base itself is over-long).
func Guard(desired, shortBase string) string {
	if len(desired) <= SunPathMax {
		return desired
	}
	base := shortBase
	if base == "" {
		base = os.TempDir()
	}
	if len(base) > maxShortBaseBytes {
		base = "/tmp"
	}
	sum := sha256.Sum256([]byte(desired))
	digest := hex.EncodeToString(sum[:])[:16]
	guarded := filepath.Join(base, "br-"+digest+".sock")
	// Reference asserts this; with the base cap above it cannot trigger.
	if len(guarded) > SunPathMax {
		guarded = filepath.Join("/tmp", "br-"+digest+".sock")
	}
	return guarded
}
