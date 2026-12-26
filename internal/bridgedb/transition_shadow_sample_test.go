package bridgedb

import (
	"context"
	"encoding/json"
	"testing"
)

// K-V: shadow divergence must leave one attributable sample row per
// task+reason_code per hour (K-U collector reads kind+reason_code and
// payload shadow_red), while the aggregate count stays exact.

func sampleRows(t *testing.T, s *Store, taskID string) []struct {
	Reason  string
	Payload map[string]any
} {
	t.Helper()
	rows, err := s.db.Query(`SELECT COALESCE(reason_code,''),COALESCE(payload_json,'{}')
		FROM task_events WHERE task_id=? AND kind='transition_rejected_sample' ORDER BY event_id`, taskID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []struct {
		Reason  string
		Payload map[string]any
	}
	for rows.Next() {
		var reason, payload string
		if err := rows.Scan(&reason, &payload); err != nil {
			t.Fatal(err)
		}
		m := map[string]any{}
		if err := json.Unmarshal([]byte(payload), &m); err != nil {
			t.Fatalf("sample payload not json %q: %v", payload, err)
		}
		out = append(out, struct {
			Reason  string
			Payload map[string]any
		}{reason, m})
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func aggregateByReason(t *testing.T, s *Store, taskID, reason string) int {
	t.Helper()
	var cnt int
	if err := s.db.QueryRow(`SELECT COALESCE(SUM(count),0) FROM transition_rejections
		WHERE task_id=? AND reason_code=?`, taskID, reason).Scan(&cnt); err != nil {
		t.Fatal(err)
	}
	return cnt
}

func TestShadowDivergenceSampleRowCappedAggregateExact(t *testing.T) {
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	mkTask(t, s, "kv-div", "queued")
	// Three divergences, two distinct to_states: cap is per
	// task+reason_code per hour, not per (from,to,actor) tuple.
	for _, to := range []string{"done", "done", "merged"} {
		res, ran := shadowCheckTransition(ctx, s, "kv-div", "queued", to, "test")
		if !ran || res.Allowed {
			t.Fatalf("shadow %s res=%+v ran=%v want rejected", to, res, ran)
		}
	}
	if got := aggregateByReason(t, s, "kv-div", "shadow_divergence"); got != 3 {
		t.Fatalf("aggregate shadow_divergence=%d want 3 (PASS_TO_PASS)", got)
	}
	samples := sampleRows(t, s, "kv-div")
	if len(samples) != 1 {
		t.Fatalf("sample rows=%d want exactly 1 (per task+reason/hour cap)", len(samples))
	}
	if samples[0].Reason != "shadow_divergence" {
		t.Fatalf("sample reason_code=%q want shadow_divergence", samples[0].Reason)
	}
	p := samples[0].Payload
	if p["reason_code"] != "shadow_divergence" || p["shadow_red"] != true ||
		p["from_state"] != "queued" || p["to_state"] != "done" {
		t.Fatalf("sample payload=%v want reason_code/shadow_red=true/from_state/to_state", p)
	}
	if got := shadowTaskState(t, s, "kv-div"); got != "queued" {
		t.Fatalf("shadow mutated state=%s want queued", got)
	}
}

func TestShadowKnownLegacySampleDoesNotPolluteTrueDivergence(t *testing.T) {
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	mkTask(t, s, "kv-legacy", "queued")
	// known_legacy classification (K-M) passes its reason_code through
	// Transition; the sample must keep it and must not read as a true
	// red to the K-U collector (payload shadow_red=false).
	for i := 0; i < 2; i++ {
		res, err := s.Transition(ctx, TransitionRequest{
			TaskID: "kv-legacy", FromState: "queued", ToState: "done",
			Actor: "test", ReasonCode: "shadow_divergence_known_legacy",
			Mode: TransitionShadow,
		})
		if err != nil || res.Allowed {
			t.Fatalf("known_legacy shadow res=%+v err=%v", res, err)
		}
	}
	if got := aggregateByReason(t, s, "kv-legacy", "shadow_divergence_known_legacy"); got != 2 {
		t.Fatalf("aggregate known_legacy=%d want 2", got)
	}
	if got := aggregateByReason(t, s, "kv-legacy", "shadow_divergence"); got != 0 {
		t.Fatalf("true divergence polluted: %d want 0", got)
	}
	samples := sampleRows(t, s, "kv-legacy")
	if len(samples) != 1 || samples[0].Reason != "shadow_divergence_known_legacy" {
		t.Fatalf("samples=%+v want 1 known_legacy row", samples)
	}
	if samples[0].Payload["shadow_red"] != false ||
		samples[0].Payload["reason_code"] != "shadow_divergence_known_legacy" {
		t.Fatalf("known_legacy payload=%v want shadow_red=false", samples[0].Payload)
	}
}

func TestShadowSampleAggregateOnlyAndLegalUnchanged(t *testing.T) {
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	// AggregateOnly callers (e.g. shadow_error) keep aggregate-only.
	mkTask(t, s, "kv-agg", "queued")
	if _, err := s.Transition(ctx, TransitionRequest{
		TaskID: "kv-agg", FromState: "queued", ToState: "done", Actor: "test",
		ReasonCode: "shadow_error", AggregateOnly: true, Mode: TransitionShadow,
	}); err != nil {
		t.Fatal(err)
	}
	if got := aggregateByReason(t, s, "kv-agg", "shadow_error"); got != 1 {
		t.Fatalf("aggregate shadow_error=%d want 1", got)
	}
	if n := len(sampleRows(t, s, "kv-agg")); n != 0 {
		t.Fatalf("AggregateOnly wrote %d samples want 0", n)
	}
	// Legal shadow transition: no aggregate, no sample.
	mkTask(t, s, "kv-legal", "queued")
	res, ran := shadowCheckTransition(ctx, s, "kv-legal", "queued", "claimed", "test")
	if !ran || !res.Allowed {
		t.Fatalf("legal shadow res=%+v ran=%v", res, ran)
	}
	if n := len(sampleRows(t, s, "kv-legal")); n != 0 {
		t.Fatalf("legal shadow wrote %d samples want 0", n)
	}
	if got := aggregateByReason(t, s, "kv-legal", "shadow_divergence"); got != 0 {
		t.Fatalf("legal shadow aggregate=%d want 0", got)
	}
}
