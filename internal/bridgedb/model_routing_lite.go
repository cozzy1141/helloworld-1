package bridgedb

import "strings"

// Model routing lite (B8, local K-I): pure decision kernel only. No table,
// no flag, no DB write, no probing, no settings write. Callers (reconciler /
// queue claim / settings projector) own every side effect and event row.
// Reuses the B1 single-point taxonomy ClassifyModelError and the registry
// row shape ModelRegistryRow; nothing here redefines them. User-pinned and
// banned handling follows the taskbook hard boundary: automatic logic may
// degrade inside the approved chain, half-open probe and switch back, and
// block banned rows — it never enables a pinned row, never selects banned
// or chain-external models on its own, and never rewrites chain membership.

// --- 1. Error classification -> action -------------------------------------

type MRLSignal struct {
	Status  int
	Body    string
	Attempt int // retries already spent on this model (transient)
	// MaxRetries caps same-model transient retries; <=0 means default 2.
	MaxRetries int
	// Unknown-rate window for the shadow downgrade; threshold <=0 means 0.2.
	UnknownCount     int
	WindowTotal      int
	UnknownThreshold float64
}

type MRLDecision struct {
	Class           string `json:"class"`
	Action          string `json:"action"`
	ReasonCode      string `json:"reason_code"`
	TargetState     string `json:"target_state,omitempty"`
	SwitchModel     bool   `json:"switch_model"`
	Backoff         bool   `json:"backoff,omitempty"`
	AIMD            bool   `json:"aimd,omitempty"`
	RetrySameModel  bool   `json:"retry_same_model,omitempty"`
	CountOnly       bool   `json:"count_only,omitempty"`
	DegradeToShadow bool   `json:"degrade_to_shadow,omitempty"`
}

// MRLClassify maps one error signal to class+action. The two 429 kinds are
// never conflated: a credit/balance 429 downs the channel and degrades,
// a plain rate-limit 429 only backs off (AIMD) and keeps the model.
func MRLClassify(in MRLSignal) MRLDecision {
	class := classifyMRL(in.Status, in.Body)
	switch class {
	case "deprecated":
		return MRLDecision{Class: class, Action: "down_and_degrade", ReasonCode: "deprecated_410", TargetState: "down", SwitchModel: true}
	case "credit":
		return MRLDecision{Class: class, Action: "down_and_degrade", ReasonCode: "credit_exhausted", TargetState: "down", SwitchModel: true}
	case "waf":
		return MRLDecision{Class: class, Action: "down_and_degrade", ReasonCode: "waf_blocked", TargetState: "down", SwitchModel: true}
	case "auth":
		return MRLDecision{Class: class, Action: "down_and_degrade", ReasonCode: "auth_failed", TargetState: "down", SwitchModel: true}
	case "rate_limit":
		return MRLDecision{Class: class, Action: "backoff_aimd", ReasonCode: "rate_limit_backoff", Backoff: true, AIMD: true}
	case "transient":
		max := in.MaxRetries
		if max <= 0 {
			max = 2
		}
		if in.Attempt < max {
			return MRLDecision{Class: class, Action: "retry_same_model", ReasonCode: "transient_retry", RetrySameModel: true}
		}
		return MRLDecision{Class: class, Action: "retry_exhausted", ReasonCode: "transient_retry_exhausted"}
	case "tool_broken":
		return MRLDecision{Class: class, Action: "mark_degraded", ReasonCode: "tool_broken", TargetState: "degraded"}
	default: // unknown: count only, never act on an unclassified signal
		threshold := in.UnknownThreshold
		if threshold <= 0 {
			threshold = 0.2
		}
		if in.WindowTotal > 0 && float64(in.UnknownCount)/float64(in.WindowTotal) > threshold {
			return MRLDecision{Class: "unknown", Action: "degrade_to_shadow", ReasonCode: "unknown_rate_over_threshold", CountOnly: true, DegradeToShadow: true}
		}
		return MRLDecision{Class: "unknown", Action: "count_only", ReasonCode: "unknown_count_only", CountOnly: true}
	}
}

// classifyMRL delegates to the B1 single-point taxonomy, pre-checking only
// the strong WAF/auth markers that ClassifyModelError would otherwise see
// after its 429 branch (a Cloudflare 429 is WAF, not rate_limit).
func classifyMRL(status int, body string) string {
	b := strings.ToLower(body)
	credit := strings.Contains(b, "credit") || strings.Contains(b, "insufficient balance") || strings.Contains(b, "quota exceeded")
	if !credit {
		if strings.Contains(b, "cloudflare") || strings.Contains(b, "attention required") ||
			(strings.Contains(b, "waf") && status != 429) {
			return "waf"
		}
		if status == 401 || (status == 403 && (strings.Contains(b, "unauthorized") || strings.Contains(b, "invalid api key"))) {
			return "auth"
		}
	}
	return ClassifyModelError(status, body)
}

