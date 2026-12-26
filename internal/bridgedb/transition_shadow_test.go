package bridgedb

import (
	"context"
	"testing"
	"time"
)

func shadowRejectionCount(t *testing.T, s *Store, taskID string) int {
	t.Helper()
	var cnt int
	if err := s.db.QueryRow(`SELECT COALESCE(SUM(count),0) FROM transition_rejections WHERE task_id=?`, taskID).Scan(&cnt); err != nil {
		t.Fatal(err)
	}
	return cnt
}

func shadowTaskState(t *testing.T, s *Store, taskID string) string {
	t.Helper()
	var st string
	if err := s.db.QueryRow(`SELECT COALESCE(state,'') FROM tasks WHERE task_id=?`, taskID).Scan(&st); err != nil {
		t.Fatal(err)
	}
	return st
}

// Legal legacy transition: main UPDATE applies, shadow judges allowed
// (queued->claimed, not claimed->claimed) and records no divergence.
func TestTransitionShadowLegalClaimAllowed(t *testing.T) {
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	mkTask(t, s, "sh-legal", "queued")
	claim, err := s.ClaimTask(ctx, "sh-legal", "owner-a", time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if got := shadowTaskState(t, s, "sh-legal"); got != TaskStateClaimed {
		t.Fatalf("state=%s want claimed (main UPDATE)", got)
	}
	if cnt := shadowRejectionCount(t, s, "sh-legal"); cnt != 0 {
		t.Fatalf("legal shadow recorded %d divergences, want 0", cnt)
	}
	// claimed->running via StartTask is also guard-legal: still 0.
	if _, err := s.StartTask(ctx, "sh-legal", "owner-a", claim.Token, claim.Epoch); err != nil {
		t.Fatal(err)
	}
	if got := shadowTaskState(t, s, "sh-legal"); got != TaskStateRunning {
		t.Fatalf("state=%s want running", got)
	}
	if cnt := shadowRejectionCount(t, s, "sh-legal"); cnt != 0 {
		t.Fatalf("legal start shadow recorded %d divergences, want 0", cnt)
	}
	// Direct helper on a legal pair: allowed, shadow, state untouched.
	mkTask(t, s, "sh-direct", "queued")
	res, ran := shadowCheckTransition(ctx, s, "sh-direct", "queued", "claimed", "test")
	if !ran || !res.Allowed || !res.Shadow {
		t.Fatalf("helper res=%+v ran=%v want allowed shadow", res, ran)
	}
	if got := shadowTaskState(t, s, "sh-direct"); got != TaskStateQueued {
		t.Fatalf("shadow mutated state=%s want queued", got)
	}
}

// Illegal per kernel guards (settled->merged without tree_hash evidence):
// divergence is aggregated, but the legacy main UPDATE still succeeds.
func TestTransitionShadowIllegalRecordedMainUnaffected(t *testing.T) {
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	mkTask(t, s, "sh-illegal", "settled")
	out, err := s.TransitionTask(ctx, "sh-illegal", TaskStateMerged, "", "", 0, "settled in test")
	if err != nil {
		t.Fatalf("main TransitionTask must not be blocked by shadow: %v", err)
	}
	if out.State != TaskStateMerged || shadowTaskState(t, s, "sh-illegal") != TaskStateMerged {
		t.Fatalf("main UPDATE not applied: out=%s db=%s", out.State, shadowTaskState(t, s, "sh-illegal"))
	}
	if cnt := shadowRejectionCount(t, s, "sh-illegal"); cnt != 1 {
		t.Fatalf("divergences=%d want 1 aggregated", cnt)
	}
	var from, to string
	if err := s.db.QueryRow(`SELECT from_state,to_state FROM transition_rejections WHERE task_id='sh-illegal'`).Scan(&from, &to); err != nil {
		t.Fatal(err)
	}
	if from != "settled" || to != "merged" {
		t.Fatalf("rejection %s->%s want settled->merged", from, to)
	}
	// K-V sample row, K-M classification: settled->merged is
	// known_legacy, so exactly one capped sample row under that
	// reason_code (payload shadow_red=false), none as true red.
	var samples int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM task_events WHERE task_id='sh-illegal' AND kind='transition_rejected_sample' AND reason_code='shadow_divergence_known_legacy' AND payload_json LIKE '%"shadow_red":false%'`).Scan(&samples); err != nil {
		t.Fatal(err)
	}
	if samples != 1 {
		t.Fatalf("shadow wrote %d known_legacy sampled task_events, want 1", samples)
	}
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM task_events WHERE task_id='sh-illegal' AND kind='transition_rejected_sample' AND reason_code='shadow_divergence'`).Scan(&samples); err != nil {
		t.Fatal(err)
	}
	if samples != 0 {
		t.Fatalf("known_legacy polluted true divergence samples: %d, want 0", samples)
	}
	// Direct helper illegal pair: recorded, state unchanged.
	mkTask(t, s, "sh-direct-illegal", "queued")
	res, ran := shadowCheckTransition(ctx, s, "sh-direct-illegal", "queued", "done", "test")
	if !ran || res.Allowed || !res.Shadow {
		t.Fatalf("helper res=%+v ran=%v want rejected shadow", res, ran)
	}
	if got := shadowTaskState(t, s, "sh-direct-illegal"); got != TaskStateQueued {
		t.Fatalf("shadow mutated state=%s want queued", got)
	}
	if cnt := shadowRejectionCount(t, s, "sh-direct-illegal"); cnt != 1 {
		t.Fatalf("divergences=%d want 1", cnt)
	}
}

