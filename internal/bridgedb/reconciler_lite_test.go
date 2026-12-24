package bridgedb

import "testing"

// K-C reconciler-lite fail-first: injection must be caught, never auto-fixed.
func TestReconcilerLiteCatchesInjectedMismatch(t *testing.T) {
	s, ctx := b1Store(t)
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "kc-ok", Source: "test", State: TaskStateQueued}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "kc-bad", Source: "test", State: TaskStateQueued}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE tasks SET state='running', claim_token_hash='h-ok', claim_owner='test' WHERE task_id='kc-ok'`); err != nil { t.Fatal(err) }
	if _, err := s.db.ExecContext(ctx, `UPDATE tasks SET state='done' WHERE task_id='kc-bad'`); err != nil { t.Fatal(err) }
	// kc-ok consistent; kc-bad projection says done, events say running (injected).
	for _, e := range []B1EventInput{
		{TaskID: "kc-ok", Kind: "started", ToState: "running", Actor: "test"},
		{TaskID: "kc-bad", Kind: "started", ToState: "running", Actor: "test"},
	} {
		if _, err := s.AppendB1Event(ctx, e); err != nil {
			t.Fatal(err)
		}
	}
	rep, err := s.ReconcileLite(ctx, ReconcileLiteConfig{NowMs: 1_000_000_000_000})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, a := range rep.Anomalies {
		if a.TaskID == "kc-bad" && a.Kind == "replay_mismatch" {
			found = true
		}
		if a.TaskID == "kc-ok" && a.Kind == "replay_mismatch" {
			t.Fatal("consistent task flagged")
		}
	}
	if !found {
		t.Fatalf("injected mismatch not caught: %+v", rep.Anomalies)
	}
	// Not auto-fixed: projection untouched.
	got, err := s.GetTask(ctx, "kc-bad")
	if err != nil || got.State != TaskStateDone {
		t.Fatalf("projection must not be auto-fixed: %+v %v", got, err)
	}
	if rep.Funnel.StateCounts["running"] != 1 || rep.Funnel.StateCounts["done"] != 1 {
		t.Fatalf("funnel counts wrong: %+v", rep.Funnel.StateCounts)
	}
	// QAT: kc-bad is fake DONE (no merged/canary events) -> done=0; rates
	// suppressed because completeness <95%.
	if rep.QAT.Done != 0 {
		t.Fatalf("fake DONE counted in QAT: %+v", rep.QAT)
	}
	if rep.QAT.FPY != nil || rep.QAT.EscapeRate != nil {
		t.Fatalf("rates must be nil under completeness gate: %+v", rep.QAT)
	}
}

func TestReconcilerLiteStallDualAndQAT(t *testing.T) {
	s, ctx := b1Store(t)
	now := int64(1_000_000_000_000)
	mk := func(id, state string) {
		if _, err := s.CreateTask(ctx, TaskCreate{TaskID: id, Source: "test", State: state}); err != nil {
			t.Fatal(err)
		}
	}
	mk("kc-stall", TaskStateQueued)
	mk("kc-longtool", TaskStateQueued)
	mk("kc-done", TaskStateQueued)
	if _, err := s.db.ExecContext(ctx, `UPDATE tasks SET state='running', claim_owner='test', claim_token_hash='h-'||task_id WHERE task_id IN ('kc-stall','kc-longtool')`); err != nil { t.Fatal(err) }
	if _, err := s.db.ExecContext(ctx, `UPDATE tasks SET state='done' WHERE task_id='kc-done'`); err != nil { t.Fatal(err) }
	old := now - 3*3600*1000
	if _, err := s.db.ExecContext(ctx, `UPDATE tasks SET state_since=?, last_handle_at=?, intent_at=?, weight=1, kind='task' WHERE task_id IN ('kc-stall','kc-longtool','kc-done')`, old, old, old); err != nil {
		t.Fatal(err)
	}
	for _, e := range []B1EventInput{
		{TaskID: "kc-done", Kind: "merged", ToState: "merged", Actor: "t"},
		{TaskID: "kc-done", Kind: "eval_verdict", Actor: "t", PayloadJSON: `{"verdict":"pass"}`},
		{TaskID: "kc-done", Kind: "canary_health", ToState: "done", Actor: "t"},
	} {
		if _, err := s.AppendB1Event(ctx, e); err != nil {
			t.Fatal(err)
		}
	}
	rep, err := s.ReconcileLite(ctx, ReconcileLiteConfig{
		NowMs: now, NoHandleAfterMs: 3600 * 1000, InStateTooLongMs: 2 * 3600 * 1000,
		ActiveHandles: map[string]bool{"kc-longtool": true}, // dual-snapshot growth exempts
	})
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]bool{}
	for _, a := range rep.Anomalies {
		kinds[a.TaskID+"/"+a.Kind] = true
	}
	if !kinds["kc-stall/stall_no_handle"] || !kinds["kc-stall/stall_in_state_too_long"] {
		t.Fatalf("stall dual criteria missing: %+v", rep.Anomalies)
	}
	if kinds["kc-longtool/stall_no_handle"] {
		t.Fatal("long-tool dual-snapshot exemption failed")
	}
	if rep.QAT.Done != 1 || rep.QAT.FPY == nil || *rep.QAT.FPY != 1 || rep.QAT.EscapeRate == nil || *rep.QAT.EscapeRate != 0 {
		t.Fatalf("QAT wrong: %+v", rep.QAT)
	}
}