// --- 2. Half-open state machine --------------------------------------------

type MRLStateInput struct {
	Current              string // active|degraded|half_open|down|banned
	Role                 string
	PinnedBy             string // "user" = awaiting user order, alarm only
	ConsecutiveProbePass int
	ProbeChatOK          bool
	ProbeToolOK          bool
	CanaryDone           bool
	ExpectedModel        string
	CanaryFirstTurnModel string
	FlapsInWindow        int
	Locked               bool // flap lock already engaged
	ManualUnlockClaim    bool // human claim ticket presented
	DwellMS              int64
	MinDwellMS           int64
	ProbeIntervalMS      int64
}

type MRLStateDecision struct {
	NextState           string `json:"next_state"`
	Action              string `json:"action"`
	ReasonCode          string `json:"reason_code"`
	AllowCanary         bool   `json:"allow_canary,omitempty"`
	Alarm               bool   `json:"alarm,omitempty"`
	Locked              bool   `json:"locked,omitempty"`
	NextProbeIntervalMS int64  `json:"next_probe_interval_ms,omitempty"`
}

// MRLNextState is the deterministic transition judge. Degrade fast,
// switch back slow: down/degraded need 3 consecutive chat+tool probe
// passes to half-open one canary, and only a model-consistent canary
// returns to active. Flapping >=3 in the window locks degraded until a
// human claim unlocks it; probe passes never auto-unlock, never enable a
// user-pinned row, and banned never leaves banned.
func MRLNextState(in MRLStateInput) MRLStateDecision {
	if in.Current == "banned" || in.Role == "banned" {
		return MRLStateDecision{NextState: "banned", Action: "banned_never", ReasonCode: "banned_never_selected"}
	}
	if in.Locked || in.FlapsInWindow >= 3 {
		if in.ManualUnlockClaim && in.Locked {
			return MRLStateDecision{NextState: "degraded", Action: "manual_unlock_accepted", ReasonCode: "flap_lock_manual_unlock"}
		}
		return MRLStateDecision{NextState: "degraded", Action: "flap_locked", ReasonCode: "flap_lock_threshold", Alarm: true, Locked: true}
	}
	probePass := in.ProbeChatOK && in.ProbeToolOK
	if in.PinnedBy == "user" && in.Current != "active" {
		// Pinned rows may be probed and alarmed, never auto-enabled.
		if probePass && in.ConsecutiveProbePass >= 3 {
			return MRLStateDecision{NextState: in.Current, Action: "pinned_alarm_only", ReasonCode: "pinned_probe_pass_alarm_only", Alarm: true}
		}
		return MRLStateDecision{NextState: in.Current, Action: "pinned_alarm_only", ReasonCode: "pinned_awaiting_user_order", Alarm: probePass}
	}
	switch in.Current {
	case "half_open":
		if !in.CanaryDone {
			return MRLStateDecision{NextState: "half_open", Action: "await_canary", ReasonCode: "canary_pending", AllowCanary: true}
		}
		if in.ExpectedModel != "" && in.CanaryFirstTurnModel == in.ExpectedModel {
			if in.DwellMS < in.MinDwellMS {
				return MRLStateDecision{NextState: "half_open", Action: "min_dwell_hold", ReasonCode: "min_dwell_not_met"}
			}
			return MRLStateDecision{NextState: "active", Action: "switchback_active", ReasonCode: "canary_model_consistent"}
		}
		interval := in.ProbeIntervalMS * 2
		if interval <= 0 {
			interval = 60000
		}
		return MRLStateDecision{NextState: "down", Action: "canary_mismatch_down", ReasonCode: "canary_model_mismatch", Alarm: true, NextProbeIntervalMS: interval}
	case "down", "degraded":
		if probePass && in.ConsecutiveProbePass >= 3 {
			if in.DwellMS < in.MinDwellMS {
				return MRLStateDecision{NextState: in.Current, Action: "min_dwell_hold", ReasonCode: "min_dwell_not_met"}
			}
			return MRLStateDecision{NextState: "half_open", Action: "allow_one_canary", ReasonCode: "three_consecutive_probe_pass", AllowCanary: true}
		}
		return MRLStateDecision{NextState: in.Current, Action: "keep_probing", ReasonCode: "probe_passes_below_threshold"}
	case "active":
		return MRLStateDecision{NextState: "active", Action: "stay_active", ReasonCode: "no_transition"}
	default:
		return MRLStateDecision{NextState: in.Current, Action: "unknown_state_hold", ReasonCode: "unknown_state", Alarm: true}
	}
}

