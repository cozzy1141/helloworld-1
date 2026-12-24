package bridgedb

import (
	"context"
	"strings"
	"testing"
)

// B1 unified-fields fail-first acceptance (taskbook-B1 任务六 ①-⑩).
// Written before the implementation; must be red on the pre-B1 tree.

func b1Store(t *testing.T) (*Store, context.Context) {
	t.Helper()
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	return s, context.Background()
}

func TestB1OldRowNullableAndReadable(t *testing.T) { // ①
	s, ctx := b1Store(t)
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "b1-old", Source: "test", State: TaskStateQueued}); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	var kind, dedup, intentAt, weight any
	err := s.db.QueryRowContext(ctx,
		`SELECT kind, dedup_key, intent_at, weight FROM tasks WHERE task_id='b1-old'`).
		Scan(&kind, &dedup, &intentAt, &weight)
	if err != nil {
		t.Fatalf("read B1 columns: %v", err)
	}
	if kind != nil || dedup != nil || intentAt != nil || weight != nil {
		t.Fatalf("old row must backfill NULL, got kind=%v dedup=%v intent=%v weight=%v", kind, dedup, intentAt, weight)
	}
	if _, err := s.GetTask(ctx, "b1-old"); err != nil { // old reader still works
		t.Fatalf("GetTask old path: %v", err)
	}
}

func TestB1EventIdempotentAndAppendOnly(t *testing.T) { // ②
	s, ctx := b1Store(t)
	in := B1EventInput{TaskID: "t1", Kind: "intent_registered", ToState: "queued",
		Actor: "test", IdempotencyKey: "k-1", EvidenceRefs: []string{"ref:a"}}
	seq1, err := s.AppendB1Event(ctx, in)
	if err != nil {
		t.Fatalf("append: %v", err)
	}
	seq2, err := s.AppendB1Event(ctx, in)
	if err != nil || seq2 != seq1 {
		t.Fatalf("replay must return same seq: %d vs %d err=%v", seq1, seq2, err)
	}
	var n int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM task_events WHERE idempotency_key='k-1'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("idempotent rows=%d err=%v", n, err)
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE task_events SET kind='x' WHERE event_id=?`, seq1); err == nil {
		t.Fatal("UPDATE on task_events must be rejected")
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM task_events WHERE event_id=?`, seq1); err == nil {
		t.Fatal("DELETE on task_events must be rejected")
	}
}

