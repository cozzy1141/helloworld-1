package bridgedb

import "sort"

// K-H queue/export lite (taskbook-B7 tasks 1/2/5/6, slimmed): pure decision
// kernels only. No tables, no flags, no DB writes, no events. Callers wire
// these verdicts into queue claim / PLAN export / enforce circuit later;
// until then nothing here changes production behaviour.
//
// Invariants carried from the taskbook:
//   - estimates feed score only, never filter; 0 limit = unlimited, and
//     backoff comes from measured signals, never a hard-coded cap.
//   - snooze/PARKED never burn attempt/stall; missing data is UNKNOWN,
//     never PASS and never silently 0.
//   - PLAN diff may only be explained by DB events; hand edits are refused.

// --- 1. queue filter + score ---

type QueueLiteFilterInput struct {
	TaskID   string
	Class    string // infra|okx|project|audit|...
	IsP0     bool
	DedupKey string

	DepsKnown     bool
	DepsSatisfied bool
	UnmetDeps     []string

	GuardPass bool

	BudgetKnown     bool
	BudgetRemaining float64
	// Estimates: score-only, filter must ignore them.
	EstimatedCost   float64
	EstimatedTokens float64

	TopologyLive  int
	TopologyLimit int // 0 = unlimited

	PoolKnown   bool
	PoolHealthy bool

	TrafficKnown  bool
	Eth0MiBPerMin float64
	Broker60mMB   float64

	LiveTotal int
	LiveInfra int
	LiveOkx   int

	ExistingDedupKeys []string

	IntegrationQueueAgeMs     int64
	IntegrationAgeThresholdMs int64 // 0 = no backpressure gate configured
}

type QueueLiteDecision struct {
	Decision    string   `json:"decision"` // allow|snooze|reject
	Codes       []string `json:"codes,omitempty"`
	BurnAttempt bool     `json:"burn_attempt"`
	BurnStall   bool     `json:"burn_stall"`
}

// QueueLiteFilter collects every applicable reason code; reject beats
// snooze beats allow. Snooze never burns attempt/stall.
func QueueLiteFilter(in QueueLiteFilterInput) QueueLiteDecision {
	var reject, snooze []string
	if !in.DepsKnown {
		snooze = append(snooze, "deps_unknown")
	} else if !in.DepsSatisfied {
		snooze = append(snooze, "deps_unmet")
	}
	if !in.GuardPass {
		reject = append(reject, "guard_gate")
	}
	if !in.BudgetKnown {
		snooze = append(snooze, "budget_unknown")
	} else if in.BudgetRemaining <= 0 {
		snooze = append(snooze, "budget_exhausted")
	}
	if in.TopologyLimit > 0 && in.TopologyLive >= in.TopologyLimit {
		snooze = append(snooze, "topology_cap")
	}
	if !in.PoolKnown {
		snooze = append(snooze, "pool_unknown")
	} else if !in.PoolHealthy {
		snooze = append(snooze, "pool_unhealthy")
	}
	if !in.TrafficKnown {
		snooze = append(snooze, "traffic_unknown")
	} else if in.Eth0MiBPerMin >= 5 || in.Broker60mMB >= 1 {
		snooze = append(snooze, "traffic_gate")
	}
	if in.Class == "okx" && in.LiveTotal > 0 {
		if in.LiveInfra*2 < in.LiveTotal {
			snooze = append(snooze, "composition_infra_lt_half")
		}
		if in.LiveOkx*3 > in.LiveTotal {
			snooze = append(snooze, "composition_okx_gt_third")
		}
	}
	if in.DedupKey != "" {
		for _, k := range in.ExistingDedupKeys {
			if k == in.DedupKey {
				reject = append(reject, "dedup_conflict")
				break
			}
		}
	}
	if in.IntegrationAgeThresholdMs > 0 &&
		in.IntegrationQueueAgeMs > in.IntegrationAgeThresholdMs && !in.IsP0 {
		snooze = append(snooze, "integration_backpressure")
	}
	switch {
	case len(reject) > 0:
		return QueueLiteDecision{Decision: "reject", Codes: append(reject, snooze...)}
	case len(snooze) > 0:
		return QueueLiteDecision{Decision: "snooze", Codes: snooze}
	default:
		return QueueLiteDecision{Decision: "allow"}
	}
}

type QueueLiteScoreInput struct {
	MeasuredCores           float64
	MeasuredMemGB           float64
	MeasuredLoad            float64 // 0..1 measured utilisation
	Stability               float64 // 0..1 measured survival
	LeaseLifeMin            float64
	EstimatedCost           float64 // estimate: score-only penalty
	MeasuredFailures        int
	CircuitFailureThreshold int // 0 = circuit not configured
}