// --- 3. Routing -------------------------------------------------------------

type MRLCandidate struct {
	Provider    string
	Model       string
	Role        string // stable|fallback|temp|banned|<external>
	State       string // active|degraded|half_open|down|banned
	PinnedBy    string
	ProbeGated  bool
	ProbePassed bool
}

type MRLBreakGlass struct {
	Candidate  MRLCandidate
	ClaimValid bool // owner/reason/expiry/rollback checked by caller
}

type MRLRouteInput struct {
	Chain      []MRLCandidate
	NeedsTool  bool
	BreakGlass *MRLBreakGlass
}

type MRLRouteDecision struct {
	Selected    bool   `json:"selected"`
	Provider    string `json:"provider,omitempty"`
	Model       string `json:"model,omitempty"`
	Role        string `json:"role,omitempty"`
	RouteReason string `json:"route_reason"`
	Parked      bool   `json:"parked,omitempty"`
	P0          bool   `json:"p0,omitempty"`
	BurnAttempt bool   `json:"burn_attempt"`
}

// MRLRoute picks inside the approved chain only: stable -> fallback ->
// temp (probe-gated; an unprobed temp is never selected). Chain-external
// and banned rows never fill a gap; user-pinned rows are not auto-selected;
// a provider/model pair missing either half is refused. When the whole
// chain is down the task parks without burning an attempt and flags P0.
// Break-glass may name one chain-external non-banned model under a valid
// human claim; banned is refused even then.
func MRLRoute(in MRLRouteInput) MRLRouteDecision {
	for _, pass := range []string{"active", "degraded"} {
		for _, role := range []string{"stable", "fallback", "temp"} {
			for _, c := range in.Chain {
				if c.Role != role || c.State != pass {
					continue
				}
				if c.Provider == "" || c.Model == "" {
					continue // pair missing a half: refuse, never guess
				}
				if c.PinnedBy == "user" {
					continue
				}
				if role == "temp" && !c.ProbePassed {
					continue
				}
				if pass == "degraded" && in.NeedsTool {
					continue // degraded = tool_broken; no tool tasks
				}
				return MRLRouteDecision{
					Selected: true, Provider: c.Provider, Model: c.Model, Role: c.Role,
					RouteReason: "chain_" + role + "_" + pass, BurnAttempt: true,
				}
			}
		}
	}
	if in.BreakGlass != nil && in.BreakGlass.ClaimValid {
		c := in.BreakGlass.Candidate
		if c.Role != "banned" && c.State != "banned" && c.Provider != "" && c.Model != "" && c.PinnedBy != "user" {
			return MRLRouteDecision{
				Selected: true, Provider: c.Provider, Model: c.Model, Role: c.Role,
				RouteReason: "break_glass_claim", BurnAttempt: true,
			}
		}
	}
	return MRLRouteDecision{RouteReason: "all_chain_down_parked", Parked: true, P0: true, BurnAttempt: false}
}

type MRLFirstTurnCheck struct {
	Mismatch   bool   `json:"mismatch"`
	Status     string `json:"status"` // ok|UNKNOWN
	ReasonCode string `json:"reason_code"`
}

// MRLCheckFirstTurn compares the dispatched first_turn_model against the
// routed model. Inconsistency (or a missing reading) is UNKNOWN, never
// silently treated as the routed model.
func MRLCheckFirstTurn(route MRLRouteDecision, firstTurnModel string) MRLFirstTurnCheck {
	if !route.Selected || firstTurnModel == "" {
		return MRLFirstTurnCheck{Status: "UNKNOWN", ReasonCode: "first_turn_model_missing"}
	}
	if firstTurnModel != route.Model {
		return MRLFirstTurnCheck{Mismatch: true, Status: "UNKNOWN", ReasonCode: "model_mismatch"}
	}
	return MRLFirstTurnCheck{Status: "ok", ReasonCode: "first_turn_model_consistent"}
}

// --- 4. Settings projection reconciliation ----------------------------------

type MRLPair struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
}

type MRLSettingsInput struct {
	Projected          MRLPair // bridge-issued provider+model pair
	Executor           MRLPair // executor settings defaultProvider+defaultModel
	Pinned             *MRLPair
	DirectWriteAttempt bool
	DirectWriteSource  string
}

