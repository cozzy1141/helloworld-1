package envelope

import "testing"

const h1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const h2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const h3 = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

func valid() Envelope {
	return Envelope{TaskID: "bridge-tdd-7", Owner: "session-a", Deadline: "2027-01-10T12:00:00+08:00",
		Round: 1, ThenHash: h1, TestPatchSHA: h2, ImplPatchSHA: h3,
		F2P: []string{"TestX"}, P2P: []string{"TestY"}, Verdict: "deliverable",
		Handles: []Handle{{Layer: "L2", Ref: "db:row1"}, {Layer: "L3", Ref: "log:win1"}}}
}

func TestEnvelopeTable(t *testing.T) {
	cases := []struct {
		name string
		mut  func(*Envelope)
		want State
	}{
		{"E1 valid", func(e *Envelope) {}, Deliverable},
		{"E2 no F2P", func(e *Envelope) { e.F2P = nil }, Unverified},
		{"E2 no P2P", func(e *Envelope) { e.P2P = nil }, Unverified},
		{"E2 no L3", func(e *Envelope) { e.Handles = e.Handles[:1] }, Unverified},
		{"E3 round4", func(e *Envelope) { e.Round = 4 }, Blocked},
		{"E3 round0", func(e *Envelope) { e.Round = 0 }, Blocked},
		{"E4 bad then", func(e *Envelope) { e.ThenHash = "xyz" }, Blocked},
		{"E5 no owner", func(e *Envelope) { e.Owner = "" }, Blocked},
		{"E5 bad deadline", func(e *Envelope) { e.Deadline = "tomorrow" }, Blocked},
		{"E6 blocked reason", func(e *Envelope) { e.Verdict = "blocked"; e.Reasons = []string{"no cred"} }, Blocked},
		{"E6 blocked noreason", func(e *Envelope) { e.Verdict = "blocked" }, Unverified},
		{"E7 bad verdict", func(e *Envelope) { e.Verdict = "done" }, Blocked},
		{"E10 warn", func(e *Envelope) { e.Warnings = []string{"w"} }, Unverified},
		{"E10 warn blocked", func(e *Envelope) { e.Warnings = []string{"w"}; e.Round = 9 }, Blocked},
	}
	for _, c := range cases {
		e := valid()
		c.mut(&e)
		if got, _ := e.Validate(); got != c.want {
			t.Errorf("%s: got %s want %s", c.name, got, c.want)
		}
	}
}

func TestParseRejectsReportAndUnknown(t *testing.T) {
	for _, s := range []string{
		`{"task_id":"x","report":"all good"}`,
		`{"task_id":"x","report_claim":"deliverable"}`,
		`{"task_id":"x","surprise":1}`,
	} {
		if _, err := ParseJSON([]byte(s)); err == nil {
			t.Errorf("E8 accepted %s", s)
		}
	}
}

func TestHashCanonical(t *testing.T) {
	a, b := valid(), valid()
	b.TS, b.RunID = "2026-12-28T00:00:00Z", "run-9"
	if a.Hash() != b.Hash() {
		t.Error("E9 volatile changed hash")
	}
	b.ThenHash = h2
	if a.Hash() == b.Hash() {
		t.Error("E9 then_hash not in hash")
	}
}