// TRANSITION_SHADOW=off disables recording entirely; main flow unaffected.
func TestTransitionShadowOffRecordsNothing(t *testing.T) {
	t.Setenv("TRANSITION_SHADOW", "off")
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	mkTask(t, s, "sh-off", "settled")
	if _, err := s.TransitionTask(ctx, "sh-off", TaskStateMerged, "", "", 0, "off test"); err != nil {
		t.Fatal(err)
	}
	if got := shadowTaskState(t, s, "sh-off"); got != TaskStateMerged {
		t.Fatalf("state=%s want merged", got)
	}
	if cnt := shadowRejectionCount(t, s, "sh-off"); cnt != 0 {
		t.Fatalf("off recorded %d divergences, want 0", cnt)
	}
	if _, ran := shadowCheckTransition(ctx, s, "sh-off", "queued", "done", "test"); ran {
		t.Fatal("helper ran while TRANSITION_SHADOW=off")
	}
	if cnt := shadowRejectionCount(t, s, "sh-off"); cnt != 0 {
		t.Fatalf("off helper recorded %d divergences, want 0", cnt)
	}
}

// Even with TRANSITION_MODE=enforce in env, the shadow wiring must never
// mutate: helper forces shadow mode (enforce flip is a separate step).
func TestTransitionShadowForcedShadowUnderEnforceEnv(t *testing.T) {
	t.Setenv("TRANSITION_MODE", "enforce")
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	mkTask(t, s, "sh-enf", "queued")
	res, ran := shadowCheckTransition(ctx, s, "sh-enf", "queued", "claimed", "test")
	if !ran || !res.Allowed || !res.Shadow {
		t.Fatalf("res=%+v ran=%v want allowed shadow", res, ran)
	}
	if got := shadowTaskState(t, s, "sh-enf"); got != TaskStateQueued {
		t.Fatalf("shadow wiring mutated state=%s under enforce env", got)
	}
	var phase string
	if err := s.db.QueryRow(`SELECT COALESCE(phase,'') FROM tasks WHERE task_id='sh-enf'`).Scan(&phase); err != nil {
		t.Fatal(err)
	}
	if phase != "queued" {
		t.Fatalf("shadow wiring mutated phase=%s under enforce env", phase)
	}
}

// K-M divergence classification: known legacy evidence-missing
// rejections aggregate under shadow_divergence_known_legacy so the
// shadow>=20 / P0-divergence=0 gate is not consumed by classes legacy
// writers structurally cannot satisfy (no tree_hash, no done-gate
// fields at any legacy call site). True divergences stay
// shadow_divergence. Main flow and enforce semantics unchanged.
func shadowReasonCount(t *testing.T, s *Store, taskID, reason string) int {
	t.Helper()
	var cnt int
	if err := s.db.QueryRow(`SELECT COALESCE(SUM(count),0) FROM transition_rejections WHERE task_id=? AND reason_code=?`, taskID, reason).Scan(&cnt); err != nil {
		t.Fatal(err)
	}
	return cnt
}

