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
	// Aggregate-only: shadow must not inject sampled events into the
	// task timeline (existing consumers count task_events exactly).
	var samples int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM task_events WHERE task_id='sh-illegal' AND kind='transition_rejected_sample'`).Scan(&samples); err != nil {
		t.Fatal(err)
	}
	if samples != 0 {
		t.Fatalf("shadow wrote %d sampled task_events, want 0", samples)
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
