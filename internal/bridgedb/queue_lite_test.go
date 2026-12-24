package bridgedb

import "testing"

func qlBase() QueueLiteFilterInput {
	return QueueLiteFilterInput{
		TaskID: "t1", Class: "infra", DedupKey: "k1",
		DepsKnown: true, DepsSatisfied: true,
		GuardPass:   true,
		BudgetKnown: true, BudgetRemaining: 10,
		PoolKnown: true, PoolHealthy: true,
		TrafficKnown: true, Eth0MiBPerMin: 1, Broker60mMB: 0.1,
		LiveTotal: 10, LiveInfra: 6, LiveOkx: 2,
	}
}

func qlHas(codes []string, want string) bool {
	for _, c := range codes {
		if c == want {
			return true
		}
	}
	return false
}

func TestQueueLiteFilter(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*QueueLiteFilterInput)
		want   string // allow|snooze|reject
		code   string
	}{
		{"allow", func(*QueueLiteFilterInput) {}, "allow", ""},
		{"deps_unmet", func(in *QueueLiteFilterInput) { in.DepsSatisfied = false; in.UnmetDeps = []string{"d1"} }, "snooze", "deps_unmet"},
		{"deps_unknown", func(in *QueueLiteFilterInput) { in.DepsKnown = false }, "snooze", "deps_unknown"},
		{"guard", func(in *QueueLiteFilterInput) { in.GuardPass = false }, "reject", "guard_gate"},
		{"budget", func(in *QueueLiteFilterInput) { in.BudgetRemaining = 0 }, "snooze", "budget_exhausted"},
		{"budget_unknown", func(in *QueueLiteFilterInput) { in.BudgetKnown = false }, "snooze", "budget_unknown"},
		{"estimate_ignored_by_filter", func(in *QueueLiteFilterInput) { in.EstimatedCost = 1e9; in.EstimatedTokens = 1e12 }, "allow", ""},
		{"topology_cap", func(in *QueueLiteFilterInput) { in.TopologyLimit = 4; in.TopologyLive = 4 }, "snooze", "topology_cap"},
		{"topology_zero_unlimited", func(in *QueueLiteFilterInput) { in.TopologyLimit = 0; in.TopologyLive = 9999 }, "allow", ""},
		{"pool_unhealthy", func(in *QueueLiteFilterInput) { in.PoolHealthy = false }, "snooze", "pool_unhealthy"},
		{"pool_unknown", func(in *QueueLiteFilterInput) { in.PoolKnown = false }, "snooze", "pool_unknown"},
		{"traffic_eth0_edge", func(in *QueueLiteFilterInput) { in.Eth0MiBPerMin = 5 }, "snooze", "traffic_gate"},
		{"traffic_broker_edge", func(in *QueueLiteFilterInput) { in.Broker60mMB = 1 }, "snooze", "traffic_gate"},
		{"traffic_unknown", func(in *QueueLiteFilterInput) { in.TrafficKnown = false }, "snooze", "traffic_unknown"},
		{"composition_infra_lt_half_okx", func(in *QueueLiteFilterInput) {
			in.Class = "okx"
			in.LiveTotal = 10
			in.LiveInfra = 4
			in.LiveOkx = 1
		}, "snooze", "composition_infra_lt_half"},
		{"composition_okx_gt_third", func(in *QueueLiteFilterInput) {
			in.Class = "okx"
			in.LiveTotal = 9
			in.LiveInfra = 5
			in.LiveOkx = 4
		}, "snooze", "composition_okx_gt_third"},
		{"composition_okx_at_third_ok", func(in *QueueLiteFilterInput) {
			in.Class = "okx"
			in.LiveTotal = 9
			in.LiveInfra = 5
			in.LiveOkx = 3
		}, "allow", ""},
		{"composition_non_okx_unaffected", func(in *QueueLiteFilterInput) {
			in.Class = "project"
			in.LiveTotal = 10
			in.LiveInfra = 1
			in.LiveOkx = 9
		}, "allow", ""},
		{"dedup_conflict", func(in *QueueLiteFilterInput) { in.ExistingDedupKeys = []string{"k1"} }, "reject", "dedup_conflict"},
		{"backpressure_low", func(in *QueueLiteFilterInput) {
			in.IntegrationQueueAgeMs = 2000
			in.IntegrationAgeThresholdMs = 1000
		}, "snooze", "integration_backpressure"},
		{"backpressure_p0_passes", func(in *QueueLiteFilterInput) {
			in.IsP0 = true
			in.IntegrationQueueAgeMs = 2000
			in.IntegrationAgeThresholdMs = 1000
		}, "allow", ""},
		{"reject_beats_snooze", func(in *QueueLiteFilterInput) {
			in.ExistingDedupKeys = []string{"k1"}
			in.Eth0MiBPerMin = 99
		}, "reject", "dedup_conflict"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in := qlBase()
			tc.mutate(&in)
			d := QueueLiteFilter(in)
			if d.Decision != tc.want {
				t.Fatalf("decision=%s want %s codes=%v", d.Decision, tc.want, d.Codes)
			}
			if tc.code != "" && !qlHas(d.Codes, tc.code) {
				t.Fatalf("codes=%v missing %s", d.Codes, tc.code)
			}
			if d.Decision == "snooze" && (d.BurnAttempt || d.BurnStall) {
				t.Fatalf("snooze must not burn attempt/stall: %+v", d)
			}
		})
	}
}

