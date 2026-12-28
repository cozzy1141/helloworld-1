package dash

import "testing"

// timer_stale must name the stale sources so the blocked reason is
// actionable without reading the ledger.
func TestDBReadFrameEvidenceNamesStaleSources(t *testing.T) {
	rep := greenShadowReportForTest()
	rep.Freshness.Status = "stale"
	rep.Freshness.Sources = []DBReadShadowSourceFreshness{
		{Source: "components", Status: "ok"},
		{Source: "sessions", Status: "stale"},
		{Source: "events", Status: "stale"},
	}
	ok, reason := dbReadFrameEvidence(rep)
	if ok || reason != "timer_stale:sessions,events" {
		t.Fatalf("ok=%v reason=%q want timer_stale:sessions,events", ok, reason)
	}
}
