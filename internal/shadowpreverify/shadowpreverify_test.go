package shadowpreverify

import (
	"testing"
	"time"
)

func rc(v int) *int { return &v }

func TestDecide(t *testing.T) {
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	fresh := now.Add(-time.Hour)
	base := func() *Record {
		return &Record{CandidateID: "pkg1", HeadSHA: "abc123", Status: "green", CloneSmokeRC: rc(0), VerifiedAt: fresh}
	}
	cases := []struct {
		name string
		want string
		rec  *Record
		exp  Decision
	}{
		{"green fresh admits", "abc123", base(), Decision{true, false, "green_fresh"}},
		{"exactly 48h admits", "abc123", func() *Record { r := base(); r.VerifiedAt = now.Add(-48 * time.Hour); return r }(), Decision{true, false, "green_fresh"}},
		{"over 48h stale refresh", "abc123", func() *Record { r := base(); r.VerifiedAt = now.Add(-48*time.Hour - time.Second); return r }(), Decision{false, true, "stale_refresh_due"}},
		{"red rc denies no refresh", "abc123", func() *Record { r := base(); r.CloneSmokeRC = rc(1); return r }(), Decision{false, false, "red_clone_smoke"}},
		{"red status denies even rc0", "abc123", func() *Record { r := base(); r.Status = "red"; return r }(), Decision{false, false, "red_clone_smoke"}},
		{"stale red refreshes", "abc123", func() *Record { r := base(); r.CloneSmokeRC = rc(2); r.VerifiedAt = now.Add(-72 * time.Hour); return r }(), Decision{false, true, "stale_refresh_due"}},
		{"unknown status refresh", "abc123", func() *Record { r := base(); r.Status = "unknown"; return r }(), Decision{false, true, "status_not_green"}},
		{"empty status refresh", "abc123", func() *Record { r := base(); r.Status = ""; return r }(), Decision{false, true, "status_not_green"}},
		{"missing rc refresh", "abc123", func() *Record { r := base(); r.CloneSmokeRC = nil; return r }(), Decision{false, true, "missing_clone_smoke_rc"}},
		{"nil record refresh", "abc123", nil, Decision{false, true, "missing_record"}},
		{"missing candidate refresh", "abc123", func() *Record { r := base(); r.CandidateID = ""; return r }(), Decision{false, true, "missing_candidate"}},
		{"missing want head refresh", "", base(), Decision{false, true, "missing_head"}},
		{"missing rec head refresh", "abc123", func() *Record { r := base(); r.HeadSHA = ""; return r }(), Decision{false, true, "missing_head"}},
		{"head mismatch refresh", "def456", base(), Decision{false, true, "head_mismatch"}},
		{"zero verified refresh", "abc123", func() *Record { r := base(); r.VerifiedAt = time.Time{}; return r }(), Decision{false, true, "missing_verified_at"}},
		{"future verified refresh", "abc123", func() *Record { r := base(); r.VerifiedAt = now.Add(time.Second); return r }(), Decision{false, true, "verified_in_future"}},
		{"verified exactly now admits", "abc123", func() *Record { r := base(); r.VerifiedAt = now; return r }(), Decision{true, false, "green_fresh"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := Decide(now, c.want, c.rec); got != c.exp {
				t.Fatalf("Decide=%+v want %+v", got, c.exp)
			}
		})
	}
	if RefreshAfter != 48*time.Hour {
		t.Fatalf("RefreshAfter=%v want 48h", RefreshAfter)
	}
}
