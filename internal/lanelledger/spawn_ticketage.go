package lanelledger

import "fmt"

// Successor ticket age / zombie-ticket judge (§1.1 spawn successor
// chain): a successor ticket that sits unclaimed past the claim window
// is a zombie ticket — the successor was enqueued but never claimed,
// so the task silently stalls. Such tickets escalate (FAIL with the
// ticket IDs as handles). A young unclaimed ticket is pending
// (UNKNOWN, never FAIL). Missing enqueue timestamps, a missing
// observation clock, or clock skew are UNKNOWN, never 0/PASS. Claimed
// tickets (granted, dispatched, or already carrying an external id)
// never count against age. Merging into the guard verdict only
// downgrades, never upgrades.

const DefaultTicketClaimWindowMS = 30 * 60 * 1000 // 30m

type SuccessorTicket struct {
	TicketID       string
	EnqueuedAtMS   int64
	GrantedAtMS    int64
	DispatchedAtMS int64
	ExternalID     string
}

func (t SuccessorTicket) claimed() bool {
	return t.GrantedAtMS > 0 || t.DispatchedAtMS > 0 || t.ExternalID != ""
}

type TicketAgeVerdict struct {
	JudgeVerdict
	EscalateIDs []string `json:"escalate_ids,omitempty"`
	MaxAgeMS    int64    `json:"max_age_ms,omitempty"`
}

func JudgeSuccessorTicketAge(tickets []SuccessorTicket, nowMS, windowMS int64) TicketAgeVerdict {
	if windowMS <= 0 {
		windowMS = DefaultTicketClaimWindowMS
	}
	if len(tickets) == 0 {
		return TicketAgeVerdict{JudgeVerdict: JudgeVerdict{
			Verdict: "UNKNOWN", Reason: "no successor tickets (no denominator)"}}
	}
	if nowMS <= 0 {
		return TicketAgeVerdict{JudgeVerdict: JudgeVerdict{
			Verdict: "UNKNOWN", Pending: len(tickets),
			Reason: "no observation clock (now unset)"}}
	}
	v := TicketAgeVerdict{JudgeVerdict: JudgeVerdict{Verdict: "PASS"}}
	claimed := 0
	for _, t := range tickets {
		if t.claimed() {
			claimed++
			continue
		}
		if t.EnqueuedAtMS <= 0 || t.EnqueuedAtMS > nowMS {
			// Missing timestamp or clock skew: cannot age the ticket.
			v.Pending++
			continue
		}
		age := nowMS - t.EnqueuedAtMS
		if age > v.MaxAgeMS {
			v.MaxAgeMS = age
		}
		if age >= windowMS {
			v.Failed++
			v.EscalateIDs = append(v.EscalateIDs, t.TicketID)
		} else {
			v.Pending++
		}
	}
	switch {
	case v.Failed > 0:
		v.Verdict = "FAIL"
		v.Reason = fmt.Sprintf("zombie successor tickets unclaimed>=%dms count=%d escalate=%v",
			windowMS, v.Failed, v.EscalateIDs)
	case v.Pending > 0:
		v.Verdict = "UNKNOWN"
		v.Reason = fmt.Sprintf("successor tickets pending claim=%d within %dms window or unageable",
			v.Pending, windowMS)
	default:
		v.Reason = fmt.Sprintf("all successor tickets claimed=%d", claimed)
	}
	return v
}

// ApplyTicketAgeEvidence merges the ticket-age verdict into a guard
// verdict, downgrade-only (same contract as the other guard judges).
func ApplyTicketAgeEvidence(guard, age JudgeVerdict) JudgeVerdict {
	rank := map[string]int{"PASS": 0, "UNKNOWN": 1, "FAIL": 2}
	if rank[age.Verdict] > rank[guard.Verdict] {
		guard.Verdict = age.Verdict
		guard.Failed += age.Failed
		guard.Pending += age.Pending
		if age.Reason != "" {
			if guard.Reason != "" {
				guard.Reason += "; "
			}
			guard.Reason += "ticket-age: " + age.Reason
		}
	}
	return guard
}
