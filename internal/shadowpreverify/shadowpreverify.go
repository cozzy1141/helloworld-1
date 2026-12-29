// Package shadowpreverify is the shadow-clone pre-verify gate: a candidate
// package may enter the merge window only with a fresh (<=48h) green
// shadow-clone smoke record bound to the exact head SHA. Red never enters;
// missing/unknown/stale evidence denies admission and asks for a refresh
// (re-run of the shadow clone) instead of being read as zero/green.
package shadowpreverify

import "time"

// RefreshAfter is the maximum age of a pre-verify record.
const RefreshAfter = 48 * time.Hour

// Record is one shadow-clone pre-verify result.
type Record struct {
	CandidateID  string
	HeadSHA      string
	Status       string // "green", "red", or anything else = unknown
	CloneSmokeRC *int   // nil = smoke never ran / not recorded
	VerifiedAt   time.Time
}

// Decision is the gate verdict. Refresh means the shadow clone must be
// re-run before the candidate can be reconsidered.
type Decision struct {
	Admit   bool
	Refresh bool
	Reason  string
}

// Decide applies the gate at now for the wanted head SHA.
func Decide(now time.Time, wantHead string, rec *Record) Decision {
	if rec == nil {
		return Decision{false, true, "missing_record"}
	}
	if rec.CandidateID == "" {
		return Decision{false, true, "missing_candidate"}
	}
	if wantHead == "" || rec.HeadSHA == "" {
		return Decision{false, true, "missing_head"}
	}
	if rec.HeadSHA != wantHead {
		return Decision{false, true, "head_mismatch"}
	}
	if rec.VerifiedAt.IsZero() {
		return Decision{false, true, "missing_verified_at"}
	}
	if rec.VerifiedAt.After(now) {
		return Decision{false, true, "verified_in_future"}
	}
	if now.Sub(rec.VerifiedAt) > RefreshAfter {
		return Decision{false, true, "stale_refresh_due"}
	}
	if rec.Status == "red" {
		return Decision{false, false, "red_clone_smoke"}
	}
	if rec.Status != "green" {
		return Decision{false, true, "status_not_green"}
	}
	if rec.CloneSmokeRC == nil {
		return Decision{false, true, "missing_clone_smoke_rc"}
	}
	if *rec.CloneSmokeRC != 0 {
		return Decision{false, false, "red_clone_smoke"}
	}
	return Decision{true, false, "green_fresh"}
}
