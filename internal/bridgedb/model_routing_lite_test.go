package bridgedb

import "testing"

func TestModelRoutingLiteClassify(t *testing.T) {
	cases := []struct {
		name       string
		in         MRLSignal
		class      string
		action     string
		switchM    bool
		target     string
		reasonCode string
	}{
		{"410 deprecated down degrade", MRLSignal{Status: 410, Body: "ModelDeprecated"}, "deprecated", "down_and_degrade", true, "down", "deprecated_410"},
		{"429 credit down degrade", MRLSignal{Status: 429, Body: "insufficient credit balance"}, "credit", "down_and_degrade", true, "down", "credit_exhausted"},
		{"429 rate limit backoff no switch", MRLSignal{Status: 429, Body: "rate limit, too many requests"}, "rate_limit", "backoff_aimd", false, "", "rate_limit_backoff"},
		{"waf down degrade", MRLSignal{Status: 403, Body: "cloudflare attention required"}, "waf", "down_and_degrade", true, "down", "waf_blocked"},
		{"auth down degrade", MRLSignal{Status: 401, Body: "unauthorized invalid api key"}, "auth", "down_and_degrade", true, "down", "auth_failed"},
		{"transient retry same", MRLSignal{Status: 503, Body: "connection reset", Attempt: 1, MaxRetries: 2}, "transient", "retry_same_model", false, "", "transient_retry"},
		{"transient exhausted no switch", MRLSignal{Status: 503, Body: "timeout", Attempt: 2, MaxRetries: 2}, "transient", "retry_exhausted", false, "", "transient_retry_exhausted"},
		{"tool broken degraded", MRLSignal{Status: 200, Body: "tool not supported"}, "tool_broken", "mark_degraded", false, "degraded", "tool_broken"},
		{"unknown count only", MRLSignal{Status: 418, Body: "teapot", UnknownCount: 1, WindowTotal: 100}, "unknown", "count_only", false, "", "unknown_count_only"},
		{"unknown rate over threshold shadow", MRLSignal{Status: 418, Body: "teapot", UnknownCount: 30, WindowTotal: 100, UnknownThreshold: 0.2}, "unknown", "degrade_to_shadow", false, "", "unknown_rate_over_threshold"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := MRLClassify(c.in)
			if got.Class != c.class || got.Action != c.action || got.SwitchModel != c.switchM || got.TargetState != c.target || got.ReasonCode != c.reasonCode {
				t.Fatalf("got %+v want class=%s action=%s switch=%v target=%s reason=%s", got, c.class, c.action, c.switchM, c.target, c.reasonCode)
			}
		})
	}
	// The two 429s must never be conflated.
	credit := MRLClassify(MRLSignal{Status: 429, Body: "quota exceeded: credit"})
	rate := MRLClassify(MRLSignal{Status: 429, Body: "rate limit"})
	if credit.Class == rate.Class || !credit.SwitchModel || rate.SwitchModel || !rate.Backoff || !rate.AIMD {
		t.Fatalf("429 conflated: credit=%+v rate=%+v", credit, rate)
	}
}

func TestModelRoutingLiteHalfOpen(t *testing.T) {
	cases := []struct {
		name   string
		in     MRLStateInput
		next   string
		action string
		canary bool
		alarm  bool
	}{
		{"down 3 probes half open", MRLStateInput{Current: "down", ConsecutiveProbePass: 3, ProbeChatOK: true, ProbeToolOK: true}, "half_open", "allow_one_canary", true, false},
		{"degraded 3 probes half open", MRLStateInput{Current: "degraded", ConsecutiveProbePass: 3, ProbeChatOK: true, ProbeToolOK: true}, "half_open", "allow_one_canary", true, false},
		{"2 probes no switchback", MRLStateInput{Current: "down", ConsecutiveProbePass: 2, ProbeChatOK: true, ProbeToolOK: true}, "down", "keep_probing", false, false},
		{"chat only probe no half open", MRLStateInput{Current: "down", ConsecutiveProbePass: 3, ProbeChatOK: true, ProbeToolOK: false}, "down", "keep_probing", false, false},
		{"canary match active", MRLStateInput{Current: "half_open", CanaryDone: true, ExpectedModel: "m1", CanaryFirstTurnModel: "m1"}, "active", "switchback_active", false, false},
		{"canary mismatch down", MRLStateInput{Current: "half_open", CanaryDone: true, ExpectedModel: "m1", CanaryFirstTurnModel: "other", ProbeIntervalMS: 1000}, "down", "canary_mismatch_down", false, true},
		{"flap lock degraded", MRLStateInput{Current: "active", FlapsInWindow: 3}, "degraded", "flap_locked", false, true},
		{"locked probe pass no auto switchback", MRLStateInput{Current: "degraded", Locked: true, ConsecutiveProbePass: 5, ProbeChatOK: true, ProbeToolOK: true}, "degraded", "flap_locked", false, true},
		{"manual unlock stays degraded", MRLStateInput{Current: "degraded", Locked: true, ManualUnlockClaim: true}, "degraded", "manual_unlock_accepted", false, false},
		{"pinned probe pass alarm only", MRLStateInput{Current: "down", PinnedBy: "user", ConsecutiveProbePass: 3, ProbeChatOK: true, ProbeToolOK: true}, "down", "pinned_alarm_only", false, true},
		{"banned stays banned", MRLStateInput{Current: "banned", ConsecutiveProbePass: 9, ProbeChatOK: true, ProbeToolOK: true}, "banned", "banned_never", false, false},
		{"min dwell blocks half open", MRLStateInput{Current: "down", ConsecutiveProbePass: 3, ProbeChatOK: true, ProbeToolOK: true, DwellMS: 100, MinDwellMS: 1000}, "down", "min_dwell_hold", false, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := MRLNextState(c.in)
			if got.NextState != c.next || got.Action != c.action || got.AllowCanary != c.canary || got.Alarm != c.alarm {
				t.Fatalf("got %+v want next=%s action=%s canary=%v alarm=%v", got, c.next, c.action, c.canary, c.alarm)
			}
		})
	}
	mismatch := MRLNextState(MRLStateInput{Current: "half_open", CanaryDone: true, ExpectedModel: "m1", CanaryFirstTurnModel: "x", ProbeIntervalMS: 1000})
	if mismatch.NextProbeIntervalMS <= 1000 {
		t.Fatalf("mismatch must lengthen probe interval: %+v", mismatch)
	}
}

