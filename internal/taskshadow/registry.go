package taskshadow

import "time"

// ShadowEntry is one registered shadow surface with its sample gate and
// hard deadline. A shadow past deadline without a promoted/deleted verdict
// is expired undeleted: it must be deleted, never renewed.
type ShadowEntry struct {
	Name            string
	SampleThreshold int
	Samples         int
	FalseBlock      int
	Deadline        time.Time
	Verdict         string // shadow | promoted | deleted
}

// CanEnforce is the sample gate: enough samples and zero false blocks.
func CanEnforce(e ShadowEntry) bool {
	return e.SampleThreshold >= 1 && e.Samples >= e.SampleThreshold && e.FalseBlock == 0
}

// expired is the single source for the expiry predicate, shared by the
// registry rule and the undeleted counter.
func (e ShadowEntry) expired(now time.Time) bool {
	return e.Verdict == "shadow" && !e.Deadline.IsZero() && now.After(e.Deadline)
}

var registryRules = []struct {
	bad    func(ShadowEntry, time.Time) bool
	suffix string
}{
	{func(e ShadowEntry, _ time.Time) bool { return e.SampleThreshold < 1 }, "sample_threshold must be >=1"},
	{func(e ShadowEntry, _ time.Time) bool { return e.Deadline.IsZero() }, "deadline unset"},
	{ShadowEntry.expired, "expired shadow undeleted"},
	{func(e ShadowEntry, _ time.Time) bool { return e.Verdict == "shadow" && CanEnforce(e) }, "sample gate reached but no verdict"},
	{func(e ShadowEntry, _ time.Time) bool { return e.Verdict == "promoted" && !CanEnforce(e) }, "promoted before sample gate"},
}

// ValidateRegistry is pure; now must be supplied.
func ValidateRegistry(entries []ShadowEntry, now time.Time) []string {
	var fails []string
	seen := map[string]bool{}
	for _, e := range entries {
		if seen[e.Name] {
			fails = append(fails, e.Name+": duplicate shadow")
		}
		seen[e.Name] = true
		for _, r := range registryRules {
			if r.bad(e, now) {
				fails = append(fails, e.Name+": "+r.suffix)
			}
		}
	}
	return fails
}

func ExpiredShadowUndeleted(entries []ShadowEntry, now time.Time) int {
	n := 0
	for _, e := range entries {
		if e.expired(now) {
			n++
		}
	}
	return n
}