func TestQueueLiteScore(t *testing.T) {
	base := QueueLiteScoreInput{MeasuredCores: 4, MeasuredMemGB: 8, MeasuredLoad: 0.5, Stability: 0.9, LeaseLifeMin: 60}
	big := base
	big.MeasuredCores = 400 // no hard cap: measured capacity keeps scoring higher
	if QueueLiteScore(big) <= QueueLiteScore(base) {
		t.Fatalf("score capped: big=%v base=%v", QueueLiteScore(big), QueueLiteScore(base))
	}
	est := base
	est.EstimatedCost = 1000
	if QueueLiteScore(est) >= QueueLiteScore(base) {
		t.Fatalf("estimate must only lower score: est=%v base=%v", QueueLiteScore(est), QueueLiteScore(base))
	}
	open := base
	open.MeasuredFailures = 10
	open.CircuitFailureThreshold = 3
	if !QueueLiteScoreDetail(open).CircuitOpen {
		t.Fatalf("measured failures must open circuit: %+v", QueueLiteScoreDetail(open))
	}
	zero := QueueLiteScoreInput{} // 0 measured = unlimited/unknown, not a cap reject
	if QueueLiteScoreDetail(zero).CircuitOpen {
		t.Fatalf("zero input must not circuit-break: %+v", QueueLiteScoreDetail(zero))
	}
}

func TestQueueLiteWaitParked(t *testing.T) {
	for _, kind := range []string{"deps", "pool", "traffic", "human", "budget"} {
		d := QueueLiteValidateWait(QueueLiteWaitInput{State: "snooze", Kind: kind, WakeCondition: "x"})
		if !d.Allowed || d.BurnAttempt || d.BurnStall {
			t.Fatalf("kind %s: %+v", kind, d)
		}
	}
	cases := []struct {
		name string
		in   QueueLiteWaitInput
		code string
	}{
		{"missing_wake", QueueLiteWaitInput{State: "snooze", Kind: "deps"}, "wake_condition_missing"},
		{"bad_kind", QueueLiteWaitInput{State: "snooze", Kind: "whatever", WakeCondition: "x"}, "wait_kind_invalid"},
		{"parked_no_checkpoint", QueueLiteWaitInput{State: "parked", Kind: "pool", WakeCondition: "x"}, "checkpoint_ref_missing"},
		{"bulk_cancel", QueueLiteWaitInput{State: "parked", Kind: "pool", WakeCondition: "x", CheckpointRef: "c1", BulkCancel: true}, "never_bulk_cancel"},
		{"bulk_cancel_count", QueueLiteWaitInput{State: "snooze", Kind: "human", WakeCondition: "x", CancelCount: 5}, "never_bulk_cancel"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := QueueLiteValidateWait(tc.in)
			if d.Allowed || !qlHas(d.Codes, tc.code) {
				t.Fatalf("%+v missing %s", d, tc.code)
			}
		})
	}
	d := QueueLiteValidateWait(QueueLiteWaitInput{State: "parked", Kind: "traffic", WakeCondition: "eth0<5", CheckpointRef: "ckpt-1"})
	if !d.Allowed || d.BurnAttempt || d.BurnStall {
		t.Fatalf("parked ok: %+v", d)
	}
}

