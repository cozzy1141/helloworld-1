package branchmgmt

import "testing"

func ip(i int) *int { return &i }
func cand(branch string, ahead *int) Candidate {
	return Candidate{Branch: branch, Head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", AheadBy: ahead}
}

func TestClassifyTiers(t *testing.T) {
	cases := []struct {
		c    Candidate
		tier string
	}{
		{cand("main", ip(0)), "A"}, {cand("beta", ip(0)), "A"},
		{cand("fix/x-20261228", ip(0)), "B"},
		{func() Candidate { c := cand("fix/x-20261228", ip(3)); c.Equivalent = true; return c }(), "C"},
		{func() Candidate { c := cand("report/y-20261228", ip(2)); c.Archived = true; return c }(), "D"},
		{cand("fix/x-20261228", ip(2)), "E"},
		{func() Candidate { c := cand("fix/x-20261228", ip(2)); c.Abandoned, c.Bundled = true, true; return c }(), "F"},
		{func() Candidate { c := cand("fix/x-20261228", ip(2)); c.Orphan = true; return c }(), "G"},
		{cand("fix/x-20261228", nil), "H"},
	}
	for _, tc := range cases {
		if got := Classify(tc.c).Tier; got != tc.tier {
			t.Errorf("%s: tier %s want %s", tc.c.Branch, got, tc.tier)
		}
	}
}

func TestProposeExecuteGates(t *testing.T) {
	if _, err := Propose("bridge", "beta", []Candidate{cand("fix/x-20261228", ip(0))}, "lane", 0); err != ErrForbidden {
		t.Fatalf("lane propose: %v", err)
	}
	m, err := Propose("bridge", "beta", []Candidate{cand("fix/x-20261228", ip(0))}, "broker", 0)
	if err != nil {
		t.Fatal(err)
	}
	heads := map[string]string{"fix/x-20261228": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
	if _, err := Execute(m, m.ConfirmHash, heads, false, 1, nil); err != ErrBlocked {
		t.Fatalf("kill switch: %v", err)
	}
	if _, err := Execute(m, "bad", heads, true, 1, nil); err != ErrBlocked {
		t.Fatalf("confirm: %v", err)
	}
	if _, err := Execute(m, m.ConfirmHash, heads, true, 86401, nil); err != ErrBlocked {
		t.Fatalf("ttl: %v", err)
	}
	audit := &AuditLog{}
	res, err := Execute(m, m.ConfirmHash, heads, true, 1, audit)
	if err != nil || len(res.Deleted) != 1 || !audit.Verify() {
		t.Fatalf("execute: %+v %v", res, err)
	}
}

func TestNameSLAMetrics(t *testing.T) {
	if !ValidName("fix/foo-bar-20261228") || ValidName("random/x-20261228") || ValidName("fix/x") {
		t.Fatal("naming")
	}
	if SLA("pending", 7) != "P0" || SLA("in_flight", 25) != "zombie" {
		t.Fatal("sla")
	}
	if Metrics(nil)["state"] != "UNKNOWN" {
		t.Fatal("metrics unknown")
	}
}