func TestB1UnknownKindRejectedWithDecision(t *testing.T) { // ③
	s, ctx := b1Store(t)
	if _, err := s.AppendB1Event(ctx, B1EventInput{TaskID: "t2", Kind: "bogus_kind", Actor: "test"}); err == nil {
		t.Fatal("unknown kind must be rejected")
	}
	var n int
	err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM task_events WHERE task_id='t2' AND kind='decision' AND reason_code LIKE 'unknown_kind%'`).Scan(&n)
	if err != nil || n != 1 {
		t.Fatalf("decision trace rows=%d err=%v", n, err)
	}
}

func TestB1DedupKeyActiveUniqueNullOK(t *testing.T) { // ④
	s, ctx := b1Store(t)
	for _, id := range []string{"d1", "d2"} {
		if _, err := s.CreateTask(ctx, TaskCreate{TaskID: id, Source: "test", State: TaskStateQueued}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE tasks SET dedup_key='same' WHERE task_id='d1'`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE tasks SET dedup_key='same' WHERE task_id='d2'`); err == nil {
		t.Fatal("active duplicate dedup_key must conflict")
	}
	// NULL dedup rows never conflict (d2 still NULL + a third NULL row).
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "d3", Source: "test", State: TaskStateQueued}); err != nil {
		t.Fatal(err)
	}
}

func TestB1WeightSplitAndIntentImmutable(t *testing.T) { // ⑤
	if err := ValidateWeightSplit(10, []float64{4, 6}); err != nil {
		t.Fatalf("conserving split rejected: %v", err)
	}
	if err := ValidateWeightSplit(10, []float64{6, 6}); err == nil {
		t.Fatal("children exceeding parent must be rejected")
	}
	s, ctx := b1Store(t)
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "w1", Source: "test", State: TaskStateQueued}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE tasks SET intent_at=1000 WHERE task_id='w1'`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE tasks SET intent_at=2000 WHERE task_id='w1'`); err == nil {
		t.Fatal("intent_at rewrite must be rejected")
	}
}

func TestB1ModelRegistryGuards(t *testing.T) { // ⑥
	s, ctx := b1Store(t)
	rows, err := s.SelectableModels(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		if r.Role == "banned" || r.State == "banned" {
			t.Fatalf("banned row selectable: %+v", r)
		}
		if strings.Contains(r.Model, "deepseek-v4.1-flash") && r.Provider == "gptload" {
			t.Fatalf("banned gptload deepseek selectable: %+v", r)
		}
	}
	if err := s.AutoEnableModel(ctx, "subq", "subq-savant-1.5"); err == nil {
		t.Fatal("pinned awaiting-order row must not auto-enable")
	}
	err = s.UpsertModelRegistry(ctx, ModelRegistryRow{
		Provider: "x", Model: "y", Role: "stable", State: "active",
		CredRef: "sk-plaintext-secret", UpdatedBy: "test"})
	if err == nil {
		t.Fatal("plaintext cred_ref must be rejected")
	}
	err = s.UpsertModelRegistry(ctx, ModelRegistryRow{
		Provider: "x", Model: "y", Role: "stable", State: "active",
		CredRef: "cred://ai/x", UpdatedBy: "test"})
	if err != nil {
		t.Fatalf("cred:// ref rejected: %v", err)
	}
}

func TestB1ClassifyModelError(t *testing.T) { // ⑦
	cases := []struct {
		status int
		body   string
		want   string
	}{
		{410, "ModelDeprecated", "deprecated"},
		{429, "insufficient credit balance", "credit"},
		{429, "rate limit exceeded", "rate_limit"},
		{403, "Attention Required! Cloudflare WAF", "waf"},
		{401, "unauthorized", "auth"},
		{502, "bad gateway", "transient"},
		{418, "teapot", "unknown"},
	}
	for _, c := range cases {
		if got := ClassifyModelError(c.status, c.body); got != c.want {
			t.Errorf("ClassifyModelError(%d,%q)=%q want %q", c.status, c.body, got, c.want)
		}
	}
}

func TestB1AttemptModelMismatchEvent(t *testing.T) { // ⑧
	s, ctx := b1Store(t)
	if _, err := s.db.ExecContext(ctx,
		`INSERT INTO attempts(attempt_id, task_id, attempt_no, role) VALUES('a1','t8',1,'maker')`); err != nil {
		t.Fatalf("insert attempt: %v", err)
	}
	if err := s.RecordAttemptModel(ctx, "a1", "cpa", "deepseek-v4.1-flash", "hy-4-flash"); err != nil {
		t.Fatal(err)
	}
	var n int
	err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM task_events WHERE task_id='t8' AND kind='model_mismatch'`).Scan(&n)
	if err != nil || n != 1 {
		t.Fatalf("model_mismatch rows=%d err=%v", n, err)
	}
	var tok any
	if err := s.db.QueryRowContext(ctx, `SELECT token_usage_json FROM attempts WHERE attempt_id='a1'`).Scan(&tok); err != nil {
		t.Fatal(err)
	}
	if tok != nil { // ⑩ token placeholder NULL, never 0
		t.Fatalf("token_usage_json must be NULL, got %v", tok)
	}
}

func TestB1ShadowIntakeRecordsNotBlocks(t *testing.T) { // ⑨
	s, ctx := b1Store(t)
	v, err := s.B1ShadowIntake(ctx, B1IntakeInput{TaskID: "i1"})
	if err != nil {
		t.Fatalf("shadow intake must not block: %v", err)
	}
	if len(v) == 0 {
		t.Fatal("missing owner/deadline/rubric must be recorded as violations")
	}
	v, err = s.B1ShadowIntake(ctx, B1IntakeInput{
		TaskID: "i2", Owner: "o", DeadlineAt: 1, RubricRef: "r",
		Topology: "debate", FactClass: "fact"})
	if err != nil || len(v) == 0 {
		t.Fatalf("fact debate without written_reason must record violation v=%v err=%v", v, err)
	}
	var n int
	if err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM task_events WHERE kind='intake_rejected'`).Scan(&n); err != nil || n != 2 {
		t.Fatalf("intake_rejected rows=%d err=%v", n, err)
	}
}

func TestB1ReplayMatchesProjectionAndCompleteness(t *testing.T) { // ⑩
	s, ctx := b1Store(t)
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "r1", Source: "test", State: TaskStateQueued}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AppendB1Event(ctx, B1EventInput{
		TaskID: "r1", Kind: "intent_registered", ToState: "queued", Actor: "test",
		IdempotencyKey: "r1-intent"}); err != nil {
		t.Fatal(err)
	}
	state, err := s.ReplayTaskState(ctx, "r1")
	if err != nil || state != "queued" {
		t.Fatalf("replay=%q err=%v", state, err)
	}
	comp, err := s.B1Completeness(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if comp.TotalTasks < 1 {
		t.Fatalf("completeness total=%d", comp.TotalTasks)
	}
	if _, ok := comp.FieldRates["dedup_key"]; !ok {
		t.Fatalf("completeness missing dedup_key: %+v", comp.FieldRates)
	}
}
