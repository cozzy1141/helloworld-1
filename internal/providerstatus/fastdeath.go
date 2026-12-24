package providerstatus

// Onboard fast-death classification (2026-12-24 colab H1): colab backends
// repeatedly went onboard/starting -> offboard/failed within ~1s while
// provider-status carried no error field, so the death cause was
// unobservable. ClassifyFastDeaths pairs a start event with a terminal
// failure event for the same backend; a pair landing within
// FastDeathWindowS seconds counts as one fast_death. The reason comes from
// the terminal event's error field, then a non-generic detail; when neither
// exists the reason is the explicit string "unknown" (never empty, never 0),
// so missing causes stay visible in counts instead of silently vanishing.

import (
	"sort"
	"strings"
)

// FastDeathWindowS is the max start->terminal-failure gap (seconds) that
// still counts as an onboard fast death.
const FastDeathWindowS int64 = 5

// FastDeathReasonUnknown is the explicit reason recorded when the terminal
// event carries neither an error field nor an informative detail.
const FastDeathReasonUnknown = "unknown"

// FastDeath is one classified onboard fast death.
type FastDeath struct {
	Backend string `json:"backend"`
	StartTS int64  `json:"start_ts"` // unix seconds
	EndTS   int64  `json:"end_ts"`   // unix seconds
	DeltaS  int64  `json:"delta_s"`
	Reason  string `json:"reason"`
}

// FastDeathSummary aggregates fast deaths with per-reason counts.
type FastDeathSummary struct {
	Total    int            `json:"total"`
	ByReason map[string]int `json:"by_reason"`
	Deaths   []FastDeath    `json:"deaths,omitempty"`
}

func eventTSSeconds(ts int64) int64 {
	if ts >= 1_000_000_000_000 { // milliseconds
		return ts / 1000
	}
	return ts
}

func eventText(ev Event) string {
	return strings.ToLower(strings.TrimSpace(ev.Event + " " + ev.Detail))
}

func isOnboardStart(ev Event) bool {
	t := eventText(ev)
	if strings.Contains(t, "offboard") || strings.Contains(t, "fail") || strings.Contains(t, "error") {
		return false
	}
	return strings.Contains(t, "onboard") || strings.Contains(t, "starting") ||
		strings.Contains(t, "provisioning") || strings.Contains(t, "create")
}

func isTerminalFailure(ev Event) bool {
	t := eventText(ev)
	return strings.Contains(t, "offboard") || strings.Contains(t, "fail") ||
		strings.Contains(t, "error") || strings.Contains(t, "lost") ||
		strings.Contains(t, "died") || strings.Contains(t, "terminated")
}

// fastDeathReason extracts the cause: error field first, then a detail that
// says more than the generic failure words, else explicit unknown.
func fastDeathReason(ev Event) string {
	if r := strings.TrimSpace(ev.Error); r != "" {
		return ClipText(SanitizeText(r), 200)
	}
	d := strings.TrimSpace(ev.Detail)
	switch strings.ToLower(d) {
	case "", "failed", "failure", "fail", "error", "offboard", "offboarded", "lost", "died", "terminated":
		return FastDeathReasonUnknown
	}
	return ClipText(SanitizeText(d), 200)
}

// ClassifyFastDeaths pairs start/terminal events per backend in timestamp
// order. A terminal failure consumes the most recent unmatched start for
// that backend; only pairs within FastDeathWindowS count.
func ClassifyFastDeaths(events []Event) FastDeathSummary {
	sum := FastDeathSummary{ByReason: map[string]int{}}
	sorted := make([]Event, len(events))
	copy(sorted, events)
	sort.SliceStable(sorted, func(i, j int) bool {
		return eventTSSeconds(sorted[i].TS) < eventTSSeconds(sorted[j].TS)
	})
	pending := map[string]int64{} // backend -> start ts (seconds)
	for _, ev := range sorted {
		backend := strings.TrimSpace(ev.Backend)
		ts := eventTSSeconds(ev.TS)
		if ts <= 0 {
			continue
		}
		switch {
		case isOnboardStart(ev):
			pending[backend] = ts
		case isTerminalFailure(ev):
			start, ok := pending[backend]
			if !ok {
				continue
			}
			delete(pending, backend)
			delta := ts - start
			if delta < 0 || delta > FastDeathWindowS {
				continue
			}
			reason := fastDeathReason(ev)
			sum.Total++
			sum.ByReason[reason]++
			sum.Deaths = append(sum.Deaths, FastDeath{
				Backend: backend, StartTS: start, EndTS: ts,
				DeltaS: delta, Reason: reason,
			})
		}
	}
	return sum
}
