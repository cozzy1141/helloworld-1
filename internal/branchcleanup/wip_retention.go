package branchcleanup

import (
	"strings"
	"time"
)

// WIP checkpoint retention.
//
// refs/heads/wip/<id> is written every checkpoint interval by the owning
// session (cmd/acp-remote/session_checkpoint.go) and is kept by ordinary
// post-merge cleanup (defaultKeepPatterns). Without an expiry path the
// namespace grows by one ref per session forever, so retention is a
// separate, control-plane-owned decision:
//
//   - a wip ref whose session is still alive is always kept;
//   - a wip ref with an unknown tip time is always kept (fail closed:
//     missing evidence is never treated as "old");
//   - otherwise a wip ref becomes delete-eligible only when its tip is
//     older than the retention age (default 7 days: long enough to
//     recover work from a dead lease by hand, short enough to bound
//     growth to roughly one week of sessions).
//
// This file is the pure decision only. The executor (enumerate wip/* via
// ls-remote, read each tip's committer time, join session liveness from
// the fleet ledger, delete with a control-plane credential — never a
// session capability, which the broker refuses for wip deletion — and
// verify absence with ls-remote) is deliberately not wired here: it
// needs the liveness source and a shadow-first listing pass before any
// real deletion. See the wip checkpoint report for the executor spec.
const DefaultWipRetentionMaxAge = 7 * 24 * time.Hour

// WipRefInfo is one wip/* ref as seen by the retention executor.
type WipRefInfo struct {
	// Branch is the short branch name, e.g. "wip/lane-ckpt-1".
	Branch string
	// TipTime is the tip commit's committer time; zero means unknown.
	TipTime time.Time
	// SessionAlive reports whether the owning session is still live
	// (transcript growing). Unknown liveness must be reported as true.
	SessionAlive bool
}

// WipRetentionDecision reports whether info may be deleted at now.
// maxAge <= 0 selects DefaultWipRetentionMaxAge. The reason is a stable
// machine-readable token for logs and shadow listings.
func WipRetentionDecision(info WipRefInfo, now time.Time, maxAge time.Duration) (deleteEligible bool, reason string) {
	if maxAge <= 0 {
		maxAge = DefaultWipRetentionMaxAge
	}
	branch := strings.TrimSpace(info.Branch)
	if branch != "wip" && !strings.HasPrefix(branch, "wip/") {
		return false, "not_wip"
	}
	if info.SessionAlive {
		return false, "session_alive"
	}
	if info.TipTime.IsZero() {
		return false, "tip_time_unknown"
	}
	if now.Sub(info.TipTime) <= maxAge {
		return false, "within_retention"
	}
	return true, "expired"
}