func TestQueueLiteBreakGlass(t *testing.T) {
	base := QueueLiteBreakGlassInput{
		IsP0: true, Owner: "main", Reason: "cred", ExpiryMs: 2000, NowMs: 1000,
		Rollback: "shadow", Model: "m1", BannedModels: []string{"banned-1"},
		AuditActor: "main", AuditEventRef: "ev1", AuditEvidenceRef: "sha1",
	}
	if d := QueueLiteBreakGlass(base); !d.Allowed || len(d.MissingAudit) != 0 {
		t.Fatalf("ok case: %+v", d)
	}
	cases := []struct {
		name   string
		mutate func(*QueueLiteBreakGlassInput)
		code   string
	}{
		{"not_p0", func(in *QueueLiteBreakGlassInput) { in.IsP0 = false }, "not_p0"},
		{"no_owner", func(in *QueueLiteBreakGlassInput) { in.Owner = "" }, "claim_owner_missing"},
		{"no_reason", func(in *QueueLiteBreakGlassInput) { in.Reason = "" }, "claim_reason_missing"},
		{"no_expiry", func(in *QueueLiteBreakGlassInput) { in.ExpiryMs = 0 }, "claim_expiry_missing"},
		{"expired", func(in *QueueLiteBreakGlassInput) { in.ExpiryMs = 1000 }, "claim_expired"},
		{"no_rollback", func(in *QueueLiteBreakGlassInput) { in.Rollback = "" }, "claim_rollback_missing"},
		{"banned_model", func(in *QueueLiteBreakGlassInput) { in.Model = "banned-1" }, "banned_model"},
		{"already_used", func(in *QueueLiteBreakGlassInput) { in.AlreadyUsed = true }, "break_glass_already_used"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in := base
			tc.mutate(&in)
			d := QueueLiteBreakGlass(in)
			if d.Allowed || !qlHas(d.Codes, tc.code) {
				t.Fatalf("%+v missing %s", d, tc.code)
			}
		})
	}
	in := base
	in.AuditEventRef = ""
	in.AuditEvidenceRef = ""
	d := QueueLiteBreakGlass(in)
	if !d.Allowed || len(d.MissingAudit) != 2 || !qlHas(d.Codes, "audit_incomplete") {
		t.Fatalf("audit missing must be named: %+v", d)
	}
}

func TestQueueLitePlanExport(t *testing.T) {
	exp := []QueueLitePlanRow{{Key: "a", Content: "1"}, {Key: "b", Content: "2"}, {Key: "c", Content: "3"}}
	dual := []QueueLitePlanRow{{Key: "a", Content: "1"}, {Key: "b", Content: "X"}, {Key: "d", Content: "4"}}
	r := QueueLitePlanDiff(exp, dual, map[string]bool{"b": true})
	if r.Converged || len(r.DiffKeys) != 3 {
		t.Fatalf("diff: %+v", r)
	}
	if len(r.UnexplainedKeys) != 2 || qlHas(r.UnexplainedKeys, "b") {
		t.Fatalf("unexplained must name c,d only: %+v", r)
	}
	kinds := map[string]string{}
	for _, e := range r.Entries {
		kinds[e.Key] = e.Kind
	}
	if kinds["b"] != "content_mismatch" || kinds["c"] != "only_export" || kinds["d"] != "only_dual_write" {
		t.Fatalf("kinds: %v", kinds)
	}
	if r2 := QueueLitePlanDiff(exp, exp, nil); !r2.Converged || len(r2.DiffKeys) != 0 {
		t.Fatalf("converged: %+v", r2)
	}
	if d := QueueLitePlanHandWrite("hand_edit"); d.Allowed || !qlHas(d.Codes, "plan_hand_write_rejected") {
		t.Fatalf("hand write: %+v", d)
	}
	if d := QueueLitePlanHandWrite("db_export"); !d.Allowed {
		t.Fatalf("db export write: %+v", d)
	}
	f := QueueLitePlanExportOutcome(QueueLitePlanExportInput{
		ExportSucceeded: false, PreviousVersion: "v7", PreviousHash: "h7", NewVersion: "v8",
	})
	if !f.KeepPrevious || f.Truncate || !f.Alert || f.ServedVersion != "v7" {
		t.Fatalf("export failure must keep previous: %+v", f)
	}
	ok := QueueLitePlanExportOutcome(QueueLitePlanExportInput{
		ExportSucceeded: true, PreviousVersion: "v7", NewVersion: "v8",
	})
	if ok.KeepPrevious || ok.ServedVersion != "v8" {
		t.Fatalf("export ok: %+v", ok)
	}
}

