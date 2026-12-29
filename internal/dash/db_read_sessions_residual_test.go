package dash

import "testing"

// sessions is a duplicate legacy reference for the same DB live口径 as
// live_sessions; aggregateShadowPoolStatus already excludes it when
// live_sessions is present. Residuals/evidence must use the same rule,
// otherwise a legacy sessions no_data (pool has no session source) blocks
// the streak forever even though live_sessions carries the comparison.
func TestSessionsResidualExcludedWhenLiveSessionsPresent(t *testing.T) {
	zero := int64(0)
	rep := greenShadowReportForTest()
	for i := range rep.Pools {
		rep.Pools[i].Metrics = map[string]DBReadShadowMetric{
			"components_total":  {Status: DBReadShadowStatusMatch},
			"components_online": {Status: DBReadShadowStatusMatch},
			"live_sessions":     {Legacy: &zero, DB: &zero, Status: DBReadShadowStatusMatch},
			"sessions":          {DB: &zero, Status: DBReadShadowStatusUnknown, Detail: "legacy sessions source no_data/error"},
		}
	}
	for _, r := range dbReadShadowResiduals(rep) {
		if r.Metric == "sessions" {
			t.Fatalf("sessions residual must be excluded when live_sessions present: %+v", r)
		}
	}
	if ok, why := dbReadFrameEvidence(rep); !ok {
		t.Fatalf("frame evidence=%s want green (live_sessions match carries sessions口径)", why)
	}
}

func TestSessionsResidualKeptWithoutLiveSessions(t *testing.T) {
	rep := greenShadowReportForTest()
	rep.Pools[2].Status = DBReadShadowStatusUnknown
	rep.Pools[2].Metrics = map[string]DBReadShadowMetric{
		"sessions": {Status: DBReadShadowStatusUnknown, Detail: "db sessions unobserved"},
	}
	found := false
	for _, r := range dbReadShadowResiduals(rep) {
		if r.Name == "local/sessions" {
			found = true
		}
	}
	if !found {
		t.Fatal("sessions residual must remain when live_sessions absent")
	}
	if ok, why := dbReadFrameEvidence(rep); ok || why != "residual_local/sessions" {
		t.Fatalf("evidence ok=%v why=%s want residual_local/sessions", ok, why)
	}
}

func TestSessionsUnknownWithLiveDiffStillBlocks(t *testing.T) {
	zero, one := int64(0), int64(1)
	rep := greenShadowReportForTest()
	rep.Pools[0].Status = DBReadShadowStatusDiff
	rep.Pools[0].Metrics = map[string]DBReadShadowMetric{
		"live_sessions": {Legacy: &zero, DB: &one, Status: DBReadShadowStatusDiff, Detail: "legacy=0 db=1"},
		"sessions":      {DB: &one, Status: DBReadShadowStatusUnknown, Detail: "legacy sessions source no_data/error"},
	}
	if ok, why := dbReadFrameEvidence(rep); ok || why != "residual_colab/live_sessions" {
		t.Fatalf("evidence ok=%v why=%s want residual_colab/live_sessions", ok, why)
	}
}

// Historical ledger rows recorded the sessions UNKNOWN residual while pool
// status was match (sessions excluded). Re-judging them must apply the
// same exclusion, or pre-fix frames break the streak for 30min after deploy.
func TestLedgerRowSessionsResidualWithMatchPoolCounts(t *testing.T) {
	row := DBReadShadowLedgerRow{
		ReadOnly: true, LegacySource: DBReadShadowLegacySource, Freshness: "ok",
		Pools: map[string]string{
			OverviewPoolColab:  DBReadShadowStatusMatch,
			OverviewPoolKaggle: DBReadShadowStatusMatch,
			OverviewPoolLocal:  DBReadShadowStatusMatch,
		},
		Residuals: []DBReadShadowResidual{
			{Name: "colab/sessions", Pool: "colab", Metric: "sessions", Status: DBReadShadowStatusUnknown, Detail: "legacy sessions source no_data/error"},
			{Name: "kaggle/sessions", Pool: "kaggle", Metric: "sessions", Status: DBReadShadowStatusUnknown, Detail: "legacy sessions source no_data/error"},
		},
	}
	if !dbReadLedgerRowEvidence(row) {
		t.Fatal("match-pool row with only sessions UNKNOWN residuals should count")
	}
	// Pool caliber 2026-12-29: colab ensure-off UNKNOWN counts, local UNKNOWN does not.
	row.Pools[OverviewPoolColab] = DBReadShadowStatusUnknown
	if !dbReadLedgerRowEvidence(row) {
		t.Fatal("colab UNKNOWN (ensure off) row should count")
	}
	row.Pools[OverviewPoolLocal] = DBReadShadowStatusUnknown
	if dbReadLedgerRowEvidence(row) {
		t.Fatal("local UNKNOWN pool row must not count")
	}
}
