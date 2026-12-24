package bridgedb

import (
	"context"
	"testing"
	"time"
)

func intakeShadowAgg(t *testing.T, s *Store, taskID string) (rows int, total int, reason, actor string) {
	t.Helper()
	if err := s.db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(count),0) FROM transition_rejections WHERE task_id=?`, taskID).Scan(&rows, &total); err != nil {
		t.Fatal(err)
	}
	if rows > 0 {
		if err := s.db.QueryRow(`SELECT reason_code, actor_class FROM transition_rejections WHERE task_id=? LIMIT 1`, taskID).Scan(&reason, &actor); err != nil {
			t.Fatal(err)
		}
	}
	return rows, total, reason, actor
}

func intakeEventCount(t *testing.T, s *Store, taskID string) int {
	t.Helper()
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM task_events WHERE task_id=?`, taskID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// Missing known hard fields (owner/deadline/repo): task still created,
// exactly one aggregate row, no sampled event pollution.
func TestIntakeShadowMissingFieldsAggregatedTaskCreated(t *testing.T) {
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	out, err := s.CreateTask(ctx, TaskCreate{TaskID: "in-missing", Title: "x", Source: "bridge"})
	if err != nil {
		t.Fatalf("shadow must never block create: %v", err)
	}
	if out.TaskID != "in-missing" || out.State != TaskStateQueued {
		t.Fatalf("task not created as before: %+v", out)
	}
	rows, total, reason, actor := intakeShadowAgg(t, s, "in-missing")
	if rows != 1 || total != 1 {
		t.Fatalf("aggregate rows=%d total=%d want 1/1", rows, total)
	}
	if reason != "intake_shadow_missing_fields" || actor != "intake_shadow" {
		t.Fatalf("reason=%q actor=%q want intake_shadow_missing_fields/intake_shadow", reason, actor)
	}
	if n := intakeEventCount(t, s, "in-missing"); n != 1 {
		t.Fatalf("task_events=%d want 1 (created only, no sample pollution)", n)
	}
}

// Known hard fields complete: no aggregate. UNKNOWN fields (topology,
// rubric, guardrail, ...) are not carried by TaskCreate and must not be
// counted as missing nor defaulted.
func TestIntakeShadowCompleteKnownFieldsNoAggregate(t *testing.T) {
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	_, err := s.CreateTask(ctx, TaskCreate{
		TaskID: "in-complete", Title: "x", Source: "bridge",
		ClaimOwner: "main-session", Repo: "bridge",
		SLADeadlineAt: time.Now().Add(time.Hour).UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if rows, total, _, _ := intakeShadowAgg(t, s, "in-complete"); rows != 0 || total != 0 {
		t.Fatalf("complete known fields aggregated rows=%d total=%d want 0", rows, total)
	}
	if n := intakeEventCount(t, s, "in-complete"); n != 1 {
		t.Fatalf("task_events=%d want 1", n)
	}
}

// INTAKE_SHADOW=off: no judging, no aggregate, create unaffected.
func TestIntakeShadowOffNoAggregate(t *testing.T) {
	t.Setenv("INTAKE_SHADOW", "off")
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "in-off", Title: "x", Source: "bridge"}); err != nil {
		t.Fatal(err)
	}
	if rows, _, _, _ := intakeShadowAgg(t, s, "in-off"); rows != 0 {
		t.Fatalf("off aggregated rows=%d want 0", rows)
	}
	if n := intakeEventCount(t, s, "in-off"); n != 1 {
		t.Fatalf("task_events=%d want 1", n)
	}
}

// Expired deadline is a known-field violation too.
func TestIntakeShadowExpiredDeadlineAggregated(t *testing.T) {
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	_, err := s.CreateTask(ctx, TaskCreate{
		TaskID: "in-expired", Title: "x", Source: "bridge",
		ClaimOwner: "main-session", Repo: "bridge",
		SLADeadlineAt: time.Now().Add(-time.Hour).UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if rows, total, _, _ := intakeShadowAgg(t, s, "in-expired"); rows != 1 || total != 1 {
		t.Fatalf("expired deadline rows=%d total=%d want 1/1", rows, total)
	}
}