func TestQueueLitePlanCutoverGate(t *testing.T) {
	i7, cov, qat, delay := 7, 1.0, true, 1.0
	pass := QueueLitePlanCutover(QueueLitePlanCutoverInput{
		DiffZeroDays: &i7, IntakeCoverage: &cov, QATComputable: &qat, ExportDelayRounds: &delay,
	})
	if pass.Status != "PASS" {
		t.Fatalf("pass: %+v", pass)
	}
	unknown := QueueLitePlanCutover(QueueLitePlanCutoverInput{DiffZeroDays: &i7})
	if unknown.Status != "UNKNOWN" || len(unknown.Missing) != 3 {
		t.Fatalf("missing data must be UNKNOWN never PASS: %+v", unknown)
	}
	i6 := 6
	fail := QueueLitePlanCutover(QueueLitePlanCutoverInput{
		DiffZeroDays: &i6, IntakeCoverage: &cov, QATComputable: &qat, ExportDelayRounds: &delay,
	})
	if fail.Status != "FAIL" || fail.Items["diff_zero_days"] != "FAIL" {
		t.Fatalf("fail: %+v", fail)
	}
	lowCov, noQat, slow := 0.99, false, 1.5
	for name, in := range map[string]QueueLitePlanCutoverInput{
		"coverage": {DiffZeroDays: &i7, IntakeCoverage: &lowCov, QATComputable: &qat, ExportDelayRounds: &delay},
		"qat":      {DiffZeroDays: &i7, IntakeCoverage: &cov, QATComputable: &noQat, ExportDelayRounds: &delay},
		"delay":    {DiffZeroDays: &i7, IntakeCoverage: &cov, QATComputable: &qat, ExportDelayRounds: &slow},
	} {
		if got := QueueLitePlanCutover(in); got.Status != "FAIL" {
			t.Fatalf("%s: %+v", name, got)
		}
	}
}

func TestQueueLiteEnforceCircuit(t *testing.T) {
	rate, df, growth := 0.41, 1.5, 2.1
	r := QueueLiteEnforceCircuit(QueueLiteEnforceInput{
		FalseRedBlockedP0: 1, DoubleClaimTrueRows: 1, LostTasks: 1,
		RollingCancelledRate: &rate, DfFreeGB: &df, EventGrowthRatio: &growth,
	})
	if !r.DegradeShadow || !r.StopAutoSuccessor || !r.OverallFail || !r.ReturnManual || !r.Downsample {
		t.Fatalf("all breakers: %+v", r)
	}
	for _, code := range []string{"false_red_blocked_p0", "double_claim_true_row", "lost_or_double_dispatch", "rolling_cancelled_gt_40pct", "df_lt_2g", "event_growth_gt_2x"} {
		if !qlHas(r.Codes, code) {
			t.Fatalf("codes %v missing %s", r.Codes, code)
		}
	}
	edgeRate, edgeDf, edgeGrowth := 0.40, 2.0, 2.0
	edge := QueueLiteEnforceCircuit(QueueLiteEnforceInput{
		DoubleDispatch: 0, RollingCancelledRate: &edgeRate, DfFreeGB: &edgeDf, EventGrowthRatio: &edgeGrowth,
	})
	if edge.OverallFail || edge.ReturnManual || edge.Downsample || len(edge.Codes) != 0 {
		t.Fatalf("edges must not trip: %+v", edge)
	}
	dd := QueueLiteEnforceCircuit(QueueLiteEnforceInput{DoubleDispatch: 1})
	if !dd.OverallFail {
		t.Fatalf("double dispatch FAIL: %+v", dd)
	}
	if len(dd.Unknown) != 3 {
		t.Fatalf("missing counters named UNKNOWN: %+v", dd)
	}
}