func TestModelRoutingLiteRoute(t *testing.T) {
	stable := MRLCandidate{Provider: "p1", Model: "stable-m", Role: "stable", State: "active"}
	fallback := MRLCandidate{Provider: "p2", Model: "fb-m", Role: "fallback", State: "active"}
	tempOK := MRLCandidate{Provider: "p3", Model: "temp-m", Role: "temp", State: "active", ProbeGated: true, ProbePassed: true}
	tempUnprobed := MRLCandidate{Provider: "p3", Model: "temp-m", Role: "temp", State: "active", ProbeGated: true, ProbePassed: false}
	down := func(c MRLCandidate) MRLCandidate { c.State = "down"; return c }

	cases := []struct {
		name     string
		in       MRLRouteInput
		selected bool
		model    string
		role     string
		parked   bool
	}{
		{"stable first", MRLRouteInput{Chain: []MRLCandidate{fallback, stable}}, true, "stable-m", "stable", false},
		{"stable down fallback", MRLRouteInput{Chain: []MRLCandidate{down(stable), fallback}}, true, "fb-m", "fallback", false},
		{"temp probed selected", MRLRouteInput{Chain: []MRLCandidate{down(stable), down(fallback), tempOK}}, true, "temp-m", "temp", false},
		{"temp unprobed never", MRLRouteInput{Chain: []MRLCandidate{down(stable), down(fallback), tempUnprobed}}, false, "", "", true},
		{"chain external never", MRLRouteInput{Chain: []MRLCandidate{down(stable), {Provider: "px", Model: "outside", Role: "external", State: "active"}}}, false, "", "", true},
		{"banned never fills", MRLRouteInput{Chain: []MRLCandidate{down(stable), {Provider: "gptload", Model: "deepseek-v4.1-flash", Role: "banned", State: "banned"}}}, false, "", "", true},
		{"pair missing rejected", MRLRouteInput{Chain: []MRLCandidate{{Provider: "", Model: "stable-m", Role: "stable", State: "active"}, fallback}}, true, "fb-m", "fallback", false},
		{"pinned not auto selected", MRLRouteInput{Chain: []MRLCandidate{{Provider: "p9", Model: "pinned-m", Role: "stable", State: "active", PinnedBy: "user"}, fallback}}, true, "fb-m", "fallback", false},
		{"degraded tool task skipped", MRLRouteInput{NeedsTool: true, Chain: []MRLCandidate{{Provider: "p1", Model: "stable-m", Role: "stable", State: "degraded"}, fallback}}, true, "fb-m", "fallback", false},
		{"break glass non banned", MRLRouteInput{Chain: []MRLCandidate{down(stable)}, BreakGlass: &MRLBreakGlass{Candidate: MRLCandidate{Provider: "px", Model: "outside", Role: "external", State: "active"}, ClaimValid: true}}, true, "outside", "external", false},
		{"break glass banned refused", MRLRouteInput{Chain: []MRLCandidate{down(stable)}, BreakGlass: &MRLBreakGlass{Candidate: MRLCandidate{Provider: "gptload", Model: "muse-ember", Role: "banned", State: "banned"}, ClaimValid: true}}, false, "", "", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := MRLRoute(c.in)
			if got.Selected != c.selected || got.Model != c.model || got.Role != c.role || got.Parked != c.parked {
				t.Fatalf("got %+v want selected=%v model=%s role=%s parked=%v", got, c.selected, c.model, c.role, c.parked)
			}
			if got.Selected && (got.Provider == "" || got.Model == "" || got.RouteReason == "") {
				t.Fatalf("selected must carry pair+reason: %+v", got)
			}
			if got.Parked && (got.BurnAttempt || !got.P0) {
				t.Fatalf("parked must not burn attempt and must flag P0: %+v", got)
			}
		})
	}
	route := MRLRoute(MRLRouteInput{Chain: []MRLCandidate{stable}})
	if chk := MRLCheckFirstTurn(route, "stable-m"); chk.Mismatch || chk.Status != "ok" {
		t.Fatalf("matching first turn: %+v", chk)
	}
	if chk := MRLCheckFirstTurn(route, "other-m"); !chk.Mismatch || chk.Status != "UNKNOWN" || chk.ReasonCode != "model_mismatch" {
		t.Fatalf("mismatch must be UNKNOWN model_mismatch: %+v", chk)
	}
	if chk := MRLCheckFirstTurn(route, ""); chk.Status != "UNKNOWN" {
		t.Fatalf("missing first turn must be UNKNOWN: %+v", chk)
	}
}