func TestTransitionShadowKnownLegacyClassification(t *testing.T) {
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()

	// settled->merged via legacy main flow: succeeds, classified known.
	mkTask(t, s, "km-merged", "settled")
	if _, err := s.TransitionTask(ctx, "km-merged", TaskStateMerged, "", "", 0, "kM"); err != nil {
		t.Fatalf("main TransitionTask blocked: %v", err)
	}
	if got := shadowTaskState(t, s, "km-merged"); got != TaskStateMerged {
		t.Fatalf("state=%s want merged", got)
	}
	if n := shadowReasonCount(t, s, "km-merged", "shadow_divergence_known_legacy"); n != 1 {
		t.Fatalf("settled->merged known_legacy=%d want 1 (true=%d)", n,
			shadowReasonCount(t, s, "km-merged", "shadow_divergence"))
	}
	if n := shadowReasonCount(t, s, "km-merged", "shadow_divergence"); n != 0 {
		t.Fatalf("settled->merged true divergence=%d want 0", n)
	}
	// K-V: known_legacy divergence also leaves exactly one capped
	// attributable sample row (shadow_red=false), aggregate above
	// stays the counting truth.
	var samples int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM task_events WHERE task_id='km-merged' AND kind='transition_rejected_sample' AND reason_code='shadow_divergence_known_legacy' AND payload_json LIKE '%"shadow_red":false%'`).Scan(&samples); err != nil {
		t.Fatal(err)
	}
	if samples != 1 {
		t.Fatalf("sampled task_events=%d want 1 known_legacy sample", samples)
	}

	// canary->done via legacy main flow: table-legal, done-gate fields
	// missing -> known legacy; main flow still reaches done.
	mkTask(t, s, "km-done", "canary")
	if _, err := s.TransitionTask(ctx, "km-done", TaskStateDone, "", "", 0, "kM"); err != nil {
		t.Fatalf("main canary->done blocked: %v", err)
	}
	if got := shadowTaskState(t, s, "km-done"); got != TaskStateDone {
		t.Fatalf("state=%s want done", got)
	}
	if n := shadowReasonCount(t, s, "km-done", "shadow_divergence_known_legacy"); n != 1 {
		t.Fatalf("canary->done known_legacy=%d want 1 (true=%d)", n,
			shadowReasonCount(t, s, "km-done", "shadow_divergence"))
	}
	if n := shadowReasonCount(t, s, "km-done", "shadow_divergence"); n != 0 {
		t.Fatalf("canary->done true divergence=%d want 0", n)
	}

	// merging->merged (phase=merging): table-legal, tree_hash missing.
	mkTask(t, s, "km-merging", "merging")
	if res, ran := shadowCheckTransition(ctx, s, "km-merging", "merging", "merged", "test"); !ran || res.Allowed {
		t.Fatalf("merging->merged res=%+v ran=%v want rejected shadow", res, ran)
	}
	if n := shadowReasonCount(t, s, "km-merging", "shadow_divergence_known_legacy"); n != 1 {
		t.Fatalf("merging->merged known_legacy=%d want 1", n)
	}

	// Illegal transitions stay true divergence: queued->done and
	// running->merged are illegal in both machines.
	mkTask(t, s, "km-illegal-done", "queued")
	if res, _ := shadowCheckTransition(ctx, s, "km-illegal-done", "queued", "done", "test"); res.Allowed {
		t.Fatal("queued->done must stay rejected")
	}
	if n := shadowReasonCount(t, s, "km-illegal-done", "shadow_divergence"); n != 1 {
		t.Fatalf("queued->done true=%d want 1 (known=%d)", n,
			shadowReasonCount(t, s, "km-illegal-done", "shadow_divergence_known_legacy"))
	}
	// phase=running with legacy state settled: mkTask("running")
	// would trip the running-requires-claim constraint.
	if _, err := s.db.Exec(`INSERT INTO tasks(task_id,state,phase,epoch,created_at,updated_at) VALUES('km-illegal-merged','settled','running',1,1,1)`); err != nil {
		t.Fatal(err)
	}
	if res, _ := shadowCheckTransition(ctx, s, "km-illegal-merged", "running", "merged", "test"); res.Allowed {
		t.Fatal("running->merged must stay rejected")
	}
	if n := shadowReasonCount(t, s, "km-illegal-merged", "shadow_divergence"); n != 1 {
		t.Fatalf("running->merged true=%d want 1 (known=%d)", n,
			shadowReasonCount(t, s, "km-illegal-merged", "shadow_divergence_known_legacy"))
	}

	// Legal transition: no divergence rows of either class.
	mkTask(t, s, "km-legal", "queued")
	if res, _ := shadowCheckTransition(ctx, s, "km-legal", "queued", "claimed", "test"); !res.Allowed {
		t.Fatal("queued->claimed must stay allowed")
	}
	if n := shadowRejectionCount(t, s, "km-legal"); n != 0 {
		t.Fatalf("legal recorded %d divergences want 0", n)
	}

	// Enforce semantics unchanged: evidence-missing settled->merged and
	// canary->done still reject and mutate nothing.
	mkTask(t, s, "km-enf-merged", "settled")
	if _, err := s.Transition(ctx, TransitionRequest{TaskID: "km-enf-merged", ToState: "merged", Actor: "test", Mode: TransitionEnforce}); err == nil {
		t.Fatal("enforce settled->merged without evidence must still reject")
	}
	if got := shadowTaskState(t, s, "km-enf-merged"); got != TaskStateSettled {
		t.Fatalf("enforce rejection mutated state=%s", got)
	}
	mkTask(t, s, "km-enf-done", "canary")
	if _, err := s.Transition(ctx, TransitionRequest{TaskID: "km-enf-done", ToState: "done", Actor: "test", Mode: TransitionEnforce}); err == nil {
		t.Fatal("enforce canary->done without done-gate evidence must still reject")
	}
	if got := shadowTaskState(t, s, "km-enf-done"); got != TaskStateCanary {
		t.Fatalf("enforce rejection mutated state=%s", got)
	}
}