type QueueLiteScoreResult struct {
	Score       float64 `json:"score"`
	CircuitOpen bool    `json:"circuit_open"`
}

// QueueLiteScoreDetail ranks by measured capacity with no hard cap: more
// measured capacity always scores higher. The only stop is a measured
// failure circuit, never an invented ceiling.
func QueueLiteScoreDetail(in QueueLiteScoreInput) QueueLiteScoreResult {
	score := in.MeasuredCores*10 + in.MeasuredMemGB*2 + in.LeaseLifeMin*0.1
	score *= 0.5 + in.Stability // stability weight, measured
	score -= in.MeasuredLoad * 20
	score -= in.EstimatedCost * 0.01
	open := in.CircuitFailureThreshold > 0 && in.MeasuredFailures >= in.CircuitFailureThreshold
	return QueueLiteScoreResult{Score: score, CircuitOpen: open}
}

func QueueLiteScore(in QueueLiteScoreInput) float64 {
	return QueueLiteScoreDetail(in).Score
}

// --- 2. snooze / PARKED ---

type QueueLiteWaitInput struct {
	State         string // snooze|parked
	Kind          string // deps|pool|traffic|human|budget
	WakeCondition string
	CheckpointRef string // required for parked
	BulkCancel    bool
	CancelCount   int
}

type QueueLiteWaitDecision struct {
	Allowed     bool     `json:"allowed"`
	Codes       []string `json:"codes,omitempty"`
	BurnAttempt bool     `json:"burn_attempt"`
	BurnStall   bool     `json:"burn_stall"`
}

func QueueLiteValidateWait(in QueueLiteWaitInput) QueueLiteWaitDecision {
	var codes []string
	if in.BulkCancel || in.CancelCount > 1 {
		codes = append(codes, "never_bulk_cancel")
	}
	switch in.Kind {
	case "deps", "pool", "traffic", "human", "budget":
	default:
		codes = append(codes, "wait_kind_invalid")
	}
	if in.WakeCondition == "" {
		codes = append(codes, "wake_condition_missing")
	}
	if in.State != "snooze" && in.State != "parked" {
		codes = append(codes, "wait_state_invalid")
	}
	if in.State == "parked" && in.CheckpointRef == "" {
		codes = append(codes, "checkpoint_ref_missing")
	}
	// Snooze/PARKED never burn attempt/stall, allowed or refused.
	return QueueLiteWaitDecision{Allowed: len(codes) == 0, Codes: codes}
}

// --- 3. break-glass ---

type QueueLiteBreakGlassInput struct {
	IsP0         bool
	Owner        string
	Reason       string
	ExpiryMs     int64
	NowMs        int64
	Rollback     string
	Model        string
	BannedModels []string
	AlreadyUsed  bool // one-shot: a consumed claim never re-fires
	// Post-hoc audit fields; missing ones are named, not silently waived.
	AuditActor       string
	AuditEventRef    string
	AuditEvidenceRef string
}

type QueueLiteBreakGlassDecision struct {
	Allowed      bool     `json:"allowed"`
	Codes        []string `json:"codes,omitempty"`
	MissingAudit []string `json:"missing_audit,omitempty"`
}

func QueueLiteBreakGlass(in QueueLiteBreakGlassInput) QueueLiteBreakGlassDecision {
	var codes []string
	if !in.IsP0 {
		codes = append(codes, "not_p0")
	}
	if in.Owner == "" {
		codes = append(codes, "claim_owner_missing")
	}
	if in.Reason == "" {
		codes = append(codes, "claim_reason_missing")
	}
	if in.ExpiryMs == 0 {
		codes = append(codes, "claim_expiry_missing")
	} else if in.ExpiryMs <= in.NowMs {
		codes = append(codes, "claim_expired")
	}
	if in.Rollback == "" {
		codes = append(codes, "claim_rollback_missing")
	}
	for _, m := range in.BannedModels {
		if in.Model != "" && in.Model == m {
			codes = append(codes, "banned_model")
			break
		}
	}
	if in.AlreadyUsed {
		codes = append(codes, "break_glass_already_used")
	}
	var missing []string
	if in.AuditActor == "" {
		missing = append(missing, "audit_actor")
	}
	if in.AuditEventRef == "" {
		missing = append(missing, "audit_event_ref")
	}
	if in.AuditEvidenceRef == "" {
		missing = append(missing, "audit_evidence_ref")
	}
	if len(missing) > 0 {
		codes = append(codes, "audit_incomplete")
	}
	// Audit is post-hoc: it is named when missing but does not block a
	// complete, unexpired P0 claim; every other code blocks.
	allowed := true
	for _, c := range codes {
		if c != "audit_incomplete" {
			allowed = false
		}
	}
	return QueueLiteBreakGlassDecision{Allowed: allowed, Codes: codes, MissingAudit: missing}
}