type MRLSettingsDecision struct {
	Status              string `json:"status"` // ok|UNKNOWN
	ReasonCode          string `json:"reason_code"`
	DiffProvider        bool   `json:"diff_provider,omitempty"`
	DiffModel           bool   `json:"diff_model,omitempty"`
	SingleFieldChange   bool   `json:"single_field_change,omitempty"`
	Alarm               bool   `json:"alarm,omitempty"`
	AutoOverwrite       bool   `json:"auto_overwrite"`
	DirectWriteRejected bool   `json:"direct_write_rejected,omitempty"`
}

// MRLReconcileSettings judges the settings projection pair-diff. Provider
// and model move together or not at all: a single-field change (the
// 01:18 defaultModel-only flip) is detected as UNKNOWN. A pinned-value
// mismatch alarms only and is never auto-overwritten. Direct writes by
// keeper/scripts are rejected outright (the reject branch of
// reject-or-detect), with the reason code as evidence.
func MRLReconcileSettings(in MRLSettingsInput) MRLSettingsDecision {
	if in.DirectWriteAttempt {
		return MRLSettingsDecision{Status: "UNKNOWN", ReasonCode: "direct_write_rejected", Alarm: true, DirectWriteRejected: true}
	}
	if in.Projected.Provider == "" || in.Projected.Model == "" || in.Executor.Provider == "" || in.Executor.Model == "" {
		return MRLSettingsDecision{Status: "UNKNOWN", ReasonCode: "pair_incomplete", Alarm: true}
	}
	diffP := in.Projected.Provider != in.Executor.Provider
	diffM := in.Projected.Model != in.Executor.Model
	if !diffP && !diffM {
		return MRLSettingsDecision{Status: "ok", ReasonCode: "settings_in_sync"}
	}
	d := MRLSettingsDecision{Status: "UNKNOWN", DiffProvider: diffP, DiffModel: diffM, Alarm: true}
	if in.Pinned != nil && *in.Pinned == in.Executor {
		d.ReasonCode = "pinned_mismatch_alarm_only"
		return d
	}
	switch {
	case diffM && !diffP:
		d.ReasonCode, d.SingleFieldChange = "single_field_default_model_change", true
	case diffP && !diffM:
		d.ReasonCode, d.SingleFieldChange = "single_field_provider_change", true
	default:
		d.ReasonCode = "pair_mismatch"
	}
	return d
}

// --- 5. Probe judgement -----------------------------------------------------

type MRLProbeInput struct {
	Provider         string
	Model            string
	ChatOK           bool
	ToolOK           bool
	ModelsEndpointOK bool // /v1/models 200: never counts as health
	InFlight         []MRLPair
}

type MRLProbeDecision struct {
	Verdict                string `json:"verdict"` // healthy|degraded|down
	Healthy                bool   `json:"healthy"`
	ToolBroken             bool   `json:"tool_broken,omitempty"`
	AllowToolTasks         bool   `json:"allow_tool_tasks"`
	AllowNewProbe          bool   `json:"allow_new_probe"`
	ProbeLedger            bool   `json:"probe_ledger"`
	CountInTaskDenominator bool   `json:"count_in_task_denominator"`
	ReasonCode             string `json:"reason_code"`
}

// MRLJudgeProbe: healthy requires chat AND tool. Chat-only is
// degraded(tool_broken) and bars tool tasks; a /v1/models 200 alone is
// not health. Single-flight: a second probe for the same provider/model
// while one is in flight is refused. Probe spend is ledgered separately
// and never enters the task denominator.
func MRLJudgeProbe(in MRLProbeInput) MRLProbeDecision {
	d := MRLProbeDecision{AllowNewProbe: true, ProbeLedger: true, CountInTaskDenominator: false}
	for _, p := range in.InFlight {
		if p.Provider == in.Provider && p.Model == in.Model {
			d.AllowNewProbe = false
			d.Verdict = "down"
			d.ReasonCode = "probe_single_flight"
			return d
		}
	}
	switch {
	case in.ChatOK && in.ToolOK:
		d.Verdict, d.Healthy, d.AllowToolTasks, d.ReasonCode = "healthy", true, true, "chat_tool_pass"
	case in.ChatOK:
		d.Verdict, d.ToolBroken, d.ReasonCode = "degraded", true, "tool_broken"
	case in.ModelsEndpointOK && !in.ToolOK:
		d.Verdict, d.ReasonCode = "down", "models_endpoint_not_health"
	default:
		d.Verdict, d.ReasonCode = "down", "chat_probe_failed"
	}
	return d
}
