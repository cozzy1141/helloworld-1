package c7

// Bounded-terminal overlay (v2 B3, k8-3): the layer the guard schema
// lacked — 3-round bound, carryover accounting, expiry downgrade,
// three-state issuance. Pure function; shadow callers predict with
// it, enforce callers execute the returned action through Guard
// transitions (running->ready is in the v2 whitelist).
//
// Counters: judged_rounds increments only on a new evidence hash
// (carryover never re-judges, never counts judged); stall_ticks
// increments on carryover and resets on new evidence — otherwise
// "no new evidence" could never reach the expiry threshold.

const OverlayMaxRounds = 3

type OverlayRow struct {
	State        string // guard state: ready|running|blocked|done|...
	Owner        string
	EvidenceHash string // hash of current evidence set
	LastHash     string // hash at last judged tick
	IssueState   string // deliverable|blocked|unverified (machine-issued)
	StallTicks   int
	JudgedRounds int
}

func overlayTerminal(state string) bool {
	return state == "done" || state == "cancelled" || state == "failed"
}

// TickOverlay applies one keeper tick. Action is one of:
// none|carryover|judged|expire_ready|expire_cancelled|force_unverified.
func TickOverlay(r OverlayRow) (OverlayRow, string) {
	if overlayTerminal(r.State) {
		return r, "none"
	}
	if r.EvidenceHash == r.LastHash && r.EvidenceHash != "" {
		// Carryover: reuse issuance, do not re-judge.
		r.StallTicks++
		if r.StallTicks >= OverlayMaxRounds {
			switch r.State {
			case "running", "blocked":
				r.State, r.Owner, r.StallTicks = "ready", "", 0
				r.LastHash = "" // downgrade changes state: re-judge once
				return r, "expire_ready"
			case "ready":
				r.State, r.Owner = "cancelled", ""
				return r, "expire_cancelled"
			}
		}
		return r, "carryover"
	}
	// New evidence: judge once.
	r.LastHash = r.EvidenceHash
	r.StallTicks = 0
	r.JudgedRounds++
	if r.JudgedRounds >= OverlayMaxRounds &&
		r.IssueState != "deliverable" && r.IssueState != "blocked" {
		// No fourth "still running" state.
		r.IssueState = "unverified"
		if r.State == "running" || r.State == "blocked" {
			r.State, r.Owner = "ready", ""
		}
		return r, "force_unverified"
	}
	return r, "judged"
}
