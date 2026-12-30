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

type guard struct {
	failed  bool
	refresh bool
	reason  string
}

// Decide applies the gate at now for the wanted head SHA. Guards are
// ordered: identity/binding first, then freshness (stale beats red so a
// stale record is refreshed rather than parked), then the smoke result.
func Decide(now time.Time, wantHead string, rec *Record) Decision {
	if rec == nil {
		return Decision{Refresh: true, Reason: "missing_record"}
	}
	guards := []guard{
		{rec.CandidateID == "", true, "missing_candidate"},
		{wantHead == "" || rec.HeadSHA == "", true, "missing_head"},
		{rec.HeadSHA != wantHead, true, "head_mismatch"},
		{rec.VerifiedAt.IsZero(), true, "missing_verified_at"},
		{rec.VerifiedAt.After(now), true, "verified_in_future"},
		{now.Sub(rec.VerifiedAt) > RefreshAfter, true, "stale_refresh_due"},
		{rec.Status == "red", false, "red_clone_smoke"},
		{rec.Status != "green", true, "status_not_green"},
		{rec.CloneSmokeRC == nil, true, "missing_clone_smoke_rc"},
		{rec.CloneSmokeRC != nil && *rec.CloneSmokeRC != 0, false, "red_clone_smoke"},
	}
	for _, g := range guards {
		if g.failed {
			return Decision{Refresh: g.refresh, Reason: g.reason}
		}
	}
	return Decision{Admit: true, Reason: "green_fresh"}
}
