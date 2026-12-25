package fourfail

// Stock closeout judge: existing four-class failure stock items each get a
// disposition. Old + successor exists -> close; old + no successor ->
// successor needed (stock not closed out, FAIL); young -> keep watching;
// unknown evidence or unknown class -> UNKNOWN, never closed blindly.
type StockAction string

const (
	StockClose     StockAction = "close"
	StockSuccessor StockAction = "successor_needed"
	StockKeep      StockAction = "keep"
	StockUnknown   StockAction = "unknown"
)

type StockItem struct {
	ID            string
	Class         Class
	AgeHours      float64
	HasSuccessor  bool
	EvidenceKnown bool
}

type StockDecision struct {
	ID     string
	Class  Class
	Action StockAction
	Reason string
}

type StockResult struct {
	Verdict   Verdict
	Decisions []StockDecision
	Counts    map[StockAction]int
}

func validClass(c Class) bool {
	switch c {
	case SilentLength, FalseDone, StreamDrop, SpawnNoExt:
		return true
	}
	return false
}

func JudgeStockCloseout(items []StockItem, staleAfterHours float64) StockResult {
	r := StockResult{Verdict: Unknown, Counts: map[StockAction]int{}}
	if len(items) == 0 {
		return r // no denominator: UNKNOWN, never PASS
	}
	overall := Pass
	for _, it := range items {
		d := StockDecision{ID: it.ID, Class: it.Class}
		switch {
		case !validClass(it.Class):
			d.Action, d.Reason = StockUnknown, "unknown_class"
		case !it.EvidenceKnown:
			d.Action, d.Reason = StockUnknown, "evidence_unknown"
		case it.AgeHours < staleAfterHours:
			d.Action, d.Reason = StockKeep, "young"
		case it.HasSuccessor:
			d.Action, d.Reason = StockClose, "stale_with_successor"
		default:
			d.Action, d.Reason = StockSuccessor, "stale_no_successor"
		}
		r.Decisions = append(r.Decisions, d)
		r.Counts[d.Action]++
		switch d.Action {
		case StockSuccessor:
			overall = Fail
		case StockUnknown:
			if overall == Pass {
				overall = Unknown
			}
		}
	}
	r.Verdict = overall
	return r
}
