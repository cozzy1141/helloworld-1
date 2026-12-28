package evidence

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

// Judge scenarios translated 1:1 from funnel128 02/pkg/judge.py (P1-P11,
// N1-N14). Synthetic SHAs only.
var (
	head  = strings.Repeat("a", 40)
	other = strings.Repeat("b", 40)
)

func testRegistry(t *testing.T, shadow bool) *Registry {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	resolver := func(ref string) (string, error) {
		if ref == "down" {
			return "", ErrResolverDown
		}
		return head, nil
	}
	r := New(db, resolver, shadow)
	if err := r.Migrate(context.Background()); err != nil {
		t.Fatal(err)
	}
	return r
}

func good() map[string]any {
	return map[string]any{
		"idempotency_key": "k1", "kind": "session_submission",
		"subject_ref": "sess-1", "stage": "settlement",
		"fields": map[string]any{
			"session": "sess-1", "head_sha": head,
			"tests":     map[string]any{"verdict": "PASS", "handle": "t1", "head_sha": head},
			"smoke":     map[string]any{"verdict": "PASS", "handle": "sm1", "head_sha": head},
			"conflicts": "none", "depends": "unknown",
		},
	}
}

func fields(p map[string]any) map[string]any { return p["fields"].(map[string]any) }

func gapsOf(body map[string]any) []string {
	g, _ := body["gaps"].([]string)
	return g
}

func hasGap(body map[string]any, sub string) bool {
	for _, g := range gapsOf(body) {
		if strings.Contains(g, sub) {
			return true
		}
	}
	return false
}

