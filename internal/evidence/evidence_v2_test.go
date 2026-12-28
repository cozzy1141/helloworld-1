package evidence

import (
	"context"
	"encoding/json"
	"testing"
)

// B1: content_id dedup, replay before truth, volatile/number identity.
func TestV2ContentIDDedup(t *testing.T) {
	ctx := context.Background()
	reg := testRegistry(t, false)
	st, b, err := reg.Submit(ctx, good())
	if err != nil || st != 201 {
		t.Fatalf("first submit %d %v %v", st, b, err)
	}
	sid := b["id"].(string)
	if b["content_id"] == nil || b["content_id"] == "" {
		t.Fatalf("content_id must be returned: %v", b)
	}
	// Different key, same evidence -> 200 same id, no second row.
	p := good()
	p["idempotency_key"] = "k-other"
	st, b, _ = reg.Submit(ctx, p)
	if st != 200 || b["id"] != sid {
		t.Fatalf("content dedup want 200 same id, got %d %v", st, b)
	}
	// Volatile-only difference -> still same content.
	p = good()
	p["idempotency_key"] = "k-vol"
	p["submitted_at"] = "2026-12-28T16:00:00Z"
	fields(p)["client_ts"] = json.Number("123")
	st, b, _ = reg.Submit(ctx, p)
	if st != 200 || b["id"] != sid {
		t.Fatalf("volatile diff must dedup, got %d %v", st, b)
	}
	// Alias key reused with different content -> 409.
	p = good()
	p["idempotency_key"] = "k-other"
	fields(p)["conflicts"] = "some"
	if st, _, _ := reg.Submit(ctx, p); st != 409 {
		t.Fatalf("alias key diff content want 409 got %d", st)
	}
	// Different content never merges.
	p = good()
	p["idempotency_key"] = "k-diff"
	p["subject_ref"] = "sess-2"
	fields(p)["session"] = "sess-2"
	st, b, _ = reg.Submit(ctx, p)
	if st != 201 || b["id"] == sid {
		t.Fatalf("different content must create, got %d %v", st, b)
	}
	var n int
	if err := reg.db.QueryRow(`SELECT COUNT(*) FROM submissions`).Scan(&n); err != nil || n != 2 {
		t.Fatalf("submissions rows want 2 got %d err %v", n, err)
	}
}

// B1: replay precedes truth check — resolver down / head moved still 200.
func TestV2ReplayBeforeTruth(t *testing.T) {
	ctx := context.Background()
	reg := testRegistry(t, false)
	if st, _, _ := reg.Submit(ctx, good()); st != 201 {
		t.Fatalf("seed %d", st)
	}
	reg.resolver = func(ref string) (string, error) { return "", ErrResolverDown }
	if st, _, _ := reg.Submit(ctx, good()); st != 200 {
		t.Fatalf("replay with resolver down want 200 got %d", st)
	}
	reg.resolver = func(ref string) (string, error) { return other, nil }
	if st, _, _ := reg.Submit(ctx, good()); st != 200 {
		t.Fatalf("replay after head moved want 200 got %d", st)
	}
}

// B1: numeric 1 == 1.0 identity; AppendEvidence dedup.
func TestV2NumberIdentityAndAppendDedup(t *testing.T) {
	if Canon(map[string]any{"a": json.Number("1")}) != Canon(map[string]any{"a": json.Number("1.0")}) {
		t.Fatal("1 and 1.0 must canon identically")
	}
	ctx := context.Background()
	reg := testRegistry(t, false)
	_, b, _ := reg.Submit(ctx, good())
	sid := b["id"].(string)
	ev := map[string]any{"kind": "tests", "observed_at": "2026-12-28T16:00:00Z",
		"source": "runner", "verdict_inputs": map[string]any{"exit": json.Number("0")}}
	st, e1, _ := reg.AppendEvidence(ctx, sid, ev)
	if st != 201 {
		t.Fatalf("append %d %v", st, e1)
	}
	ev["observed_at"] = "2026-12-28T17:00:00Z" // later observation, same fact
	st, e2, _ := reg.AppendEvidence(ctx, sid, ev)
	if st != 200 || e2["row_hash"] != e1["row_hash"] {
		t.Fatalf("append dedup want 200 same hash, got %d %v vs %v", st, e2, e1)
	}
}

// B4-3: gate kinds registered; B4-6 strip self-judgement helper.
func TestV2GateKindsAndStrip(t *testing.T) {
	for _, k := range []string{"trunk_gate_run", "trunk_gate_sla", "trunk_gate_schema"} {
		if _, ok := KindsV1[k]; !ok {
			t.Fatalf("gate kind %s not seeded", k)
		}
	}
	in := map[string]any{"state": "deliverable", "reason": "x", "gate": "trunk-gate-1",
		"candidates": []any{map[string]any{"id": "a", "verdict": "green", "apply_result": "green"}}}
	out := StripSelfJudgement(in).(map[string]any)
	if _, ok := out["state"]; ok {
		t.Fatal("state must be stripped")
	}
	cand := out["candidates"].([]any)[0].(map[string]any)
	if _, ok := cand["verdict"]; ok || cand["apply_result"] != "green" {
		t.Fatalf("nested verdict stripped, apply_result kept: %v", cand)
	}
	if _, ok := in["state"]; !ok {
		t.Fatal("strip must not mutate input")
	}
}
