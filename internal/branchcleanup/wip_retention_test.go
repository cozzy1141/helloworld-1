package branchcleanup

import (
	"testing"
	"time"
)

func TestWipRetentionDecision(t *testing.T) {
	now := time.Date(2026, 12, 25, 1, 0, 0, 0, time.UTC)
	old := now.Add(-8 * 24 * time.Hour)
	fresh := now.Add(-time.Hour)
	cases := []struct {
		name   string
		info   WipRefInfo
		maxAge time.Duration
		want   bool
		reason string
	}{
		{"alive kept even if old", WipRefInfo{Branch: "wip/a", TipTime: old, SessionAlive: true}, 0, false, "session_alive"},
		{"unknown tip kept", WipRefInfo{Branch: "wip/a"}, 0, false, "tip_time_unknown"},
		{"fresh kept", WipRefInfo{Branch: "wip/a", TipTime: fresh}, 0, false, "within_retention"},
		{"expired eligible", WipRefInfo{Branch: "wip/a", TipTime: old}, 0, true, "expired"},
		{"custom age", WipRefInfo{Branch: "wip/a", TipTime: fresh}, 30 * time.Minute, true, "expired"},
		{"non-wip never", WipRefInfo{Branch: "fix/a", TipTime: old}, 0, false, "not_wip"},
		{"wip-lookalike never", WipRefInfo{Branch: "wip-old/a", TipTime: old}, 0, false, "not_wip"},
	}
	for _, tc := range cases {
		got, reason := WipRetentionDecision(tc.info, now, tc.maxAge)
		if got != tc.want || reason != tc.reason {
			t.Errorf("%s: got (%v,%q) want (%v,%q)", tc.name, got, reason, tc.want, tc.reason)
		}
	}
}