func TestJudgeScenarios(t *testing.T) {
	ctx := context.Background()
	reg := testRegistry(t, false)
	submit := func(p map[string]any) (int, map[string]any) {
		st, body, err := reg.Submit(ctx, p)
		if err != nil {
			t.Fatal(err)
		}
		return st, body
	}
	// P1/P2 complete + head_readback
	st, b := submit(good())
	if st != 201 {
		t.Fatalf("P1 want 201 got %d %v", st, b)
	}
	sid := b["id"].(string)
	_, g, err := reg.Get(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, e := range g["evidence"].([]map[string]any) {
		if e["kind"] == "head_readback" && e["source"] == "ls-remote" {
			found = true
		}
	}
	if !found {
		t.Fatal("P2 head_readback evidence missing")
	}
	// P3/N1 idempotency
	if st, _ := submit(good()); st != 200 {
		t.Fatalf("P3 replay want 200 got %d", st)
	}
	bad := good()
	fields(bad)["conflicts"] = "some"
	if st, _ := submit(bad); st != 409 {
		t.Fatalf("N1 want 409 got %d", st)
	}
	// N2 missing head_sha
	p := good()
	p["idempotency_key"] = "k2"
	delete(fields(p), "head_sha")
	if st, b := submit(p); st != 422 || !hasGap(b, "missing:head_sha") {
		t.Fatalf("N2 want 422 missing:head_sha got %d %v", st, b)
	}
	// N3 depends []
	p = good()
	p["idempotency_key"] = "k3"
	fields(p)["depends"] = []any{}
	if st, b := submit(p); st != 422 || !hasGap(b, "depends") {
		t.Fatalf("N3 want 422 depends got %d %v", st, b)
	}
	// N4 forged head
	p = good()
	p["idempotency_key"] = "k4"
	fields(p)["head_sha"] = other
	fields(p)["tests"].(map[string]any)["head_sha"] = other
	fields(p)["smoke"].(map[string]any)["head_sha"] = other
	if st, b := submit(p); st != 422 || b["stage_failed"] != "V4" {
		t.Fatalf("N4 want 422 V4 got %d %v", st, b)
	}
	// N5 tgz/short sha
	p = good()
	p["idempotency_key"] = "k5"
	fields(p)["head_sha"] = "deadbeefcafe"
	if st, b := submit(p); st != 422 || b["stage_failed"] != "V3" {
		t.Fatalf("N5 want 422 V3 got %d %v", st, b)
	}
	// N6 resolver down = 503
	p = good()
	p["idempotency_key"] = "k6"
	p["subject_ref"] = "down"
	fields(p)["branch_ref"] = "down"
	if st, _ := submit(p); st != 503 {
		t.Fatalf("N6 want 503 got %d", st)
	}
	// N7 client base_ref
	p = good()
	p["idempotency_key"] = "k7"
	fields(p)["base_ref"] = head
	if st, _ := submit(p); st != 422 {
		t.Fatalf("N7 want 422 got %d", st)
	}
	// N8 PASS without handle
	p = good()
	p["idempotency_key"] = "k8"
	fields(p)["tests"] = map[string]any{"verdict": "PASS"}
	if st, _ := submit(p); st != 422 {
		t.Fatalf("N8 want 422 got %d", st)
	}
	// N9/P4 flag consumer
	if st, _ := submit(map[string]any{"idempotency_key": "f1", "kind": "flag_registration",
		"subject_ref": "flag:x", "stage": "enable",
		"fields": map[string]any{"name": "x", "default_value": "off", "consumer": "",
			"exit_condition": "e"}}); st != 422 {
		t.Fatalf("N9 want 422 got %d", st)
	}
	if st, _ := submit(map[string]any{"idempotency_key": "f2", "kind": "flag_registration",
		"subject_ref": "flag:y", "stage": "enable",
		"fields": map[string]any{"name": "y", "default_value": "off", "consumer": "relay",
			"exit_condition": "e"}}); st != 201 {
		t.Fatalf("P4 want 201 got %d", st)
	}
	// P5/N10 funnel_row same gate
	if st, b := submit(map[string]any{"idempotency_key": "r1", "kind": "funnel_row",
		"subject_ref": "row-1", "stage": "push",
		"fields": map[string]any{"row_id": "row-1", "stage": "push", "owner": "main",
			"deadline": "2026-12-27", "evidence_refs": []any{sid}}}); st != 201 {
		t.Fatalf("P5 want 201 got %d %v", st, b)
	}
	if st, _ := submit(map[string]any{"idempotency_key": "r2", "kind": "funnel_row",
		"subject_ref": "row-2", "stage": "push",
		"fields": map[string]any{"row_id": "row-2", "stage": "push", "owner": "",
			"deadline": "", "evidence_refs": []any{}}}); st != 422 {
		t.Fatalf("N10 want 422 got %d", st)
	}
	// N11 unknown kind
	p = good()
	p["idempotency_key"] = "k9"
	p["kind"] = "whatever"
	if st, _ := submit(p); st != 422 {
		t.Fatalf("N11 want 422 got %d", st)
	}
	// N12/P6 evidence
	if st, _, _ := reg.AppendEvidence(ctx, sid, map[string]any{"kind": "tests",
		"observed_at": "t", "source": "session:sess-1", "verdict": "PASS"}); st != 422 {
		t.Fatalf("N12 want 422 got %d", st)
	}
	if st, _, _ := reg.AppendEvidence(ctx, sid, map[string]any{"kind": "tests",
		"sha_or_digest": head, "observed_at": "t", "source": "session:sess-1",
		"verdict_inputs": map[string]any{"exit": json.Number("0")}}); st != 201 {
		t.Fatalf("P6 want 201 got %d", st)
	}
	// N13 append-only trigger
	if _, err := reg.db.Exec(`UPDATE evidence_rows SET source='x'`); err == nil {
		t.Fatal("N13 evidence UPDATE must be blocked by trigger")
	}
	// P7/P8/P9 legacy migration (fixtures/old_rows.json inline)
	rows := []map[string]any{
		{"row_id": "legacy-complete-1", "claimed_state": "done", "fields": map[string]any{
			"session": "s-1", "head_sha": head, "conflicts": "none", "depends": "unknown",
			"tests": map[string]any{"handle": "t1", "verdict": "PASS"},
			"smoke": map[string]any{"handle": "sm1", "verdict": "PASS"}}},
		{"row_id": "legacy-no-head", "claimed_state": "done", "fields": map[string]any{
			"session": "s-2", "conflicts": "none", "depends": []any{},
			"tests": "pass", "smoke": "pass"}},
		{"row_id": "legacy-tgz-sha", "claimed_state": "done", "fields": map[string]any{
			"session": "s-3", "head_sha": "deadbeefcafe", "conflicts": "none",
			"depends": []any{"x"}, "tests": "pass", "smoke": "pass"}},
		{"row_id": "legacy-no-session", "claimed_state": "running", "fields": map[string]any{
			"head_sha": other, "conflicts": "none", "depends": "unknown",
			"tests": "pass", "smoke": "pass"}},
		{"claimed_state": "done", "fields": map[string]any{}},
	}
	out, err := reg.MigrateLegacy(ctx, "batch-fixture", rows, "fixture")
	if err != nil {
		t.Fatal(err)
	}
	if out["reconciles"] != true || out["complete"] != 1 || out["gapped"] != 3 || out["rejected"] != 1 {
		t.Fatalf("P7 want 5=1+3+1 got %v", out)
	}
	out2, err := reg.MigrateLegacy(ctx, "batch-fixture", rows, "fixture")
	if err != nil || out2["already_ran"] != true {
		t.Fatalf("P8 rerun no-op got %v %v", out2, err)
	}
	gaps, err := reg.Gaps(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	found = false
	for _, x := range gaps {
		if x["evidence_state"] == "legacy_unverified" {
			found = true
		}
	}
	if !found {
		t.Fatal("P9 legacy_unverified not visible in gaps")
	}
	// P11 metrics denominator
	m, err := reg.Metrics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	rate := m["evidence_complete_rate"].(map[string]any)
	if rate["denominator"].(int) <= 0 || rate["source"] == nil {
		t.Fatalf("P11 metrics denominator/source missing: %v", rate)
	}
	// N14 empty denominator UNKNOWN
	empty, err := testRegistry(t, false).Metrics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if empty["evidence_complete_rate"].(map[string]any)["value"] != "UNKNOWN" {
		t.Fatal("N14 empty denominator must be UNKNOWN not 0")
	}
}

func TestShadowWouldReject(t *testing.T) {
	ctx := context.Background()
	sh := testRegistry(t, true)
	p := good()
	p["idempotency_key"] = "s1"
	delete(fields(p), "smoke")
	st, _, err := sh.Submit(ctx, p)
	if err != nil || st != 202 {
		t.Fatalf("P10 shadow want 202 got %d %v", st, err)
	}
	m, err := sh.Metrics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if m["shadow_would_reject"].(map[string]any)["value"] != 1 {
		t.Fatalf("P10 shadow_would_reject want 1 got %v", m["shadow_would_reject"])
	}
}

// Canon equals Python json.dumps(sort_keys, separators) except v2 B1
// numeric identity: 1.0 renders as 1 (same evidence as 1).
func TestCanonMatchesPython(t *testing.T) {
	cases := []struct {
		in   any
		want string
	}{
		{map[string]any{"b": json.Number("1"), "a": "x"}, `{"a":"x","b":1}`},
		{map[string]any{"n": nil, "t": true, "f": false}, `{"f":false,"n":null,"t":true}`},
		{[]any{json.Number("1.0"), "é", "a\nb"}, `[1,"é","a\nb"]`},
		{map[string]any{"depends": []any{}}, `{"depends":[]}`},
	}
	// é must be escaped as é by ensure_ascii; build want accordingly.
	cases[2].want = "[1,\"\\u00e9\",\"a\\nb\"]"
	for _, c := range cases {
		if got := Canon(c.in); got != c.want {
			t.Errorf("Canon(%v) = %s want %s", c.in, got, c.want)
		}
	}
}