// --- 4. PLAN export reconciliation ---

type QueueLitePlanRow struct {
	Key     string
	Content string
}

type QueueLitePlanDiffEntry struct {
	Key              string `json:"key"`
	Kind             string `json:"kind"` // content_mismatch|only_export|only_dual_write|duplicate_key
	ExplainedByEvent bool   `json:"explained_by_event"`
}

type QueueLitePlanDiffResult struct {
	Converged       bool                     `json:"converged"`
	DiffKeys        []string                 `json:"diff_keys,omitempty"`
	UnexplainedKeys []string                 `json:"unexplained_keys,omitempty"`
	Entries         []QueueLitePlanDiffEntry `json:"entries,omitempty"`
}

// QueueLitePlanDiff compares exported rows against dual-write rows key by
// key. A diff counts as explained only when a DB event explains it
// (explainedByEvent); anything else is named unexplained.
func QueueLitePlanDiff(exported, dualWrite []QueueLitePlanRow, explainedByEvent map[string]bool) QueueLitePlanDiffResult {
	index := func(rows []QueueLitePlanRow) (map[string]string, map[string]bool) {
		m := map[string]string{}
		dup := map[string]bool{}
		for _, r := range rows {
			if _, ok := m[r.Key]; ok {
				dup[r.Key] = true
			}
			m[r.Key] = r.Content
		}
		return m, dup
	}
	exp, expDup := index(exported)
	dual, dualDup := index(dualWrite)
	keys := map[string]bool{}
	for k := range exp {
		keys[k] = true
	}
	for k := range dual {
		keys[k] = true
	}
	var res QueueLitePlanDiffResult
	for k := range keys {
		var kind string
		ev, inExp := exp[k]
		dv, inDual := dual[k]
		switch {
		case expDup[k] || dualDup[k]:
			kind = "duplicate_key"
		case inExp && inDual && ev != dv:
			kind = "content_mismatch"
		case inExp && !inDual:
			kind = "only_export"
		case !inExp && inDual:
			kind = "only_dual_write"
		default:
			continue
		}
		explained := explainedByEvent[k]
		res.Entries = append(res.Entries, QueueLitePlanDiffEntry{Key: k, Kind: kind, ExplainedByEvent: explained})
		res.DiffKeys = append(res.DiffKeys, k)
		if !explained {
			res.UnexplainedKeys = append(res.UnexplainedKeys, k)
		}
	}
	sort.Strings(res.DiffKeys)
	sort.Strings(res.UnexplainedKeys)
	sort.Slice(res.Entries, func(i, j int) bool { return res.Entries[i].Key < res.Entries[j].Key })
	res.Converged = len(res.DiffKeys) == 0
	return res
}

type QueueLitePlanWriteDecision struct {
	Allowed bool     `json:"allowed"`
	Codes   []string `json:"codes,omitempty"`
}

// QueueLitePlanHandWrite refuses any PLAN write that is not the DB export.
func QueueLitePlanHandWrite(source string) QueueLitePlanWriteDecision {
	if source == "db_export" {
		return QueueLitePlanWriteDecision{Allowed: true}
	}
	return QueueLitePlanWriteDecision{Codes: []string{"plan_hand_write_rejected"}}
}

type QueueLitePlanExportInput struct {
	ExportSucceeded bool
	PreviousVersion string
	PreviousHash    string
	NewVersion      string
}

type QueueLitePlanExportDecision struct {
	KeepPrevious  bool   `json:"keep_previous"`
	Truncate      bool   `json:"truncate"`
	Alert         bool   `json:"alert"`
	ServedVersion string `json:"served_version"`
}

// QueueLitePlanExportOutcome: a failed export keeps serving the previous
// version whole and alerts; it never truncates PLAN to a partial export.
func QueueLitePlanExportOutcome(in QueueLitePlanExportInput) QueueLitePlanExportDecision {
	if in.ExportSucceeded {
		return QueueLitePlanExportDecision{ServedVersion: in.NewVersion}
	}
	return QueueLitePlanExportDecision{
		KeepPrevious: true, Truncate: false, Alert: true,
		ServedVersion: in.PreviousVersion,
	}
}

