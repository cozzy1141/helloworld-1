package c7

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// Port of funnel128 14/c7-state-guard/judge.py (31 cases): every
// negative must be rejected by the DB itself (CHECK/trigger), not by
// Go politeness.
func testGuard(t *testing.T) (*Guard, *sql.DB) {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	g := New(db)
	base := time.Date(2026, 12, 27, 3, 0, 0, 0, time.UTC)
	tick := int64(0)
	g.Now = func() time.Time {
		tick++
		return base.Add(time.Duration(tick) * time.Millisecond)
	}
	if err := g.Migrate(context.Background()); err != nil {
		t.Fatal(err)
	}
	return g, db
}

func mustOK(t *testing.T, name string, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s: want accept, got %v", name, err)
	}
}

func mustReject(t *testing.T, name string, err error) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: want reject, got accept", name)
	}
}

func TestJudgePort(t *testing.T) {
	ctx := context.Background()
	g, db := testGuard(t)
	s := SessionAdapter{g}
	f := FunnelAdapter{g}
	sha := strings.Repeat("a", 40)
	dig := "sha256:" + strings.Repeat("b", 64)

	_, err := s.Register(ctx, "s1", "demo delivery", "keeper", "session-1", "P0", "demo_flag")
	mustOK(t, "register", err)
	mustOK(t, "session start", s.Started(ctx, "s1", "session-1"))
	mustOK(t, "settled -> awaiting_merge",
		s.Settled(ctx, "s1", "session-1", sha, "12/12", "ok"))
	mustOK(t, "merged", f.Advance(ctx, "s1", "merged", "keeper", &Evidence{
		Kind: "merge", Source: "ls-remote", Actor: "keeper",
		ActorRole: "system", Verdict: "PASS", Level: "L1", SHA: sha}))
	mustOK(t, "built", f.Advance(ctx, "s1", "built", "builder", &Evidence{
		Kind: "build", Source: "build-api", Actor: "builder",
		ActorRole: "system", Verdict: "PASS", Level: "L1", Digest: dig}))
	mustOK(t, "deployed", f.Advance(ctx, "s1", "deployed", "deployer", &Evidence{
		Kind: "deploy", Source: "host-inspect", Actor: "deployer",
		ActorRole: "system", Verdict: "PASS", Level: "L2", Digest: dig,
		Payload: map[string]any{"pin_digest": dig}}))
	mustOK(t, "enabled", f.Advance(ctx, "s1", "enabled", "keeper", &Evidence{
		Kind: "enable", Source: "flag-readback", Actor: "keeper",
		ActorRole: "system", Verdict: "PASS", Level: "L2",
		Payload: map[string]any{"flag_name": "demo_flag", "flag_value": "on"}}))
	mustOK(t, "verifier PASS L2+L3 (P0) -> done", f.Advance(ctx, "s1",
		"true_row", "verifier-1", &Evidence{
			Kind: "verdict", Source: "true-row-verifier", Actor: "verifier-1",
			ActorRole: "verifier", Verdict: "PASS", Level: "L3",
			Payload: map[string]any{
				"levels":     []string{"L1", "L2", "L3"},
				"warn_count": 0, "delta": 3},
			Signature: PlaceholderSig, KeyID: "verifier-key-1"}))

	_, err = g.CreateItem(ctx, Item{ID: "g1", Kind: "generic",
		Profile: "generic", Layer: "task", Title: "write chapter",
		Owner: "author", Executor: "session-2"})
	mustOK(t, "create g1", err)
	mustOK(t, "g1 running", g.Transition(ctx, "g1", "running", "session-2",
		TransitionFields{}))
	mustOK(t, "generic done L1+L2", f.Advance(ctx, "g1", "true_row",
		"verifier-1", &Evidence{
			Kind: "verdict", Source: "review", Actor: "verifier-1",
			ActorRole: "verifier", Verdict: "PASS", Level: "L2",
			Payload: map[string]any{
				"levels": []string{"L1", "L2"}, "warn_count": 0},
			Signature: PlaceholderSig, KeyID: "verifier-key-1"}))

	// negatives: fake done in every costume
	_, err = g.CreateItem(ctx, Item{ID: "n1", Kind: "session_task",
		Profile: "delivery", Layer: "task", Title: "fake",
		Owner: "keeper", Executor: "session-3"})
	mustOK(t, "create n1", err)
	mustOK(t, "n1 running", g.Transition(ctx, "n1", "running", "session-3",
		TransitionFields{}))
	mustReject(t, "running->done skip",
		g.Transition(ctx, "n1", "done", "session-3", TransitionFields{}))
	_, err = db.Exec(`INSERT INTO c7_work_item(id,kind,profile,layer,title,
		state,created_at,updated_at) VALUES('x','generic','generic','task',
		'x','done','t','t')`)
	mustReject(t, "born done direct SQL", err)
	mustReject(t, "blocked placeholder owner",
		s.Blocked(ctx, "n1", "session-3", "待beta锁", "2026-12-27", "waiting"))
	mustReject(t, "blocked without deadline",
		g.Transition(ctx, "n1", "blocked", "session-3", TransitionFields{
			Owner: Ptr("keeper"), BlockerReason: Ptr("waiting on lock")}))
	mustOK(t, "blocked named (positive control)",
		s.Blocked(ctx, "n1", "session-3", "keeper", "2026-12-27",
			"waiting on deploy claim"))
	mustOK(t, "n1 running again",
		g.Transition(ctx, "n1", "running", "session-3", TransitionFields{}))
	mustOK(t, "n1 settled", s.Settled(ctx, "n1", "session-3", sha, "1/1", "ok"))
	mustReject(t, "merged without evidence",
		g.Transition(ctx, "n1", "merged", "keeper", TransitionFields{}))
	mustOK(t, "n1 merged", f.Advance(ctx, "n1", "merged", "keeper", &Evidence{
		Kind: "merge", Source: "ls-remote", Actor: "keeper",
		ActorRole: "system", Verdict: "PASS", Level: "L1", SHA: sha}))
	mustReject(t, "built without digest",
		g.Transition(ctx, "n1", "built", "builder", TransitionFields{}))
	mustReject(t, "built digest no evidence",
		g.Transition(ctx, "n1", "built", "builder",
			TransitionFields{Digest: Ptr(dig)}))
	mustOK(t, "n1 built", f.Advance(ctx, "n1", "built", "builder", &Evidence{
		Kind: "build", Source: "build-api", Actor: "builder",
		ActorRole: "system", Verdict: "PASS", Level: "L1", Digest: dig}))
	mustReject(t, "deployed pin mismatch", f.Advance(ctx, "n1", "deployed",
		"deployer", &Evidence{
			Kind: "deploy", Source: "host", Actor: "deployer",
			ActorRole: "system", Verdict: "PASS", Level: "L2", Digest: dig,
			Payload: map[string]any{
				"pin_digest": "sha256:" + strings.Repeat("c", 64)}}))
	_, err = db.Exec(`UPDATE c7_work_item SET digest=? WHERE id='n1'`,
		"sha256:"+strings.Repeat("d", 64))
	mustReject(t, "rewrite digest direct SQL", err)
	_, err = g.AddEvidence(ctx, Evidence{
		ItemID: "n1", Kind: "verdict", Source: "self", Actor: "session-3",
		ActorRole: "executor", Verdict: "PASS", Level: "L2",
		Payload:   map[string]any{"levels": []string{"L1", "L2"}, "warn_count": 0},
		Signature: PlaceholderSig, KeyID: "k"})
	mustReject(t, "executor self-verdict", err)
	_, err = g.AddEvidence(ctx, Evidence{
		ItemID: "n1", Kind: "verdict", Source: "v", Actor: "verifier-1",
		ActorRole: "verifier", Verdict: "PASS", Level: "L2",
		Payload: map[string]any{"levels": []string{"L1", "L2"}, "warn_count": 0}})
	mustReject(t, "unsigned verifier PASS", err)

	_, err = g.CreateItem(ctx, Item{ID: "n2", Kind: "generic",
		Profile: "generic", Layer: "task", Title: "warn case",
		Owner: "o", Executor: "session-4", Priority: "P0"})
	mustOK(t, "create n2", err)
	mustOK(t, "n2 running", g.Transition(ctx, "n2", "running", "session-4",
		TransitionFields{}))
	verdict := func(actor, level string, levels []string, warn int) *Evidence {
		return &Evidence{Kind: "verdict", Source: "v", Actor: actor,
			ActorRole: "verifier", Verdict: "PASS", Level: level,
			Payload:   map[string]any{"levels": levels, "warn_count": warn},
			Signature: PlaceholderSig, KeyID: "k"}
	}
	mustReject(t, "done with WARN", f.Advance(ctx, "n2", "true_row",
		"verifier-1", verdict("verifier-1", "L3",
			[]string{"L1", "L2", "L3"}, 1)))
	mustReject(t, "P0 done without L3", f.Advance(ctx, "n2", "true_row",
		"verifier-1", verdict("verifier-1", "L2", []string{"L1", "L2"}, 0)))
	mustReject(t, "verifier == executor", f.Advance(ctx, "n2", "true_row",
		"session-4", verdict("session-4", "L3",
			[]string{"L1", "L2", "L3"}, 0)))
	_, err = db.Exec(`UPDATE c7_evidence SET verdict='PASS' WHERE kind='test'`)
	mustReject(t, "update evidence direct SQL", err)
	_, err = db.Exec(`DELETE FROM c7_audit_log WHERE seq=1`)
	mustReject(t, "delete audit direct SQL", err)
	mustReject(t, "reopen without evidence",
		g.Transition(ctx, "g1", "ready", "keeper", TransitionFields{}))
	_, err = g.AddEvidence(ctx, Evidence{
		ItemID: "g1", Kind: "reopen", Source: "review", Actor: "keeper",
		ActorRole: "owner",
		Payload:   map[string]any{"reason": "regression found"}})
	mustOK(t, "reopen evidence", err)
	_, err = db.Exec(
		`UPDATE c7_work_item SET done_at='2000-01-01' WHERE id='g1'`)
	mustReject(t, "backdate done_at direct SQL", err)
	mustOK(t, "reopen with evidence",
		g.Transition(ctx, "g1", "ready", "keeper", TransitionFields{}))

	mustOK(t, "import legacy", g.ImportLegacy(ctx, []LegacyRow{
		{ID: "build-api-deploy", State: "done"},
		{ID: "kaggle-window", State: "done"},
		{ID: "build-lease-script", State: "done"},
		{ID: "build-queue-rotation", State: "done"},
		{ID: "blocked-example", State: "blocked", Owner: "待beta锁"},
		{ID: "succeeded-example", State: "succeeded"},
		{ID: "clean-example", State: "done", HeadSHA: sha, Digest: dig,
			VerdictEvidenceID: "ev-1"},
	}))
	plan, err := g.CleanupPlan(ctx)
	mustOK(t, "cleanup plan", err)
	if len(plan) != 7 {
		t.Fatalf("plan len=%d want 7", len(plan))
	}
	for i := 0; i < 4; i++ {
		if plan[i].Violation != "fake_done_no_verdict" {
			t.Fatalf("plan[%d]=%s want fake_done_no_verdict first",
				i, plan[i].Violation)
		}
	}
	m, err := g.Metrics(ctx)
	mustOK(t, "metrics", err)
	if m.FakeDone != 0 || m.BlockedUnnamed != 0 ||
		len(m.ChainProblems) != 0 || m.AuditUnhashed != 0 {
		t.Fatalf("metrics=%+v chain=%v", m, m.ChainProblems)
	}
	if m.Done != 1 || m.Reopens != 1 {
		t.Fatalf("done=%d reopens=%d want 1/1", m.Done, m.Reopens)
	}
	probe, err := f.Probe(ctx, false)
	mustOK(t, "probe stale", err)
	if probe.Verdict != "UNKNOWN" || probe.Counts != nil {
		t.Fatalf("probe=%+v want UNKNOWN nil counts", probe)
	}
}

func TestCanonicalJSONMatchesPython(t *testing.T) {
	got := canonicalJSON(map[string]any{
		"levels": []string{"L1", "L2"}, "warn_count": 0,
		"reason": "待beta锁"})
	want := `{"levels": ["L1", "L2"], "reason": "\u5f85beta\u9501", "warn_count": 0}`
	if got != want {
		t.Fatalf("canonicalJSON=%s want %s", got, want)
	}
}

func TestAdvanceRequiresEvidence(t *testing.T) {
	g, _ := testGuard(t)
	f := FunnelAdapter{g}
	if err := f.Advance(context.Background(), "x", "merged", "a", nil); err == nil {
		t.Fatal("advance without evidence must refuse")
	}
}