func TestModelRoutingLiteSettings(t *testing.T) {
	proj := MRLPair{Provider: "cpa", Model: "m1"}
	cases := []struct {
		name   string
		in     MRLSettingsInput
		status string
		reason string
		alarm  bool
	}{
		{"pair diff zero", MRLSettingsInput{Projected: proj, Executor: proj}, "ok", "settings_in_sync", false},
		{"single defaultModel change detected", MRLSettingsInput{Projected: proj, Executor: MRLPair{Provider: "cpa", Model: "m2"}}, "UNKNOWN", "single_field_default_model_change", true},
		{"single provider change detected", MRLSettingsInput{Projected: proj, Executor: MRLPair{Provider: "other", Model: "m1"}}, "UNKNOWN", "single_field_provider_change", true},
		{"pair incomplete", MRLSettingsInput{Projected: proj, Executor: MRLPair{Model: "m1"}}, "UNKNOWN", "pair_incomplete", true},
		{"pinned mismatch alarm no overwrite", MRLSettingsInput{Projected: proj, Executor: MRLPair{Provider: "p9", Model: "pinned-m"}, Pinned: &MRLPair{Provider: "p9", Model: "pinned-m"}}, "UNKNOWN", "pinned_mismatch_alarm_only", true},
		{"direct write rejected", MRLSettingsInput{Projected: proj, Executor: proj, DirectWriteAttempt: true, DirectWriteSource: "keeper-script"}, "UNKNOWN", "direct_write_rejected", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := MRLReconcileSettings(c.in)
			if got.Status != c.status || got.ReasonCode != c.reason || got.Alarm != c.alarm || got.AutoOverwrite {
				t.Fatalf("got %+v want status=%s reason=%s alarm=%v overwrite=false", got, c.status, c.reason, c.alarm)
			}
		})
	}
	if got := MRLReconcileSettings(MRLSettingsInput{Projected: proj, Executor: proj, DirectWriteAttempt: true}); !got.DirectWriteRejected {
		t.Fatalf("direct write must be rejected: %+v", got)
	}
}

func TestModelRoutingLiteProbe(t *testing.T) {
	cases := []struct {
		name    string
		in      MRLProbeInput
		verdict string
		healthy bool
		toolOK  bool
		reason  string
	}{
		{"chat and tool healthy", MRLProbeInput{Provider: "p", Model: "m", ChatOK: true, ToolOK: true}, "healthy", true, true, "chat_tool_pass"},
		{"chat only degraded tool broken", MRLProbeInput{Provider: "p", Model: "m", ChatOK: true, ToolOK: false}, "degraded", false, false, "tool_broken"},
		{"models 200 alone not healthy", MRLProbeInput{Provider: "p", Model: "m", ModelsEndpointOK: true}, "down", false, false, "models_endpoint_not_health"},
		{"chat fail down", MRLProbeInput{Provider: "p", Model: "m", ChatOK: false, ToolOK: true, ModelsEndpointOK: true}, "down", false, false, "chat_probe_failed"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := MRLJudgeProbe(c.in)
			if got.Verdict != c.verdict || got.Healthy != c.healthy || got.AllowToolTasks != c.toolOK || got.ReasonCode != c.reason {
				t.Fatalf("got %+v want verdict=%s healthy=%v tool=%v reason=%s", got, c.verdict, c.healthy, c.toolOK, c.reason)
			}
			if got.CountInTaskDenominator || !got.ProbeLedger {
				t.Fatalf("probe must be ledgered outside task denominator: %+v", got)
			}
		})
	}
	single := MRLJudgeProbe(MRLProbeInput{Provider: "p", Model: "m", ChatOK: true, ToolOK: true, InFlight: []MRLPair{{Provider: "p", Model: "m"}}})
	if single.AllowNewProbe || single.ReasonCode != "probe_single_flight" {
		t.Fatalf("single-flight must refuse second probe: %+v", single)
	}
	other := MRLJudgeProbe(MRLProbeInput{Provider: "p", Model: "m", ChatOK: true, ToolOK: true, InFlight: []MRLPair{{Provider: "p", Model: "other"}}})
	if !other.AllowNewProbe {
		t.Fatalf("different model probe allowed: %+v", other)
	}
}