type QueueLitePlanCutoverInput struct {
	DiffZeroDays      *int     // need >= 7
	IntakeCoverage    *float64 // need >= 1.0
	QATComputable     *bool    // need true
	ExportDelayRounds *float64 // need <= 1
}

type QueueLitePlanCutoverResult struct {
	Status  string            `json:"status"` // PASS|FAIL|UNKNOWN
	Items   map[string]string `json:"items"`
	Missing []string          `json:"missing,omitempty"`
}

// QueueLitePlanCutover judges each cutover item; missing data is UNKNOWN
// and can never yield PASS. A measured failure is FAIL even if other
// items are still unknown.
func QueueLitePlanCutover(in QueueLitePlanCutoverInput) QueueLitePlanCutoverResult {
	items := map[string]string{}
	var missing []string
	judge := func(name string, present, pass bool) {
		switch {
		case !present:
			items[name] = "UNKNOWN"
			missing = append(missing, name)
		case pass:
			items[name] = "PASS"
		default:
			items[name] = "FAIL"
		}
	}
	judge("diff_zero_days", in.DiffZeroDays != nil, in.DiffZeroDays != nil && *in.DiffZeroDays >= 7)
	judge("intake_coverage", in.IntakeCoverage != nil, in.IntakeCoverage != nil && *in.IntakeCoverage >= 1.0)
	judge("qat_computable", in.QATComputable != nil, in.QATComputable != nil && *in.QATComputable)
	judge("export_delay_rounds", in.ExportDelayRounds != nil, in.ExportDelayRounds != nil && *in.ExportDelayRounds <= 1)
	sort.Strings(missing)
	status := "PASS"
	for _, v := range items {
		if v == "FAIL" {
			status = "FAIL"
		}
	}
	if status != "FAIL" && len(missing) > 0 {
		status = "UNKNOWN"
	}
	return QueueLitePlanCutoverResult{Status: status, Items: items, Missing: missing}
}

// --- 5. enforce circuit breakers ---

type QueueLiteEnforceInput struct {
	FalseRedBlockedP0    int
	DoubleClaimTrueRows  int
	LostTasks            int
	DoubleDispatch       int
	RollingCancelledRate *float64 // > 0.40 returns to manual
	DfFreeGB             *float64 // < 2 downsamples
	EventGrowthRatio     *float64 // > 2 downsamples
}

type QueueLiteEnforceResult struct {
	DegradeShadow     bool     `json:"degrade_shadow"`
	StopAutoSuccessor bool     `json:"stop_auto_successor"`
	OverallFail       bool     `json:"overall_fail"`
	ReturnManual      bool     `json:"return_manual"`
	Downsample        bool     `json:"downsample"`
	Codes             []string `json:"codes,omitempty"`
	Unknown           []string `json:"unknown,omitempty"`
}

// QueueLiteEnforceCircuit maps measured counters to automatic degrade
// actions. Missing counters are named UNKNOWN, never treated as 0-pass.
func QueueLiteEnforceCircuit(in QueueLiteEnforceInput) QueueLiteEnforceResult {
	var r QueueLiteEnforceResult
	if in.FalseRedBlockedP0 >= 1 {
		r.DegradeShadow = true
		r.Codes = append(r.Codes, "false_red_blocked_p0")
	}
	if in.DoubleClaimTrueRows >= 1 {
		r.StopAutoSuccessor = true
		r.Codes = append(r.Codes, "double_claim_true_row")
	}
	if in.LostTasks > 0 || in.DoubleDispatch > 0 {
		r.OverallFail = true
		r.Codes = append(r.Codes, "lost_or_double_dispatch")
	}
	if in.RollingCancelledRate == nil {
		r.Unknown = append(r.Unknown, "rolling_cancelled_rate")
	} else if *in.RollingCancelledRate > 0.40 {
		r.ReturnManual = true
		r.Codes = append(r.Codes, "rolling_cancelled_gt_40pct")
	}
	downsample := false
	if in.DfFreeGB == nil {
		r.Unknown = append(r.Unknown, "df_free_gb")
	} else if *in.DfFreeGB < 2 {
		downsample = true
		r.Codes = append(r.Codes, "df_lt_2g")
	}
	if in.EventGrowthRatio == nil {
		r.Unknown = append(r.Unknown, "event_growth_ratio")
	} else if *in.EventGrowthRatio > 2 {
		downsample = true
		r.Codes = append(r.Codes, "event_growth_gt_2x")
	}
	r.Downsample = downsample
	sort.Strings(r.Unknown)
	return r
}
