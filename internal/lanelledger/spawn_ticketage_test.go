package lanelledger

import "testing"

// Successor ticket age judge: an unclaimed successor ticket older than
// the claim window is a zombie ticket and must escalate (FAIL), a young
// unclaimed ticket is pending (UNKNOWN), missing timestamps are UNKNOWN
// (never 0/PASS). Claimed tickets never count against age.
func TestTicketAgeJudge(t *testing.T) {
	const now = int64(1_700_000_000_000) // ms
	win := int64(30 * 60 * 1000)         // 30m claim window

	// No tickets: no denominator.
	if v := JudgeSuccessorTicketAge(nil, now, win); v.Verdict != "UNKNOWN" {
		t.Fatalf("empty: %+v", v)
	}
	// Young unclaimed: pending UNKNOWN, not FAIL.
	v := JudgeSuccessorTicketAge([]SuccessorTicket{{TicketID: "t1", EnqueuedAtMS: now - 60_000}}, now, win)
	if v.Verdict != "UNKNOWN" || v.Pending != 1 || v.Failed != 0 {
		t.Fatalf("young: %+v", v)
	}
	// Aged unclaimed: zombie, FAIL + escalate handle.
	v = JudgeSuccessorTicketAge([]SuccessorTicket{{TicketID: "t2", EnqueuedAtMS: now - win - 1}}, now, win)
	if v.Verdict != "FAIL" || v.Failed != 1 || len(v.EscalateIDs) != 1 || v.EscalateIDs[0] != "t2" {
		t.Fatalf("zombie: %+v", v)
	}
	// Exactly at window boundary counts as expired.
	v = JudgeSuccessorTicketAge([]SuccessorTicket{{TicketID: "t3", EnqueuedAtMS: now - win}}, now, win)
	if v.Verdict != "FAIL" {
		t.Fatalf("boundary: %+v", v)
	}
	// Claimed (granted/dispatched/external) old ticket: PASS, no zombie.
	v = JudgeSuccessorTicketAge([]SuccessorTicket{
		{TicketID: "t4", EnqueuedAtMS: now - 10*win, GrantedAtMS: now - win},
		{TicketID: "t5", EnqueuedAtMS: now - 10*win, ExternalID: "ext-1"},
	}, now, win)
	if v.Verdict != "PASS" || v.Failed != 0 {
		t.Fatalf("claimed: %+v", v)
	}
	// Missing enqueue timestamp / no clock: UNKNOWN, never PASS/0.
	v = JudgeSuccessorTicketAge([]SuccessorTicket{{TicketID: "t6"}}, now, win)
	if v.Verdict != "UNKNOWN" || v.Pending != 1 {
		t.Fatalf("missing ts: %+v", v)
	}
	v = JudgeSuccessorTicketAge([]SuccessorTicket{{TicketID: "t7", EnqueuedAtMS: now - 10*win}}, 0, win)
	if v.Verdict != "UNKNOWN" {
		t.Fatalf("no clock: %+v", v)
	}
	// Clock skew (enqueue in future): UNKNOWN pending, not zombie.
	v = JudgeSuccessorTicketAge([]SuccessorTicket{{TicketID: "t8", EnqueuedAtMS: now + win}}, now, win)
	if v.Verdict != "UNKNOWN" || v.Failed != 0 {
		t.Fatalf("skew: %+v", v)
	}
	// Mixed: zombie dominates pending/claimed; oldest age handle kept.
	v = JudgeSuccessorTicketAge([]SuccessorTicket{
		{TicketID: "ok", EnqueuedAtMS: now - 10*win, GrantedAtMS: now},
		{TicketID: "young", EnqueuedAtMS: now - 1000},
		{TicketID: "z1", EnqueuedAtMS: now - 2*win},
		{TicketID: "z2", EnqueuedAtMS: now - 3*win},
	}, now, win)
	if v.Verdict != "FAIL" || v.Failed != 2 || v.MaxAgeMS != 3*win || len(v.EscalateIDs) != 2 {
		t.Fatalf("mixed: %+v", v)
	}
	// Default window when <=0.
	v = JudgeSuccessorTicketAge([]SuccessorTicket{{TicketID: "t9", EnqueuedAtMS: now - DefaultTicketClaimWindowMS - 1}}, now, 0)
	if v.Verdict != "FAIL" {
		t.Fatalf("default window: %+v", v)
	}
	// Guard evidence merge only downgrades.
	g := ApplyTicketAgeEvidence(JudgeVerdict{Verdict: "PASS"}, JudgeVerdict{Verdict: "FAIL", Failed: 1})
	if g.Verdict != "FAIL" {
		t.Fatalf("downgrade: %+v", g)
	}
	g = ApplyTicketAgeEvidence(JudgeVerdict{Verdict: "FAIL"}, JudgeVerdict{Verdict: "PASS"})
	if g.Verdict != "FAIL" {
		t.Fatalf("no upgrade: %+v", g)
	}
}
