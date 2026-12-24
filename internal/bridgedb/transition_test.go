package bridgedb

import (
	"context"
	"testing"
)

func mkTask(t *testing.T, s *Store, id, state string) {
	t.Helper()
	_, err := s.db.Exec(`INSERT INTO tasks(task_id,state,phase,epoch,created_at,updated_at) VALUES(?,?,?,1,1,1)`, id, projectState(state), state)
	if err != nil {
		t.Fatal(err)
	}
}

func TestTransitionGuardsFailFirst(t *testing.T) {
	s := openTest(t, t.TempDir(), "dash", SourceBridge)
	ctx := context.Background()
	enf := func(id, to string, f map[string]string) error {
		_, err := s.Transition(ctx, TransitionRequest{TaskID: id, ToState: to, Actor: "test", Mode: TransitionEnforce, Fields: f})
		return err
	}
	mkTask(t, s, "t1", "evaluating")
	if err := enf("t1", "merging", map[string]string{"verdict": "WARN", "layers": "L1,L2"}); err == nil {
		t.Fatal("WARN must reject")
	}
	mkTask(t, s, "t2", "candidate")
	if err := enf("t2", "queued", map[string]string{"stopping_kind": "soft"}); err == nil {
		t.Fatal("soft without rubric_hash must reject")
	}
	if err := enf("t2", "queued", map[string]string{"topology": "debate", "fact_class": "fact"}); err == nil {
		t.Fatal("debate+fact must reject")
	}
	mkTask(t, s, "t3", "queued")
	if err := enf("t3", "done", map[string]string{"verdict": "PASS", "layers": "L1,L2", "head": "a", "baseline": "b"}); err == nil {
		t.Fatal("queued->done illegal")
	}
	// 100 illegal: aggregate counter, sampled events only
	for i := 0; i < 99; i++ {
		_ = enf("t3", "done", nil)
	}
	var cnt, ev int
	s.db.QueryRow(`SELECT COALESCE(SUM(count),0) FROM transition_rejections WHERE task_id='t3'`).Scan(&cnt)
	s.db.QueryRow(`SELECT COUNT(*) FROM task_events WHERE task_id='t3' AND kind='transition_rejected_sample'`).Scan(&ev)
	if cnt != 100 || ev > 1 {
		t.Fatalf("aggregate cnt=%d sampled_events=%d want 100/<=1", cnt, ev)
	}
	if err := enf("t3", "blocked", nil); err == nil {
		t.Fatal("blocked without reason/unblock must reject")
	}
	if err := enf("t3", "waiting_human", nil); err == nil {
		t.Fatal("waiting_human without decision_ref must reject")
	}
	if err := enf("t3", "parked", nil); err == nil {
		t.Fatal("parked without checkpoint must reject")
	}
	mkTask(t, s, "t4", "merging")
	if err := enf("t4", "merged", map[string]string{"tree_hash": "x", "gate_tree_hash": "y"}); err == nil {
		t.Fatal("tree_hash mismatch must reject")
	}
	mkTask(t, s, "t5", "built")
	if err := enf("t5", "deployed", map[string]string{"digest": "x", "built_digest": "y"}); err == nil {
		t.Fatal("digest mismatch must reject")
	}
	if err := s.TransitionBatchCancel(ctx, []string{"t3", "t4"}, "test"); err == nil {
		t.Fatal("batch cancel must reject")
	}
	// idempotent replay: one seq, one transition
	mkTask(t, s, "t6", "canary")
	req := TransitionRequest{TaskID: "t6", ToState: "done", Actor: "test", Mode: TransitionEnforce,
		IdempotencyKey: "k-t6-done", Fields: map[string]string{"verdict": "PASS", "layers": "L1,L2,L3", "head": "a", "baseline": "b"}}
	r1, err := s.Transition(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	r2, err := s.Transition(ctx, req)
	if err != nil || r1.Seq != r2.Seq {
		t.Fatalf("idempotent replay seq %d vs %d err %v", r1.Seq, r2.Seq, err)
	}
	var st string
	s.db.QueryRow(`SELECT phase FROM tasks WHERE task_id='t6'`).Scan(&st)
	if st != "done" {
		t.Fatalf("state=%s want done", st)
	}
	// shadow: illegal judged, not applied, no error
	mkTask(t, s, "t7", "queued")
	r, err := s.Transition(ctx, TransitionRequest{TaskID: "t7", ToState: "done", Actor: "test", Mode: TransitionShadow})
	if err != nil || r.Allowed || !r.Shadow {
		t.Fatalf("shadow r=%+v err=%v", r, err)
	}
	s.db.QueryRow(`SELECT phase FROM tasks WHERE task_id='t7'`).Scan(&st)
	if st != "queued" {
		t.Fatalf("shadow mutated state=%s", st)
	}
	// done gate L0: P0 needs L2+L3, head==baseline reject
	if err := CheckDoneGate(map[string]string{"verdict": "PASS", "layers": "L1,L2", "class": "P0", "head": "a", "baseline": "b"}); err == nil {
		t.Fatal("P0 without L3 must reject")
	}
	if err := CheckDoneGate(map[string]string{"verdict": "PASS", "layers": "L1,L2", "head": "a", "baseline": "a"}); err == nil {
		t.Fatal("head==baseline must reject")
	}
}
